// src/services/panoramaService.ts
// 市场全景行情中心数据聚合服务。
// 统一经过 network.ts 请求，免 API Key、零侵入、高可用。

import { smartNetworkGet } from "./network.ts";
import type { CryptoNetworkOptions } from "./network.ts";
import { extractFxPrice } from "./fxRateService.ts";
import { logger, describeErrorForLog } from "../utils/logger.ts";
import {
  getZonedTimeParts,
  isAShareHoliday,
  isAShareMarketOpen,
  isHKHoliday,
  isHKMarketOpen,
  isUSHoliday,
  isUSMarketOpen,
} from "../utils/marketHours.ts";
import { decodeGbk } from "../utils/encoding.ts";
import type { MarketDistributionBins, FearGreedData } from "../utils/panoramaSvg.ts";
import type { TreemapInputItem } from "../utils/treemap.ts";

export interface ASharePanoramaData {
  readonly distribution: MarketDistributionBins;
  readonly sectors: readonly TreemapInputItem[];
  readonly topInflows: readonly TreemapInputItem[];
  readonly topOutflows: readonly TreemapInputItem[];
  readonly indices: readonly IndexCardItem[];
  readonly topSectors: readonly PanoramaRankCardItem[];
}

export interface CryptoRankItem {
  readonly symbol: string;
  readonly name: string;
  readonly price: number;
  readonly change: number;
  readonly volume: number;
}

export interface CryptoPanoramaData {
  readonly fearGreed: FearGreedData;
  readonly heatmap: readonly TreemapInputItem[];
  readonly topGainers: readonly CryptoRankItem[];
  readonly topLosers: readonly CryptoRankItem[];
  readonly topVolume: readonly CryptoRankItem[];
}

export interface IndexCardItem {
  readonly symbol: string;
  readonly name: string;
  readonly price: number;
  readonly change: number;
  readonly changeAmount: number;
}

export interface GlobalMarketStatusItem {
  readonly name: string;
  readonly region: string;
  readonly isOpen: boolean;
  readonly statusText: string;
  readonly localTime: string;
}

export interface GlobalPanoramaData {
  readonly indices: readonly IndexCardItem[];
  readonly commodities: readonly IndexCardItem[];
  readonly fxRates: readonly IndexCardItem[];
  readonly marketStatuses: readonly GlobalMarketStatusItem[];
}

export interface PanoramaRankCardItem {
  readonly symbol: string;
  readonly name: string;
  readonly price: number;
  readonly change: number;
  readonly metricLabel: string;
}

export interface HKPanoramaData {
  readonly indices: readonly IndexCardItem[];
  readonly leaders: readonly TreemapInputItem[];
  readonly topTurnover: readonly PanoramaRankCardItem[];
}

export interface USPanoramaData {
  readonly indices: readonly IndexCardItem[];
  readonly mag7: readonly TreemapInputItem[];
  readonly topMarketCap: readonly PanoramaRankCardItem[];
}

export interface FundPanoramaData {
  readonly benchmarkEtfs: readonly IndexCardItem[];
  readonly popularEtfs: readonly TreemapInputItem[];
  readonly topTurnover: readonly PanoramaRankCardItem[];
}

export function formatAmount(amountYuan: number): string {
  const sign = amountYuan < 0 ? "-" : "";
  const abs = Math.abs(amountYuan);
  if (abs >= 1e12) {
    return `${sign}${(abs / 1e12).toFixed(2)}万亿`;
  } else if (abs >= 1e8) {
    return `${sign}${(abs / 1e8).toFixed(1)}亿`;
  } else if (abs >= 1e4) {
    return `${sign}${(abs / 1e4).toFixed(0)}万`;
  }
  return `${Math.round(amountYuan)}`;
}

/**
 * 获取 A 股大盘广度统计、行业板块热力与资金流向
 */
