// src/services/binanceService.ts
import type { MarketItem } from "../types";
import { cryptoGet, type CryptoNetworkOptions } from "./network.ts";
import { DEFAULT_PROXY_URL } from "../utils/proxyUrl.ts";
import { logger, describeListForLog } from "../utils/logger.ts";
import { chunkArray } from "../utils/array.ts";
import { mapWithConcurrency, DEFAULT_CONCURRENCY_LIMIT } from "../utils/concurrency.ts";
import { InvalidSymbolCache } from "../utils/invalidSymbolCache.ts";

export interface BinanceTicker24hr {
  symbol: string;
  priceChange: string;
  priceChangePercent: string;
  lastPrice: string;
  openPrice: string;
  highPrice: string;
  lowPrice: string;
  prevClosePrice: string;
  volume: string;
  quoteVolume: string;
}

// 币安现货常见计价资产后缀（显示名拆分与计价币种识别共用同一列表）。
// 按长度降序排列，保证 FDUSD 等长后缀优先于 USD 被匹配。
const QUOTE_ASSETS = [
  "FDUSD", "USDT", "USDC", "BUSD", "TUSD",
  "DOGE", "TRY", "EUR", "GBP", "JPY", "AUD", "BRL", "ARS", "MXN", "ZAR",
  "PLN", "UAH", "NGN", "IDR", "PHP", "VND", "CAD", "CHF", "HKD", "TWD",
  "THB", "NZD", "SEK", "NOK", "DKK", "CZK", "HUF", "RON", "COP", "PEN",
  "CLP", "KES", "RUB", "INR", "BTC", "ETH", "BNB", "SOL", "XRP", "DAI", "USD",
] as const;

// 稳定币计价集合：统一按 U 本位（USDT）表达
const STABLE_QUOTES: ReadonlySet<string> = new Set(["USDT", "USDC", "FDUSD", "BUSD", "TUSD", "DAI"]);

// 严格全串数值解析：拒绝 "12abc"、""、NaN、Infinity 等脏数据，非法返回 undefined
function strictNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

// 价格类字段：非有限或 <=0 视为缺失（undefined），禁止伪装成 0 价
function posNum(v: unknown): number | undefined {
  const n = strictNum(v);
  return n !== undefined && n > 0 ? n : undefined;
}

// 量类字段：负数或非有限视为缺失，真实的 0 保留
function nonNegNum(v: unknown): number | undefined {
  const n = strictNum(v);
  return n !== undefined && n >= 0 ? n : undefined;
}

// 从未知错误中提取结构化 HTTP 状态码（只认 response.status / status，不做字符串匹配）
function httpStatus(err: unknown): number | undefined {
  const e = err as { response?: { status?: unknown }; status?: unknown } | null | undefined;
  const st = e?.response?.status ?? e?.status;
  return typeof st === "number" && Number.isFinite(st) ? st : undefined;
}

// 429 / 5xx：限流或上游故障，绝不计失效、不放大补查
function isRateLimitOrServer(status: number | undefined): boolean {
  return status === 429 || (status !== undefined && status >= 500);
}

/** fetchQuotes 的结果：行情 + 本次调用是否发生网络/代理级失败（区别于「币对下架返回 400」） */
export interface BinanceFetchResult {
  quotes: MarketItem[];
  hadNetworkError: boolean;
}

export class BinanceService {
  /** 无效标的临时抑制缓存（下架/400/连续超时） */
  private readonly suppression = new InvalidSymbolCache({
    maxConsecutiveFailures: 3,
    normalize: (raw) => this.normalizeSymbol(raw),
    serviceTag: "[BinanceService]",
  });

  private readonly CHUNK_SIZE = 50;

  public clearInvalidCache(): void {
    this.suppression.clear();
  }

  /** 清除指定标的的临时失效抑制与失败计数（用于 TTL 内重新添加的标的立即重试，P2-4） */
  public clearSuppression(symbols: readonly string[]): void {
    this.suppression.clearSuppression(symbols);
  }

  /** 修剪已不在当前自选中的标的的抑制与失败计数，防止 Map 随历史标的无界增长 */
  public pruneInactiveSymbols(activeSymbols: readonly string[]): void {
    this.suppression.pruneInactive(activeSymbols);
  }

  public isSymbolSuppressed(s: string): boolean {
    return this.suppression.isSuppressed(s);
  }

  public markSymbolInvalidForTest(s: string): void {
    this.suppression.markInvalid(s);
  }

  public normalizeSymbol(raw: string): string {
    return raw.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  }

  public formatDisplayName(symbol: string): string {
    for (const q of QUOTE_ASSETS) {
      if (symbol.endsWith(q) && symbol.length > q.length) {
        return `${symbol.slice(0, -q.length)}/${q}`;
      }
    }
    return symbol;
  }

