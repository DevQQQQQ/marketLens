// src/services/fxRateService.ts
// 在线实时汇率拉取服务（新浪财经外汇接口），供持仓总账跨币种折算使用。
// 失败/失真时返回 undefined，由调用方静默回退 portfolio.ts 的静态参考值（§5.2 外部数据消毒）。
import { smartNetworkGet } from "./network.ts";
import { decodeGbk } from "../utils/encoding.ts";
import { readConfig } from "../utils/config.ts";
import { logger } from "../utils/logger.ts";
import type { LiveFxRates } from "../utils/portfolio.ts";

/**
 * 新浪外汇批量接口：一次请求取美元/在岸人民币、港元/人民币、美元/港元。
 * 必须携带 Referer: https://finance.sina.com.cn，否则上游拒绝（403）。
 */
export const SINA_FX_URL = "https://hq.sinajs.cn/list=fx_susdcny,fx_shkdcny,fx_susdhkd";

/** 新浪外汇报文「最新价」字段下标；不可用时回退 [1]（买价报价字段，实测与 [8] 同值；开盘价在 [5]） */
const FX_PRICE_FIELD_INDEX = 8;
const FX_FALLBACK_FIELD_INDEX = 1;

/**
 * 从新浪外汇报文中提取单个代码的最新价。
 * 报文形如 `hq_str_fx_susdcny="03:00:00,6.6700,...,6.6745,...,在岸人民币,..."`（GBK）。
 * 字段缺失/占位（空串、"-"、"-1"）与非法数值一律返回 undefined，禁止 `|| 0` 伪装成真实零值。
 */
export function extractFxPrice(text: string, code: string): number | undefined {
  const match = text.match(new RegExp(`hq_str_${code}="([^"]*)"`));
  if (!match) return undefined;
  const fields = (match[1] ?? "").split(",");
  const raw =
    fields.length > FX_PRICE_FIELD_INDEX ? fields[FX_PRICE_FIELD_INDEX] : undefined;
  let n = parseFxFloat(raw);
  if (n === undefined && fields.length > FX_FALLBACK_FIELD_INDEX) {
    n = parseFxFloat(fields[FX_FALLBACK_FIELD_INDEX]);
  }
  return n;
}

// 外汇字段浮点解析：严格全串，空串/占位（"-"、"-1"、"-1.00"）/非有限/非正数返回 undefined。
// parseFloat 会把 "6.67abc" 截成 6.67 入账，必须拒绝。
function parseFxFloat(val: string | undefined): number | undefined {
  if (!val) return undefined;
  const t = val.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

// 提取单个代码报文的字段数组
function extractFxFields(text: string, code: string): string[] | undefined {
  const match = text.match(new RegExp(`hq_str_${code}="([^"]*)"`));
  if (!match) return undefined;
  return (match[1] ?? "").split(",");
}

// 报文新鲜度上限：外汇周末停盘（周五夜至周一晨约 50h），取 72h 避免误杀，
// 超限说明上游在吐陈旧快照，拒绝并回退静态参考值。
const FX_MAX_AGE_MS = 72 * 60 * 60 * 1000;
// 报文时刻允许的未来容差（时钟偏差）
const FX_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

// 解析报文时间字段 [0]（HH:MM:SS，北京时间）为 epoch 毫秒。
// 报文若带日期字段（YYYY-MM-DD）则以其为准；无日期时按北京时间当日该时刻构造，
// 若晚于 now 超过容差则视为昨日报文（跨午夜）。时间缺失/非法返回 undefined。
function extractFxTimestamp(text: string, code: string, now: number): number | undefined {
  const fields = extractFxFields(text, code);
  if (!fields || fields.length === 0) return undefined;
  const timeMatch = (fields[0] ?? "").trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!timeMatch) return undefined;
  const hh = Number(timeMatch[1]);
  const mm = Number(timeMatch[2]);
  const ss = Number(timeMatch[3]);
  if (hh > 23 || mm > 59 || ss > 59) return undefined;

  let year: number | undefined;
  let month: number | undefined;
  let day: number | undefined;
  for (const f of fields) {
    const dm = f.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dm) {
      year = Number(dm[1]);
      month = Number(dm[2]);
      day = Number(dm[3]);
      break;
    }
  }
  if (year === undefined || month === undefined || day === undefined) {
    // 北京时间当日日期：now 平移 +8h 后取 UTC 日期分量
    const bj = new Date(now + 8 * 60 * 60 * 1000);
    year = bj.getUTCFullYear();
    month = bj.getUTCMonth() + 1;
    day = bj.getUTCDate();
    const epoch = Date.UTC(year, month - 1, day, hh - 8, mm, ss);
    return epoch > now + FX_FUTURE_TOLERANCE_MS ? epoch - 24 * 60 * 60 * 1000 : epoch;
  }
  return Date.UTC(year, month - 1, day, hh - 8, mm, ss);
}

/**
 * 解析新浪外汇批量报文（GBK 解码后的文本）为实时汇率快照。
 *
 * - usdcny 必需；hkdcny 缺失时可由 usdcny / usdhkd 交叉推导；
 * - 数值超出合理区间（USD/CNY ∈ (5,15)、HKD/CNY ∈ (0.5,2)）视为上游失真，整体拒绝；
 * - 任一必要汇率不可得时返回 undefined，调用方沿用静态参考值回退。
 */