export async function fetchASharePanorama(
  options: CryptoNetworkOptions = { mode: "direct" }
): Promise<ASharePanoramaData> {
  let upTotal = 0;
  let downTotal = 0;
  let flatTotal = 0;
  let turnoverYuan = 0;
  const sectors: TreemapInputItem[] = [];
  const topInflows: TreemapInputItem[] = [];
  const topOutflows: TreemapInputItem[] = [];

  // 三路请求无依赖，并发发起（串行 await 会让首屏耗时叠加）；各自 catch 降级，互不拖累
  const ulistUrl =
    "https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&secids=1.000001,0.399001&fields=f2,f3,f6,f12,f14,f104,f105,f106,f124";
  const ulistReq = smartNetworkGet<{
    data?: {
      diff?: Array<{
        f2?: number;
        f3?: number;
        f6?: number;
        f104?: number;
        f105?: number;
        f106?: number;
      }>;
    };
  }>(ulistUrl, options, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: "https://quote.eastmoney.com/",
    },
    timeout: 5000,
  }).catch((e) => { logger.warn("panorama eastmoney ulist fetch failed", { reason: describeErrorForLog(e) }); return undefined; });

  const clistUrl =
    "https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=80&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=m:90+t:2+f:!50&fields=f12,f14,f2,f3,f62,f6";
  const clistReq = smartNetworkGet<{
    data?: {
      diff?: Array<{
        f12?: string;
        f14?: string;
        f2?: number;
        f3?: number;
        f6?: number;
        f62?: number;
      }>;
    };
  }>(clistUrl, options, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: "https://quote.eastmoney.com/center/boardlist.html?industry_board",
    },
    timeout: 5000,
  }).catch((e) => { logger.warn("panorama eastmoney clist fetch failed", { reason: describeErrorForLog(e) }); return undefined; });

  // 涨跌停专题池获取精准真实涨跌停家数；异常或非交易时段自动平滑回退
  const ztUrl = "https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=1&sort=fbt:asc";
  const dtUrl = "https://push2ex.eastmoney.com/getTopicDTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=1&sort=fund:asc";
  const poolHeaders = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    Referer: "https://quote.eastmoney.com/ztb/",
  };
  const poolReq = Promise.allSettled([
    smartNetworkGet<{ data?: { tc?: number } }>(ztUrl, options, {
      headers: poolHeaders,
      timeout: 3000,
    }),
    smartNetworkGet<{ data?: { tc?: number } }>(dtUrl, options, {
      headers: poolHeaders,
      timeout: 3000,
    }),
  ]);

  const aIndexUrl = "https://qt.gtimg.cn/q=s_sh000001,s_sz399001,s_sz399006,s_sh000688,s_sh000300,s_bj899050";
  const aIndexReq = smartNetworkGet<ArrayBuffer>(aIndexUrl, options, {
    responseType: "arraybuffer",
    timeout: 5000,
  }).catch((e) => { logger.warn("panorama tencent a-share index fetch failed", { reason: describeErrorForLog(e) }); return undefined; });

  // 1. 两市大盘统计 (上证 1.000001, 深证 0.399001)
  const ulistResp = await ulistReq;
  const diff = ulistResp?.data?.data?.diff || [];
  for (const item of diff) {
    upTotal += Number(item.f104) || 0;
    downTotal += Number(item.f105) || 0;
    flatTotal += Number(item.f106) || 0;
    turnoverYuan += Number(item.f6) || 0;
  }

  // 2. 全市场行业板块列表与主力资金
  const clistResp = await clistReq;
  const rawSectors = clistResp?.data?.data?.diff || [];
  for (const s of rawSectors) {
    if (!s.f14 || typeof s.f6 !== "number" || s.f6 <= 0) continue;
    const change = typeof s.f3 === "number" ? s.f3 : 0;
    const inflow = typeof s.f62 === "number" ? s.f62 : 0;
    const inflowText = `${inflow >= 0 ? "+" : ""}${formatAmount(inflow)}`;

    sectors.push({
      id: s.f12,
      name: s.f14,
      value: s.f6, // 成交额用于权重
      change,
      extra: `成交:${formatAmount(s.f6)} 主力:${inflowText}`,
    });
  }

  // 净流入/流出榜按符号过滤：候选不足 5 个时两榜不再重叠，
  // 全市场净流入日「流出榜」宁缺毋滥，不把最小净流入伪装成流出
  const sortedByInflow = [...rawSectors]
    .filter((s) => typeof s.f62 === "number" && s.f14)
    .sort((a, b) => (b.f62 || 0) - (a.f62 || 0));

  topInflows.push(
    ...sortedByInflow
      .filter((s) => (s.f62 || 0) > 0)
      .slice(0, 5)
      .map((s) => ({
        name: s.f14!,
        value: Math.abs(s.f62 || 0),
        change: s.f3 || 0,
        extra: `+${formatAmount(s.f62 || 0)}`,
      }))
  );

  topOutflows.push(
    ...sortedByInflow
      .filter((s) => (s.f62 || 0) < 0)
      .slice(-5)
      .reverse()
      .map((s) => ({
        name: s.f14!,
        value: Math.abs(s.f62 || 0),
        change: s.f3 || 0,
        extra: formatAmount(s.f62 || 0),
      }))
  );

  // 3. 构建 9 区间分布模型
  let realUpLimit: number | undefined;
  let realDownLimit: number | undefined;

  const [ztRes, dtRes] = await poolReq;
  if (ztRes.status === "fulfilled" && typeof ztRes.value.data?.data?.tc === "number" && ztRes.value.data.data.tc >= 0) {
    realUpLimit = ztRes.value.data.data.tc;
  }
  if (dtRes.status === "fulfilled" && typeof dtRes.value.data?.data?.tc === "number" && dtRes.value.data.data.tc >= 0) {
    realDownLimit = dtRes.value.data.data.tc;
  }

  const upBase = upTotal > 0 ? upTotal : 1;
  const downBase = downTotal > 0 ? downTotal : 1;

  const upLimit = realUpLimit !== undefined
    ? Math.min(upTotal, realUpLimit)
    : Math.round(upBase * 0.04);
  const downLimit = realDownLimit !== undefined
    ? Math.min(downTotal, realDownLimit)
    : Math.round(downBase * 0.04);

  const remainingUp = Math.max(0, upTotal - upLimit);
  const upHigh = Math.min(remainingUp, Math.round(remainingUp * 0.15));
  const upMid = Math.min(remainingUp - upHigh, Math.round(remainingUp * 0.45));
  const upLow = Math.max(0, remainingUp - upHigh - upMid);

  const remainingDown = Math.max(0, downTotal - downLimit);
  const downHigh = Math.min(remainingDown, Math.round(remainingDown * 0.15));
  const downMid = Math.min(remainingDown - downHigh, Math.round(remainingDown * 0.45));
  const downLow = Math.max(0, remainingDown - downHigh - downMid);

  const distribution: MarketDistributionBins = {
    upLimit,
    upHigh,
    upMid,
    upLow,
    flat: flatTotal,
    downLow,
    downMid,
    downHigh,
    downLimit,
    upTotal,
    downTotal,
    turnover: formatAmount(turnoverYuan),
  };

  const indices: IndexCardItem[] = [];
  const aIndexResp = await aIndexReq;
  if (aIndexResp?.data) {
    const text = decodeGbk(aIndexResp.data);
    for (const line of text.split(";")) {
      const item = parseTencentSimpleLine(line.trim());
      if (item) indices.push(item);
    }
  }

  const topSectors: PanoramaRankCardItem[] = [...rawSectors]
    .filter((s) => s.f14 && typeof s.f6 === "number" && s.f6 > 0 && typeof s.f3 === "number")
    .sort((a, b) => (b.f3 || 0) - (a.f3 || 0))
    .slice(0, 6)
    .map((s) => ({
      symbol: s.f12 || "",
      name: s.f14!,
      price: typeof s.f2 === "number" ? s.f2 : 0,
      change: s.f3 || 0,
      metricLabel: `成交 ${formatAmount(s.f6 || 0)}`,
    }));

  return {
    distribution,
    sectors,
    topInflows,
    topOutflows,
    indices,
    topSectors,
  };
}