  // 严格解析单个 ticker：价格非有限或 <=0、元素形状非法时返回 null（fetch 路径跳过并计失败）。
  // open/prevClose/high/low 负数或非有限按缺失（undefined）；volume/turnover 负数或非有限按缺失；
  // change/changePercent 非有限时由价格与参考价（prevClose/open）推导，无参考价时收敛为 0。
  public parseTickerItemOrNull(item: BinanceTicker24hr): MarketItem | null {
    if (!item || typeof item !== "object") return null;
    const sym = typeof item.symbol === "string" ? this.normalizeSymbol(item.symbol) : "";
    if (!sym) return null;
    const price = posNum(item.lastPrice);
    if (price === undefined) return null;

    // 按币对后缀识别计价资产：稳定币计价按 U 本位，BTC/ETH 计价如实标注，
    // 其他计价（BNB/SOL/法币等）无对应 currency 枚举，一律 undefined，禁止冒标 USDT。
    const quote = QUOTE_ASSETS.find((q) => sym.endsWith(q) && sym.length > q.length);
    const currency: MarketItem["currency"] =
      quote === "BTC" || quote === "ETH" ? quote
      : quote !== undefined && STABLE_QUOTES.has(quote) ? "USDT"
      : undefined;

    const open = posNum(item.openPrice);
    const prevClose = posNum(item.prevClosePrice);
    const ref = prevClose ?? open;

    let changePercent = strictNum(item.priceChangePercent);
    // 涨跌幅 <=-100 与正价格矛盾，视为脏数据，改由参考价推导
    if (changePercent !== undefined && changePercent <= -100) changePercent = undefined;
    if (changePercent === undefined) {
      changePercent = ref !== undefined ? ((price - ref) / ref) * 100 : 0;
    }
    let change = strictNum(item.priceChange);
    if (change === undefined) {
      change = ref !== undefined ? price - ref : 0;
    }

    return {
      id: sym,
      name: this.formatDisplayName(sym),
      symbol: sym,
      type: "CRYPTO",
      price,
      changePercent,
      open,
      prevClose,
      high: posNum(item.highPrice),
      low: posNum(item.lowPrice),
      change,
      volume: nonNegNum(item.volume),
      turnover: nonNegNum(item.quoteVolume),
      currency,
      dataSource: "Binance",
    };
  }

  // 兼容既有签名（返回 MarketItem）：价格非法时抛 RangeError，
  // fetch 路径应改用 parseTickerItemOrNull 跳过非法标的而非整批崩溃。
  public parseTickerItem(item: BinanceTicker24hr): MarketItem {
    const parsed = this.parseTickerItemOrNull(item);
    if (!parsed) {
      throw new RangeError("[BinanceService] ticker 价格非法或元素形状无效，拒绝入账");
    }
    return parsed;
  }

  /**
   * 批量拉取 Binance 行情（支持大批量分批切片保护，彻底规避 100 标的上限）
   * @param symbols 币对列表
   * @param options 网络代理配置（强制代理/直连、指定代理URL）
   */
  async fetchQuotes(
    symbols: string[],
    options: CryptoNetworkOptions = { mode: "proxy", proxyUrl: DEFAULT_PROXY_URL }
  ): Promise<BinanceFetchResult> {
    if (!symbols.length) { return { quotes: [], hadNetworkError: false }; }

    const cleanSymbols = [...new Set(symbols.map((s) => this.normalizeSymbol(s)).filter(Boolean))];
    if (!cleanSymbols.length) { return { quotes: [], hadNetworkError: false }; }

    // 过滤掉当前仍在抑制期内的失效币种，保证批量接口可以一次性成功
    const activeSymbols = cleanSymbols.filter((s) => !this.suppression.isSuppressed(s));
    if (!activeSymbols.length) { return { quotes: [], hadNetworkError: false }; }

    const chunks = chunkArray(activeSymbols, this.CHUNK_SIZE);
    // 分片并发上限（P3-18）：数百币对按 50/批切分后仍有若干批，用信号量把在飞批次钳制在 8 路，
    // 避免极端自选规模下打满本地 socket 与上游连接池。
    const results = await mapWithConcurrency(chunks, DEFAULT_CONCURRENCY_LIMIT, (batch) =>
      this.fetchBatch(batch, options)
    );

    const quotes: MarketItem[] = [];
    let hadNetworkError = false;
    for (const r of results) {
      quotes.push(...r.quotes);
      if (r.hadNetworkError) {
        hadNetworkError = true;
      }
    }
    return { quotes, hadNetworkError };
  }