export function parseSinaFxResponse(text: string, now: number = Date.now()): LiveFxRates | undefined {
  if (!text || text.indexOf("hq_str_fx_") === -1) return undefined;

  const usdToCny = extractFxPrice(text, "fx_susdcny");
  if (usdToCny === undefined) return undefined;

  const usdToHkd = extractFxPrice(text, "fx_susdhkd");
  let hkdToCny = extractFxPrice(text, "fx_shkdcny");
  if (hkdToCny === undefined) {
    if (usdToHkd !== undefined && usdToHkd > 0) {
      hkdToCny = usdToCny / usdToHkd;
    }
  }
  if (hkdToCny === undefined) return undefined;

  if (!(usdToCny > 5 && usdToCny < 15 && hkdToCny > 0.5 && hkdToCny < 2)) {
    logger.warn("[fxRateService] 新浪外汇数值超出合理区间，已丢弃本次快照");
    return undefined;
  }

  // 交叉校验：三者齐全时 usdcny 应约等于 hkdcny 与 usdhkd 之积，
  // 偏差超 2% 说明至少一路报文失真/串话，整体拒绝。
  if (usdToHkd !== undefined) {
    if (!(usdToHkd > 6 && usdToHkd < 9)) {
      logger.warn("[fxRateService] 美元/港元数值超出合理区间，已丢弃本次快照");
      return undefined;
    }
    const expectedHkdToCny = usdToCny / usdToHkd;
    const deviation = Math.abs(hkdToCny - expectedHkdToCny) / expectedHkdToCny;
    if (deviation > 0.02) {
      logger.warn("[fxRateService] 外汇交叉校验偏差超限，已丢弃本次快照");
      return undefined;
    }
  }

  // 新鲜度校验：以 usdcny 报文时刻为准（缺失时退到 hkdcny），
  // fetchedAt 如实使用报文时刻，禁止用 Date.now() 把陈旧报文冒充实时。
  const fetchedAt =
    extractFxTimestamp(text, "fx_susdcny", now) ?? extractFxTimestamp(text, "fx_shkdcny", now);
  if (fetchedAt === undefined) {
    logger.warn("[fxRateService] 外汇报文缺少有效时间字段，已丢弃本次快照");
    return undefined;
  }
  if (fetchedAt > now + FX_FUTURE_TOLERANCE_MS) {
    logger.warn("[fxRateService] 外汇报文时间为未来，已丢弃本次快照");
    return undefined;
  }
  if (now - fetchedAt > FX_MAX_AGE_MS) {
    logger.warn("[fxRateService] 外汇报文已陈旧（超 72h），已丢弃本次快照");
    return undefined;
  }

  return { usdToCny, hkdToCny, fetchedAt };
}

/** 汇率请求的网络出口配置（与 ipoService.getNetworkOptions 同款形状） */
export interface FxNetworkOptions {
  mode: "proxy" | "direct";
  proxyUrl?: string;
}

/**
 * 调用方未显式指定时，从用户配置读取网络模式与代理地址。
 *
 * 汇率请求必须和行情请求一样遵从设置面板的代理配置：此前默认 `{ mode: "direct" }`，
 * 而 scheduler 是无参注入的，导致「用户配了代理、汇率却永远直连」——在只能走代理的
 * 网络里会静默退化为静态兜底汇率，且界面上只提示「静态参考值兜底」，难以定位。
 * 沿用 A 股板块的网络模式作为全局出口口径（与 ipoService 一致）。
 *
 * 导出仅供契约测试使用；生产链路统一走 fetchLiveFxRates 无参调用。
 */
export function resolveFxNetworkOptions(): FxNetworkOptions | undefined {
  try {
    const config = readConfig();
    const mode: "proxy" | "direct" = config.aShare?.networkMode === "proxy" ? "proxy" : "direct";
    const proxyUrl = config.aShare?.proxyUrl || config.proxyUrl;
    return proxyUrl ? { mode, proxyUrl } : { mode };
  } catch (err) {
    // 配置读取失败时绝不降级直连：用户可能配置了强制代理，
    // 直连会绕过其网络出口策略。返回 undefined 放弃本次拉取，沿用静态参考值。
    logger.error("[fxRateService] 读取网络配置失败，放弃本次汇率拉取（不降级直连）", err);
    return undefined;
  }
}

let _testFxFetcher: (() => Promise<LiveFxRates | undefined>) | undefined;

/** 测试辅助注入汇率拉取器（供集成测试隔离外网请求） */
export function setFxRateFetcherForTesting(
  fetcher?: () => Promise<LiveFxRates | undefined>
): void {
  _testFxFetcher = fetcher;
}

/**
 * 拉取在线实时汇率（经统一网络出口，支持代理/直连）。
 * 不传 options 时自动遵从用户网络配置；显式传入用于测试或特殊出口覆盖。
 * 任何失败（网络异常、报文失真）均返回 undefined，不抛出——调用方静默回退静态参考值。
 */
export async function fetchLiveFxRates(
  options?: FxNetworkOptions
): Promise<LiveFxRates | undefined> {
  if (_testFxFetcher && !options) {
    return _testFxFetcher();
  }
  try {
    const networkOptions = options ?? resolveFxNetworkOptions();
    if (!networkOptions) {
      // 网络配置不可读：放弃本次拉取，沿用静态参考值（见 resolveFxNetworkOptions）
      return undefined;
    }
    const response = await smartNetworkGet<ArrayBuffer>(SINA_FX_URL, networkOptions, {
      responseType: "arraybuffer",
      timeout: 12000,
      headers: { Referer: "https://finance.sina.com.cn" },
    });
    const rates = parseSinaFxResponse(decodeGbk(response.data));
    if (!rates) {
      logger.warn("[fxRateService] 在线汇率报文解析失败，本次沿用既有汇率回退");
      return undefined;
    }
    return rates;
  } catch (err) {
    logger.warn("[fxRateService] 在线汇率拉取失败，本次沿用既有汇率回退", err);
    return undefined;
  }
}