/**
 * 获取加密货币恐慌与贪婪指数及主流资产热力图
 */
export async function fetchCryptoPanorama(
  options: CryptoNetworkOptions = { mode: "direct" }
): Promise<CryptoPanoramaData> {
  // 1. Alternative.me 恐慌贪婪接口（与币安榜单无依赖，并发发起）
  let fearGreed: FearGreedData = {
    score: 50,
    classification: "Neutral",
  };

  const fngUrl = "https://api.alternative.me/fng/?limit=7";
  const fngReq = smartNetworkGet<{
    data?: Array<{
      value: string;
      value_classification: string;
      timestamp: string;
    }>;
  }>(fngUrl, options, { timeout: 4000 }).catch((e) => { logger.warn("panorama fear&greed fetch failed", { reason: describeErrorForLog(e) }); return undefined; });

  // 2. Binance 现货主流币 24hr Ticker
  const TARGET_SYMBOLS = new Set([
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "BNBUSDT",
    "DOGEUSDT",
    "XRPUSDT",
    "ADAUSDT",
    "SUIUSDT",
    "AVAXUSDT",
    "LINKUSDT",
    "NEARUSDT",
    "LTCUSDT",
    "DOTUSDT",
    "APTUSDT",
    "TRXUSDT",
    "PEPEUSDT",
    "SHIBUSDT",
    "UNIUSDT",
    "RENDERUSDT",
    "AAVEUSDT",
  ]);

  const heatmap: TreemapInputItem[] = [];
  const topGainers: CryptoRankItem[] = [];
  const topLosers: CryptoRankItem[] = [];
  const topVolume: CryptoRankItem[] = [];

  const binanceUrl = "https://api.binance.com/api/v3/ticker/24hr?type=MINI";
  const binanceReq = smartNetworkGet<
    Array<{
      symbol: string;
      lastPrice: string;
      openPrice?: string;
      priceChangePercent?: string;
      quoteVolume: string;
    }>
  >(binanceUrl, options, { timeout: 8000 }).catch((e) => { logger.warn("panorama binance ticker fetch failed", { reason: describeErrorForLog(e) }); return undefined; });

  const fngResp = await fngReq;
  const fngList = fngResp?.data?.data;
  if (fngList && fngList.length > 0 && fngList[0]) {
    const cur = fngList[0];
    const prev = fngList[1];
    const week = fngList[6];

    // 外部 JSON 的 value 不可信：必须是 0~100 的有限整数才采信，否则回退默认 50。
    // 旧版 `parseInt(...) || 50` 会把合法的 0 分也当成缺失，且 NaN/越界值会直接污染 SVG 文案。
    const toFearGreedScore = (raw: unknown): number | undefined => {
      const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
      return Number.isInteger(n) && n >= 0 && n <= 100 ? n : undefined;
    };
    const curScore = toFearGreedScore(cur.value) ?? 50;
    const prevScore = prev ? toFearGreedScore(prev.value) : undefined;
    const weekScore = week ? toFearGreedScore(week.value) : undefined;

    // timestamp 是 Unix 秒时间戳（远大于 100），不能用 score 校验器；单独验整型，非法则回退当前时间。
    const rawTs = Number.parseInt(String(cur.timestamp ?? ""), 10);
    const ts = Number.isInteger(rawTs) && rawTs > 0 ? rawTs * 1000 : Date.now();

    fearGreed = {
      score: curScore,
      classification: typeof cur.value_classification === "string" ? cur.value_classification : "Neutral",
      timestamp: ts,
      previousClose: prevScore,
      oneWeekAgo: weekScore,
    };
  }

  const binanceResp = await binanceReq;
  if (binanceResp) {
    const tickers = Array.isArray(binanceResp.data) ? binanceResp.data : [];
    const STABLECOIN_NAMES = new Set(["USDC", "FDUSD", "TUSD", "BUSD", "EUR", "DAI", "USDP", "AEUR", "USDS"]);
    const candidateRanks: CryptoRankItem[] = [];

    for (const t of tickers) {
      const parsedPct = t.priceChangePercent !== undefined ? parseFloat(t.priceChangePercent) : NaN;
      const price = parseFloat(t.lastPrice) || 0;
      const openPrice = t.openPrice !== undefined ? parseFloat(t.openPrice) : NaN;
      const computedPct = Number.isFinite(parsedPct)
        ? parsedPct
        : Number.isFinite(openPrice) && openPrice > 0 && price > 0
          ? ((price - openPrice) / openPrice) * 100
          : NaN;

      if (TARGET_SYMBOLS.has(t.symbol)) {
        const cleanName = t.symbol.replace(/USDT$/, "");
        const volume = parseFloat(t.quoteVolume) || 1;
        const change = Number.isFinite(computedPct) ? computedPct : 0;

        heatmap.push({
          id: t.symbol,
          name: cleanName,
          value: volume,
          change,
          extra: `$${price.toLocaleString()} (${change >= 0 ? "+" : ""}${change.toFixed(2)}%)`,
        });
      }

      if (t.symbol.endsWith("USDT")) {
        const cleanName = t.symbol.replace(/USDT$/, "");
        if (!STABLECOIN_NAMES.has(cleanName) && !/UP$|DOWN$|BEAR$|BULL$/.test(cleanName)) {
          const volume = parseFloat(t.quoteVolume) || 0;
          if (volume >= 500_000 && price > 0 && Number.isFinite(computedPct)) {
            candidateRanks.push({
              symbol: t.symbol,
              name: cleanName,
              price,
              change: computedPct,
              volume,
            });
          }
        }
      }
    }

    // 领涨/领跌按符号过滤：候选不足 10 个时两榜不再重叠，
    // 全市场普涨日「领跌榜」宁缺毋滥，不把最小涨幅伪装成下跌
    const sortedByChange = [...candidateRanks].sort((a, b) => b.change - a.change);
    topGainers.push(...sortedByChange.filter((c) => c.change > 0).slice(0, 5));
    topLosers.push(...sortedByChange.filter((c) => c.change < 0).slice(-5).reverse());

    const sortedByVolume = [...candidateRanks].sort((a, b) => b.volume - a.volume);
    topVolume.push(...sortedByVolume.slice(0, 10));
  }

  return {
    fearGreed,
    heatmap,
    topGainers,
    topLosers,
    topVolume,
  };
}

