// src/services/symbolSearchService.ts
import { smartNetworkGet } from "./network.ts";
import { readConfig, SECTION_DEFAULT_GROUP_NAMES } from "../utils/config.ts";
import { decodeGbk } from "../utils/encoding.ts";
import { isContractAddress, stripUSExchangeSuffix } from "../utils/symbolIdentity.ts";
import { logger, describeForLog } from "../utils/logger.ts";

/** 搜索命中结果条目 */
export interface SearchResultItem {
  symbol: string;        // 规范化后的标的代码 (如 sh600519, sz000001, hk00700, AAPL)
  name: string;          // 标的名称 (如 贵州茅台, 平安银行, 腾讯控股, Apple)
  type: "A_SHARE" | "HK_STOCK" | "US_STOCK" | "CRYPTO" | "ALPHA_TOKEN"; // 资产类型
  pinyin?: string | undefined; // 拼音缩写 (如 gzmt, payh, txkg)
  defaultGroup: string;  // 默认分组建议 (A股, 港股, 美股, 基金)
  hint: string;          // 提示描述
}

/** 腾讯 Smartbox 联想搜索接口地址 */
export const TENCENT_SMARTBOX_URL = "https://smartbox.gtimg.cn/s3/";

/** 内存短期搜索缓存 (TTL: 60 秒) */
interface CacheEntry {
  timestamp: number;
  items: SearchResultItem[];
  ttlMs: number;
}
const SEARCH_CACHE_TTL_MS = 60 * 1000;
// 空结果只短暂缓存：避免上游瞬时无结果被 60s 锁死，也避免重复空搜打满接口
const SEARCH_EMPTY_CACHE_TTL_MS = 5 * 1000;
const MAX_SEARCH_CACHE_SIZE = 200;
/** 搜索服务运行时状态：集中管理模块级可变缓存，便于统一重置与测试隔离。 */
interface SymbolSearchRuntimeState {
  searchCache: Map<string, CacheEntry>;
}
const state: SymbolSearchRuntimeState = {
  searchCache: new Map<string, CacheEntry>(),
};

/** 重置搜索缓存（供测试使用） */
export function resetSearchCacheForTesting(): void {
  state.searchCache.clear();
}

/** 解码腾讯接口返回的 Unicode 转义字符 (如 \u8d35\u5dde -> 贵州) */
export function decodeUnicodeEscapes(input: string): string {
  if (!input.includes("\\u")) {
    return input;
  }
  return input.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => {
    try {
      return String.fromCharCode(parseInt(hex, 16));
    } catch {
      return `\\u${hex}`;
    }
  });
}

/**
 * 解析腾讯 Smartbox 原始响应文本
 * 原始报文格式示例：
 * v_hint="sh~600519~\u8d35\u5dde\u8305\u53f0~gzmt~GP-A^hk~00700~\u817e\u8baf\u63a7\u80a1~txkg~GP^us~aapl.oq~Apple~apple~GP";
 * 或无匹配时：
 * v_hint="N";
 */