  private async fetchBatch(
    activeSymbols: string[],
    options: CryptoNetworkOptions
  ): Promise<BinanceFetchResult> {
    if (!activeSymbols.length) { return { quotes: [], hadNetworkError: false }; }

    const requested = new Set(activeSymbols);
    const symbolsParam = encodeURIComponent(JSON.stringify(activeSymbols));
    const endpoints = [
      `https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${symbolsParam}`,
      `https://api.binance.com/api/v3/ticker/24hr?symbols=${symbolsParam}`,
    ];

    let count400 = 0;
    let sawNetworkFailure = false;
    let sawMalformed = false;
    for (const url of endpoints) {
      try {
        const response = await cryptoGet<unknown>(url, options, { timeout: 12000 });
        const data: unknown = response.data;
        if (!Array.isArray(data)) {
          // 200 但响应非数组：形状非法，按失败处理并尝试下一端点，不崩、不清零
          sawMalformed = true;
          continue;
        }
        // 身份核对：返回 symbol 必须在请求集内、去重、价格合法才入账并清零失败计数；
        // 缺失/非法标的逐个计失败（缺失不是网络错误，但绝不全批清零掩盖坏币）。
        const quotes: MarketItem[] = [];
        const matched = new Set<string>();
        for (const raw of data as BinanceTicker24hr[]) {
          const parsed = this.parseTickerItemOrNull(raw);
          if (!parsed || !requested.has(parsed.symbol) || matched.has(parsed.symbol)) continue;
          matched.add(parsed.symbol);
          quotes.push(parsed);
        }
        this.suppression.clearSuppression([...matched]);
        for (const s of activeSymbols) {
          if (!matched.has(s)) this.suppression.incrementFailure(s);
        }
        return { quotes, hadNetworkError: false };
      } catch (err: unknown) {
        const status = httpStatus(err);
        if (status === 400) {
          // 明确 invalid symbol：换下一端点确认，两端点都 400 才降级单查
          count400++;
          continue;
        }
        if (isRateLimitOrServer(status)) {
          // 429/5xx：不换域名立即重打、不计失效、不展开单查；
          // 尊重 Retry-After 的方式是不重试（批量场景避免长睡放大延迟），下轮轮询自然恢复。
          logger.warn("[BinanceService] 批量接口限流或上游故障 (HTTP " + String(status) + ")，本轮跳过且不计失效");
          return { quotes: [], hadNetworkError: true };
        }
        // 网络/代理/其他 HTTP 错误：尝试下一端点
        sawNetworkFailure = true;
      }
    }

    if (sawMalformed && count400 === 0 && !sawNetworkFailure) {
      // 两端点都 200 但形状非法：计失败（连续达阈值进入 TTL 抑制），不算网络错误
      for (const s of activeSymbols) this.suppression.incrementFailure(s);
      logger.error("[BinanceService] 批量响应形状非法（非数组），本批计失败: " + describeListForLog(activeSymbols));
      return { quotes: [], hadNetworkError: false };
    }

    // 仅两端点都明确 400（确认批内有非法/下架币对）才降级单查挽救其余正常币；
    // 任一端点网络失败时展开 50 路单查只会放大故障并误伤好币，直接按网络错误返回。
    if (count400 < endpoints.length) {
      logger.error("[BinanceService] All endpoints failed (network or proxy error) for: " + describeListForLog(activeSymbols));
      return { quotes: [], hadNetworkError: true };
    }

    const successfulItems: MarketItem[] = [];
    let sawSingleNetworkFailure = false;
    await mapWithConcurrency(activeSymbols, DEFAULT_CONCURRENCY_LIMIT, async (s) => {
      const singleUrl = `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(s)}`;
      try {
        const res = await cryptoGet<BinanceTicker24hr>(singleUrl, options, { timeout: 3500 });
        const parsed = this.parseTickerItemOrNull(res.data);
        // 身份核对：返回 symbol 必须与请求一致且价格合法才算成功
        if (!parsed || parsed.symbol !== s) {
          this.suppression.incrementFailure(s);
          return;
        }
        this.suppression.clearSuppression([s]);
        successfulItems.push(parsed);
      } catch (err: unknown) {
        const status = httpStatus(err);
        if (status === 400) {
          // 单查明确 invalid symbol 才标记失效抑制
          this.suppression.markInvalid(s);
        } else {
          // 429/5xx/网络错误：不计失效、不 incrementFailure，仅上报网络错误
          sawSingleNetworkFailure = true;
        }
      }
    });

    if (successfulItems.length > 0) {
      return { quotes: successfulItems, hadNetworkError: sawSingleNetworkFailure };
    }
    logger.error("[BinanceService] All endpoints and individual fallbacks failed for: " + describeListForLog(activeSymbols));
    return { quotes: [], hadNetworkError: sawSingleNetworkFailure };
  }

}