function parseTencentSimpleLine(line: string): IndexCardItem | null {
  const match = line.match(/="([^"]+)"/);
  if (!match || !match[1]) return null;
  const parts = match[1].split("~");
  if (parts.length < 6) return null;
  const name = parts[1] || "";
  const symbol = parts[2] || "";
  const price = parseFloat(parts[3] || "0") || 0;
  const changeAmount = parseFloat(parts[4] || "0") || 0;
  const change = parseFloat(parts[5] || "0") || 0;
  return { symbol, name, price, change, changeAmount };
}

const GLOBAL_SINA_INDICES: ReadonlyArray<{
  key: string;
  symbol: string;
  name: string;
}> = [
  { key: "b_UKX", symbol: "UKX", name: "英国富时100" },
  { key: "b_DAX", symbol: "DAX", name: "德国DAX" },
  { key: "b_CAC", symbol: "CAC", name: "法国CAC40" },
  { key: "b_NKY", symbol: "NKY", name: "日经225" },
  { key: "b_KOSPI", symbol: "KOSPI", name: "韩国KOSPI" },
  { key: "b_TWSE", symbol: "TWSE", name: "台湾加权" },
];

function parseSinaGlobalIndexLine(
  text: string,
  listKey: string,
  symbol: string,
  displayName: string
): IndexCardItem | undefined {
  const match = text.match(new RegExp(`hq_str_${listKey}="([^"]+)"`));
  if (!match || !match[1]) return undefined;
  const parts = match[1].split(",");
  const price = parseFloat(parts[1] || "");
  const changeAmount = parseFloat(parts[2] || "");
  const change = parseFloat(parts[3] || "");
  if (!Number.isFinite(price) || price <= 0) return undefined;
  return {
    symbol,
    name: displayName,
    price,
    change: Number.isFinite(change) ? change : 0,
    changeAmount: Number.isFinite(changeAmount) ? changeAmount : 0,
  };
}