export function parseSmartboxResponse(rawText: string): SearchResultItem[] {
  if (!rawText || typeof rawText !== "string") {
    return [];
  }

  // 提取引号内部有效文本
  const match = rawText.match(/v_hint="([^"]*)"/);
  const payload = match ? match[1] : rawText.trim();
  if (!payload || payload === "N") {
    return [];
  }

  // 解码可能存在的 Unicode 转义
  const decodedPayload = decodeUnicodeEscapes(payload);

  const rawEntries = decodedPayload.split("^");
  const results: SearchResultItem[] = [];

  for (const entry of rawEntries) {
    if (!entry) continue;
    const parts = entry.split("~");
    if (parts.length < 3) continue;

    const market = parts[0]?.trim().toLowerCase() || "";
    const rawCode = parts[1]?.trim() || "";
    const name = parts[2]?.trim() || "";
    const pinyin = parts[3]?.trim() || "";
    const rawType = (parts[4]?.trim() || "").toUpperCase();

    if (!market || !rawCode || !name) continue;

    // 过滤权证/牛熊证/涡轮 (QZ)，降低散户误选风险
    if (rawType === "QZ") {
      continue;
    }

    // 1. A 股市场 (沪/深/北)
    if (market === "sh" || market === "sz" || market === "bj") {
      const fullSymbol = `${market}${rawCode}`;
      // 场内基金/ETF 智能识别
      const isFund = /^(5[0168]\d{4}|1[56]\d{4})$/.test(rawCode) || rawType === "ETF" || rawType === "LOF";
      results.push({
        symbol: fullSymbol,
        name,
        type: "A_SHARE",
        pinyin: pinyin !== "*" ? pinyin : undefined,
        defaultGroup: isFund ? SECTION_DEFAULT_GROUP_NAMES.fund : SECTION_DEFAULT_GROUP_NAMES.aShare,
        // 指数（ZS）/债券（ZQ）与普通 A 股同属 A_SHARE 报价通道，但提示须如实区分
        hint: isFund
          ? `场内基金/ETF (${fullSymbol})`
          : rawType === "ZS"
            ? `指数 (${fullSymbol})`
            : rawType === "ZQ"
              ? `债券 (${fullSymbol})`
              : `A股 (${fullSymbol})`,
      });
      continue;
    }

    // 2. 港股市场
    if (market === "hk") {
      // 港股标的分两类，绝不能一律 padStart(5,"0")：
      // - 数字代码（00700）才需要补足 5 位；
      // - 字母指数/衍生代码（HSI、HSTECH）补零会变成 hk00HSI，腾讯接口查不到，
      //   后续 toSinaCode 也返回 null，用户从搜索框添加恒生指数会得到一个永久空报价。
      const formattedCode = /^\d+$/.test(rawCode) ? rawCode.padStart(5, "0") : rawCode.toUpperCase();
      const fullSymbol = `hk${formattedCode}`;
      results.push({
        symbol: fullSymbol,
        name,
        type: "HK_STOCK",
        pinyin: pinyin !== "*" ? pinyin : undefined,
        defaultGroup: SECTION_DEFAULT_GROUP_NAMES.hkStock,
        hint: rawType === "ZS" ? `港股指数 (${fullSymbol})` : `港股 (${fullSymbol})`,
      });
      continue;
    }

    // 3. 美股市场
    if (market === "us") {
      // 剔除交易所后缀 (如 .oq, .n, .am, .ps)，但保留 BRK.B 这类类股后缀。
      // 共用 stripUSExchangeSuffix：搜素结果与行情解析必须同一口径，
      // 否则「搜索到的 BRK.B」与「行情回报的 BRK.B」会被归成不同标的（§5.5）。
      const ticker = stripUSExchangeSuffix(rawCode).toUpperCase();
      if (!ticker) continue;
      results.push({
        symbol: ticker,
        name,
        type: "US_STOCK",
        pinyin: pinyin !== "*" ? pinyin : undefined,
        defaultGroup: SECTION_DEFAULT_GROUP_NAMES.usStock,
        hint: rawType === "ZS" ? `美股指数 (${ticker})` : `美股 (${ticker})`,
      });
      continue;
    }
  }

  // 去重：同 type+symbol 只保留首条（上游偶有重复条目）
  const seenKeys = new Set<string>();
  const deduped = results.filter((r) => {
    const key = `${r.type}:${r.symbol}`;
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  results.length = 0;
  results.push(...deduped);

  // 市场权重重排：A股/基金 (0) > 港股 (1) > 美股 (2)
  // 确保同名跨市场（如“中国银行”）优先呈现 A 股主板，避免误选美股 ADR
  const MARKET_PRIORITY: Record<string, number> = {
    A_SHARE: 0,
    HK_STOCK: 1,
    US_STOCK: 2,
    CRYPTO: 3,
    ALPHA_TOKEN: 4,
  };
  results.sort((a, b) => (MARKET_PRIORITY[a.type] ?? 9) - (MARKET_PRIORITY[b.type] ?? 9));

  return results;
}

/**
 * 按关键字（证券代码 / 中文名 / 拼音缩写）联想检索标的（仅支持 A股 / 港股 / 美股 / 基金）
 * Binance 与 DEX Alpha 维持原有的代码/币对/合约直接输入方式，不接入此处的联想检索
 * 内部自持 60s TTL 缓存与防抖支持
 */
export interface SearchSymbolsResult {
  items: SearchResultItem[];
  // 抓取/配置错误信息；无结果但请求成功时缺省，用于区分「错误」与「无匹配」
  error?: string;
}

// 代理地址指纹：只入哈希不入明文，避免含凭据的 proxyUrl 驻留缓存键
function proxyFingerprint(proxyUrl: string | undefined): string {
  if (!proxyUrl) return "-";
  let h = 5381;
  for (let i = 0; i < proxyUrl.length; i++) {
    h = ((h << 5) + h + proxyUrl.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

export async function searchSymbolsWithStatus(
  query: string,
  customNetworkOpts?: { mode?: "direct" | "proxy"; proxyUrl?: string }
): Promise<SearchSymbolsResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { items: [] };
  }

  // 明确排除链上 DEX 合约地址或显式加密货币币对（如 BTCUSDT），避免浪费腾讯股票接口请求
  if (isContractAddress(trimmed) || /^[a-zA-Z0-9]+(?:USDT|USDC|FDUSD)$/i.test(trimmed)) {
    return { items: [] };
  }

  const url = `${TENCENT_SMARTBOX_URL}?t=all&q=${encodeURIComponent(trimmed)}`;

  try {
    // 组装出网参数，优先遵循 A股 板块网络设置（Smartbox 位于腾讯国内域名）；
    // readConfig 置于 try 内：配置读取异常时以 error 状态返回，而非向调用方 reject
    const config = readConfig();
    const netOpts: { mode: "direct" | "proxy"; proxyUrl?: string } = {
      mode: customNetworkOpts?.mode ?? config.aShare?.networkMode ?? "direct",
      ...(customNetworkOpts?.proxyUrl || config.aShare?.proxyUrl ? { proxyUrl: customNetworkOpts?.proxyUrl || config.aShare?.proxyUrl } : {}),
    };

    // 缓存键纳入网络配置：切换直连/代理或更换代理后不得命中旧出口的结果；
    // proxyUrl 只以哈希指纹入键，明文凭据不驻留。
    const cacheKey =
      `${trimmed.toLowerCase()}|${netOpts.mode}|${netOpts.mode === "proxy" ? proxyFingerprint(netOpts.proxyUrl) : "-"}`;
    const cached = state.searchCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < cached.ttlMs) {
      return { items: cached.items };
    }

    const res = await smartNetworkGet<ArrayBuffer>(url, netOpts, {
      responseType: "arraybuffer",
      timeout: 3500,
    });

    let rawText = "";
    const data: unknown = res.data;
    if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
      rawText = decodeGbk(data);
    } else if (typeof data === "string") {
      rawText = data;
    } else {
      rawText = String(data || "");
    }

    const items = parseSmartboxResponse(rawText);

    // 写入内存短期缓存（空结果短 TTL，见 SEARCH_EMPTY_CACHE_TTL_MS）
    if (state.searchCache.size >= MAX_SEARCH_CACHE_SIZE) {
      const keys = Array.from(state.searchCache.keys());
      for (let i = 0; i < Math.floor(keys.length / 2); i++) {
        const k = keys[i];
        if (k) state.searchCache.delete(k);
      }
    }
    state.searchCache.set(cacheKey, {
      timestamp: Date.now(),
      items,
      ttlMs: items.length > 0 ? SEARCH_CACHE_TTL_MS : SEARCH_EMPTY_CACHE_TTL_MS,
    });

    return { items };
  } catch (err: unknown) {
    // 错误不写缓存、不与无结果混淆：warn 级别记录并以 error 状态返回。
    // 用户搜索词属于外部输入，不得原样进 OutputChannel。
    logger.warn(`[symbolSearchService] search failed for query ${describeForLog(trimmed)}:`, err);
    return { items: [], error: String((err as Error)?.message || err) };
  }
}

export async function searchSymbols(
  query: string,
  customNetworkOpts?: { mode?: "direct" | "proxy"; proxyUrl?: string }
): Promise<SearchResultItem[]> {
  return (await searchSymbolsWithStatus(query, customNetworkOpts)).items;
}