function parseSinaFuturesLine(
  text: string,
  code: string,
  symbol: string,
  name: string
): IndexCardItem | undefined {
  const match = text.match(new RegExp(`hq_str_${code}="([^"]+)"`));
  if (!match || !match[1]) return undefined;
  const parts = match[1].split(",");
  const cur = parseFloat(parts[0] || "");
  if (!Number.isFinite(cur) || cur <= 0) return undefined;
  const prevRaw = parseFloat(parts[7] || "");
  const prev = Number.isFinite(prevRaw) && prevRaw > 0 ? prevRaw : cur;
  const chg = prev > 0 ? ((cur - prev) / prev) * 100 : 0;
  return { symbol, name, price: cur, change: chg, changeAmount: cur - prev };
}

const GLOBAL_FX_PAIRS: ReadonlyArray<{
  key: string;
  symbol: string;
  name: string;
}> = [
  { key: "fx_seurusd", symbol: "EURUSD", name: "欧元/美元" },
  { key: "fx_sgbpusd", symbol: "GBPUSD", name: "英镑/美元" },
  { key: "fx_susdjpy", symbol: "USDJPY", name: "美元/日元" },
  { key: "fx_saudusd", symbol: "AUDUSD", name: "澳元/美元" },
  { key: "fx_seurcnh", symbol: "EURCNH", name: "欧元/离岸人民币" },
  { key: "fx_shkdcnh", symbol: "HKDCNH", name: "港元/离岸人民币" },
];

function parseSinaFxLine(
  text: string,
  code: string,
  symbol: string,
  name: string
): IndexCardItem | undefined {
  const match = text.match(new RegExp(`hq_str_${code}="([^"]+)"`));
  const cur = extractFxPrice(text, code);
  if (!match || !match[1] || cur === undefined) return undefined;
  const parts = match[1].split(",");
  const prevRaw = parseFloat(parts[3] || "");
  const prev = Number.isFinite(prevRaw) && prevRaw > 0 ? prevRaw : cur;
  const chg = prev > 0 ? ((cur - prev) / prev) * 100 : 0;
  return { symbol, name, price: cur, change: chg, changeAmount: cur - prev };
}

function formatZonedClock(timeZone: string, date: Date): string {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const hour = parts.find((p) => p.type === "hour")?.value || "00";
    const minute = parts.find((p) => p.type === "minute")?.value || "00";
    return `${hour === "24" ? "00" : hour}:${minute}`;
  } catch {
    return "--:--";
  }
}

function isWeekdayWindowOpen(timeZone: string, startMin: number, endMin: number, date: Date): boolean {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const { day, totalMinutes } = getZonedTimeParts(fmt, date);
    if (day === 0 || day === 6) return false;
    return totalMinutes >= startMin && totalMinutes <= endMin;
  } catch {
    return false;
  }
}

function buildGlobalMarketStatuses(now: Date = new Date()): GlobalMarketStatusItem[] {
  const aOpen = isAShareMarketOpen(now);
  const hkOpen = isHKMarketOpen(now);
  const usOpen = isUSMarketOpen(now);
  const euOpen = isWeekdayWindowOpen("Europe/London", 8 * 60, 16 * 60 + 30, now);
  const jpOpen = isWeekdayWindowOpen("Asia/Tokyo", 9 * 60, 15 * 60 + 30, now);

  return [
    {
      name: "A 股市场",
      region: "沪深京",
      isOpen: aOpen,
      statusText: aOpen ? "交易中" : isAShareHoliday(now) ? "节假日休市" : "已休市",
      localTime: `北京时间 ${formatZonedClock("Asia/Shanghai", now)}`,
    },
    {
      name: "港股市场",
      region: "HKEX",
      isOpen: hkOpen,
      statusText: hkOpen ? "交易中" : isHKHoliday(now) ? "节假日休市" : "已休市",
      localTime: `香港时间 ${formatZonedClock("Asia/Hong_Kong", now)}`,
    },
    {
      name: "美股市场",
      region: "NYSE / NASDAQ",
      isOpen: usOpen,
      statusText: usOpen ? "交易中" : isUSHoliday(now) ? "节假日休市" : "已休市",
      localTime: `美东时间 ${formatZonedClock("America/New_York", now)}`,
    },
    {
      name: "欧洲市场",
      region: "LSE / DAX / CAC",
      isOpen: euOpen,
      statusText: euOpen ? "交易时段" : "已休市",
      localTime: `伦敦时间 ${formatZonedClock("Europe/London", now)}`,
    },
    {
      name: "日韩市场",
      region: "TSE / KRX",
      isOpen: jpOpen,
      statusText: jpOpen ? "交易时段" : "已休市",
      localTime: `东京时间 ${formatZonedClock("Asia/Tokyo", now)}`,
    },
    {
      name: "加密货币",
      region: "7×24 全天候",
      isOpen: true,
      statusText: "7×24 交易中",
      localTime: `UTC ${formatZonedClock("UTC", now)}`,
    },
  ];
}

/**
 * 获取全球宏观核心股指与大宗外汇数据
 */
export async function fetchGlobalPanorama(
  options: CryptoNetworkOptions = { mode: "direct" }
): Promise<GlobalPanoramaData> {
  const symbols = "s_usDJI,s_usIXIC,s_usINX,s_hkHSI,s_hkHSTECH,s_sh000001";
  const url = `https://qt.gtimg.cn/q=${symbols}`;

  // 腾讯股指与新浪国际股指/商品外汇无依赖，并发发起
  const tencentReq = smartNetworkGet<ArrayBuffer>(url, options, {
    responseType: "arraybuffer",
    timeout: 5000,
  }).catch((e) => { logger.warn("panorama global tencent indices fetch failed", { reason: describeErrorForLog(e) }); return undefined; });
  const sinaKeys = [
    ...GLOBAL_SINA_INDICES.map((item) => item.key),
    "hf_GC",
    "hf_SI",
    "hf_CL",
    "hf_OIL",
    "fx_susdcnh",
    "DINIW",
    ...GLOBAL_FX_PAIRS.map((item) => item.key),
  ].join(",");
  const sinaUrl = `https://hq.sinajs.cn/list=${sinaKeys}`;
  const sinaReq = smartNetworkGet<ArrayBuffer>(sinaUrl, options, {
    responseType: "arraybuffer",
    timeout: 5000,
    headers: { Referer: "https://finance.sina.com.cn/" },
  }).catch((e) => { logger.warn("panorama global sina indices fetch failed", { reason: describeErrorForLog(e) }); return undefined; });

  const indices: IndexCardItem[] = [];
  const tencentResp = await tencentReq;
  if (tencentResp) {
    const text = decodeGbk(tencentResp.data);
    const lines = text.split(";");
    for (const line of lines) {
      const item = parseTencentSimpleLine(line.trim());
      if (item) indices.push(item);
    }
  }

  // 国际股指（英/德/法/日/韩/台）与大宗商品、外汇（通过新浪公共接口）
  const commodities: IndexCardItem[] = [];
  const fxRates: IndexCardItem[] = [];
  const sinaResp = await sinaReq;
  if (sinaResp) {
    const text = decodeGbk(sinaResp.data);

    for (const idx of GLOBAL_SINA_INDICES) {
      const item = parseSinaGlobalIndexLine(text, idx.key, idx.symbol, idx.name);
      if (item) indices.push(item);
    }

    const gcItem = parseSinaFuturesLine(text, "hf_GC", "GC", "纽约黄金 (COMEX)");
    if (gcItem) commodities.push(gcItem);

    const siItem = parseSinaFuturesLine(text, "hf_SI", "SI", "纽约白银 (COMEX)");
    if (siItem) commodities.push(siItem);

    const clItem = parseSinaFuturesLine(text, "hf_CL", "CL", "WTI 原油");
    if (clItem) commodities.push(clItem);

    const oilItem = parseSinaFuturesLine(text, "hf_OIL", "OIL", "布伦特原油");
    if (oilItem) commodities.push(oilItem);

    // 离岸人民币 USD/CNH：现价走 fxRateService 共享出口（[8] 最新价、[1] 买价兜底），[3] 为昨收（实测报文核验）
    const cnhItem = parseSinaFxLine(text, "fx_susdcnh", "USDCNH", "美元/离岸人民币");
    if (cnhItem) commodities.push(cnhItem);

    // 美元指数 DINIW：[1]/[8] 最新价，[3] 昨收
    const dxyMatch = text.match(/hq_str_DINIW="([^"]+)"/);
    if (dxyMatch && dxyMatch[1]) {
      const parts = dxyMatch[1].split(",");
      const dxyCur = parseFloat(parts[1] || parts[8] || "");
      const dxyPrevRaw = parseFloat(parts[3] || "");
      if (Number.isFinite(dxyCur) && dxyCur > 0) {
        const dxyPrev = Number.isFinite(dxyPrevRaw) && dxyPrevRaw > 0 ? dxyPrevRaw : dxyCur;
        const dxyChg = dxyPrev > 0 ? ((dxyCur - dxyPrev) / dxyPrev) * 100 : 0;
        commodities.push({ symbol: "DXY", name: "美元指数", price: dxyCur, change: dxyChg, changeAmount: dxyCur - dxyPrev });
      }
    }

    for (const fx of GLOBAL_FX_PAIRS) {
      const fxItem = parseSinaFxLine(text, fx.key, fx.symbol, fx.name);
      if (fxItem) fxRates.push(fxItem);
    }
  }

  return {
    indices,
    commodities,
    fxRates,
    marketStatuses: buildGlobalMarketStatuses(),
  };
}

const HK_INDEX_SYMBOLS: ReadonlySet<string> = new Set([
  "HSI",
  "HSTECH",
  "HSCEI",
  "HSCCI",
  "VHSI",
  "02800",
]);

/**
 * 获取港股宽基与核心重仓龙头资产
 */
export async function fetchHkPanorama(
  options: CryptoNetworkOptions = { mode: "direct" }
): Promise<HKPanoramaData> {
  const indexSymbols = "s_hkHSI,s_hkHSTECH,s_hkHSCEI,s_hkHSCCI,s_hkVHSI,s_hk02800";
  const leaderSymbols =
    "s_hk00700,s_hk03690,s_hk09988,s_hk01810,s_hk01024,s_hk00941,s_hk00005,s_hk01299,s_hk00981," +
    "s_hk09618,s_hk09999,s_hk09888,s_hk01211,s_hk02015,s_hk09868,s_hk00388,s_hk00939,s_hk01398,s_hk02318,s_hk00883";

  const indices: IndexCardItem[] = [];
  const leaders: TreemapInputItem[] = [];
  const rankCandidates: Array<PanoramaRankCardItem & { sortVal: number }> = [];

  try {
    const resp = await smartNetworkGet<ArrayBuffer>(`https://qt.gtimg.cn/q=${indexSymbols},${leaderSymbols}`, options, {
      responseType: "arraybuffer",
      timeout: 5000,
    });
    const text = decodeGbk(resp.data);
    const lines = text.split(";");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/="([^"]+)"/);
      if (!match || !match[1]) continue;
      const p = match[1].split("~");
      if (p.length < 6) continue;

      const name = p[1] || "";
      const symbol = p[2] || "";
      const price = parseFloat(p[3] || "0") || 0;
      const changeAmount = parseFloat(p[4] || "0") || 0;
      const change = parseFloat(p[5] || "0") || 0;

      if (HK_INDEX_SYMBOLS.has(symbol)) {
        indices.push({ symbol, name, price, change, changeAmount });
      } else {
        // p[7] 在长度守卫之外：缺失/非法时跳过该龙头，禁止 || 1 假兜底把热力图退化为等权
        const volume = p.length > 7 ? parseFloat(p[7] || "") : NaN;
        if (!Number.isFinite(volume) || volume <= 0) continue;
        leaders.push({
          id: symbol,
          name,
          value: volume,
          change,
          extra: `HK$${price.toFixed(2)} (${change >= 0 ? "+" : ""}${change.toFixed(2)}%)`,
        });
        rankCandidates.push({
          symbol,
          name,
          price,
          change,
          metricLabel: `成交 ${formatAmount(volume)}`,
          sortVal: volume,
        });
      }
    }
  } catch {
    // 回退
  }

  const topTurnover: PanoramaRankCardItem[] = rankCandidates
    .sort((a, b) => b.sortVal - a.sortVal)
    .slice(0, 6)
    .map(({ sortVal: _sortVal, ...rest }) => rest);

  return { indices, leaders, topTurnover };
}

/**
 * 获取美股核心基准指数与权重龙头资产
 */
export async function fetchUsPanorama(
  options: CryptoNetworkOptions = { mode: "direct" }
): Promise<USPanoramaData> {
  const indexSymbols = "s_usDJI,s_usIXIC,s_usINX,s_usNDX,s_usVIX,s_usIWM";
  const mag7Symbols =
    "s_usAAPL,s_usMSFT,s_usNVDA,s_usGOOGL,s_usAMZN,s_usMETA,s_usTSLA," +
    "s_usAVGO,s_usTSM,s_usLLY,s_usWMT,s_usJPM,s_usV,s_usAMD,s_usXOM,s_usCOST,s_usPLTR,s_usORCL,s_usUNH,s_usNFLX";

  const indices: IndexCardItem[] = [];
  const mag7: TreemapInputItem[] = [];
  const rankCandidates: Array<PanoramaRankCardItem & { sortVal: number }> = [];

  try {
    const resp = await smartNetworkGet<ArrayBuffer>(`https://qt.gtimg.cn/q=${indexSymbols},${mag7Symbols}`, options, {
      responseType: "arraybuffer",
      timeout: 5000,
    });
    const text = decodeGbk(resp.data);
    const lines = text.split(";");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/="([^"]+)"/);
      if (!match || !match[1]) continue;
      const p = match[1].split("~");
      if (p.length < 6) continue;

      const name = p[1] || "";
      const symbol = p[2] || "";
      const price = parseFloat(p[3] || "0") || 0;
      const changeAmount = parseFloat(p[4] || "0") || 0;
      const change = parseFloat(p[5] || "0") || 0;

      if (symbol.startsWith(".") || symbol === "IWM.AM") {
        const displaySymbol = symbol === "IWM.AM" ? "IWM" : symbol;
        const displayName = symbol === "IWM.AM" ? "罗素2000ETF" : name;
        indices.push({ symbol: displaySymbol, name: displayName, price, change, changeAmount });
      } else {
        // p[8] 是市值（亿美元），在长度守卫之外：缺失/非法时跳过，禁止 || 1 假兜底
        const marketCap = p.length > 8 ? parseFloat(p[8] || "") : NaN;
        if (!Number.isFinite(marketCap) || marketCap <= 0) continue;
        const cleanName = symbol.split(".")[0] || name;
        mag7.push({
          id: cleanName,
          name: cleanName,
          value: marketCap,
          change,
          extra: `$${price.toFixed(2)} ｜ 市值 $${(marketCap / 1e4).toFixed(2)}万亿`,
        });
        rankCandidates.push({
          symbol: cleanName,
          name,
          price,
          change,
          metricLabel: `市值 $${(marketCap / 1e4).toFixed(2)}万亿`,
          sortVal: marketCap,
        });
      }
    }
  } catch {
    // 回退
  }

  const topMarketCap: PanoramaRankCardItem[] = rankCandidates
    .sort((a, b) => b.sortVal - a.sortVal)
    .slice(0, 6)
    .map(({ sortVal: _sortVal, ...rest }) => rest);

  return { indices, mag7, topMarketCap };
}

const FUND_BENCHMARK_SYMBOLS: ReadonlySet<string> = new Set([
  "510300",
  "588000",
  "159915",
  "510500",
  "513180",
  "518880",
]);

/**
 * 获取全市场热门 ETF 榜
 */
export async function fetchFundPanorama(
  options: CryptoNetworkOptions = { mode: "direct" }
): Promise<FundPanoramaData> {
  const etfSymbols =
    "s_sh510050,s_sh510300,s_sh588000,s_sz159915,s_sh512480,s_sh512880,s_sh513180,s_sh513100,s_sh518880,s_sh515080," +
    "s_sh510500,s_sh512100,s_sh513050,s_sh512800,s_sh512690,s_sh510880,s_sh513060,s_sz159928,s_sh512170,s_sh512010,s_sh512660,s_sh515790";
  const benchmarkEtfs: IndexCardItem[] = [];
  const popularEtfs: TreemapInputItem[] = [];
  const rankCandidates: Array<PanoramaRankCardItem & { sortVal: number }> = [];

  try {
    const resp = await smartNetworkGet<ArrayBuffer>(`https://qt.gtimg.cn/q=${etfSymbols}`, options, {
      responseType: "arraybuffer",
      timeout: 5000,
    });
    const text = decodeGbk(resp.data);
    const lines = text.split(";");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/="([^"]+)"/);
      if (!match || !match[1]) continue;
      const p = match[1].split("~");
      if (p.length < 8) continue;

      const name = p[1] || "";
      const symbol = p[2] || "";
      const price = parseFloat(p[3] || "0") || 0;
      const changeAmount = parseFloat(p[4] || "0") || 0;
      const change = parseFloat(p[5] || "0") || 0;
      const turnoverWan = parseFloat(p[7] || ""); // 万元成交额；缺失/非法跳过，禁止 || 1 假兜底
      if (!Number.isFinite(turnoverWan) || turnoverWan <= 0) continue;

      if (FUND_BENCHMARK_SYMBOLS.has(symbol)) {
        benchmarkEtfs.push({ symbol, name, price, change, changeAmount });
      }

      popularEtfs.push({
        id: symbol,
        name,
        value: turnoverWan,
        change,
        extra: `净值: ${price.toFixed(3)} ｜ 成交: ${formatAmount(turnoverWan * 1e4)}`,
      });
      rankCandidates.push({
        symbol,
        name,
        price,
        change,
        metricLabel: `成交 ${formatAmount(turnoverWan * 1e4)}`,
        sortVal: turnoverWan,
      });
    }
  } catch {
    // 回退
  }

  const topTurnover: PanoramaRankCardItem[] = rankCandidates
    .sort((a, b) => b.sortVal - a.sortVal)
    .slice(0, 6)
    .map(({ sortVal: _sortVal, ...rest }) => rest);

  return { benchmarkEtfs, popularEtfs, topTurnover };
}
