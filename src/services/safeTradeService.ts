// src/services/safeTradeService.ts
import type { MarketItem } from "../types";
import { cryptoGet, type CryptoNetworkOptions } from "./network.ts";
import { DEFAULT_PROXY_URL } from "../utils/proxyUrl.ts";
import { logger, describeForLog } from "../utils/logger.ts";
import { mapWithConcurrency, DEFAULT_CONCURRENCY_LIMIT } from "../utils/concurrency.ts";
import { InvalidSymbolCache } from "../utils/invalidSymbolCache.ts";

export interface SafeTradeTickerFields {
  buy?: string | number;
  sell?: string | number;
  low?: string | number;
  high?: string | number;
  open?: string | number;
  last?: string | number;
  vol?: string | number;
  volume?: string | number;
  amount?: string | number;
  // 上游有时返回 number 而非 string，解析层必须容忍，禁止直接 .replace 抛错
  price_change_percent?: string | number;
  id?: string;
  name?: string;
}

export interface SafeTradeTickerResponse extends SafeTradeTickerFields {
  at?: number | string;
  ticker?: SafeTradeTickerFields;
}

// 计价资产后缀（小写、按长度降序）：显示名拆分与 currency 识别共用
const QUOTE_ASSETS = [
  "fdusd", "usdt", "usdc", "busd", "tusd",
  "doge", "try", "eur", "gbp", "jpy", "aud", "brl", "ars", "mxn", "zar",
  "pln", "uah", "ngn", "idr", "php", "vnd", "cad", "chf", "hkd", "twd",
  "thb", "nzd", "sek", "nok", "dkk", "czk", "huf", "ron", "cop", "pen",
  "clp", "kes", "rub", "inr", "btc", "eth", "bnb", "sol", "xrp", "dai", "usd",
] as const;

const STABLE_QUOTES: ReadonlySet<string> = new Set(["usdt", "usdc", "fdusd", "busd", "tusd", "dai"]);

// 严格全串数值解析：容忍 string|number 与百分号后缀，拒绝 "12abc"、NaN、Infinity
function strictNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  let t = v.trim();
  if (t.endsWith("%")) t = t.slice(0, -1).trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

function posNum(v: unknown): number | undefined {
  const n = strictNum(v);
  return n !== undefined && n > 0 ? n : undefined;
}

function nonNegNum(v: unknown): number | undefined {
  const n = strictNum(v);
  return n !== undefined && n >= 0 ? n : undefined;
}

function httpStatus(err: unknown): number | undefined {
  const e = err as { response?: { status?: unknown }; status?: unknown } | null | undefined;
  const st = e?.response?.status ?? e?.status;
  return typeof st === "number" && Number.isFinite(st) ? st : undefined;
}

/** fetchQuotes 的结果：行情 + 本次调用是否发生网络/代理级失败（区别于 400/404 的失效标的） */
export interface SafeTradeFetchResult {
  quotes: MarketItem[];
  hadNetworkError: boolean;
}

export class SafeTradeService {
  /** 无效标的临时抑制缓存（下架/400/404/连续超时） */
  private readonly suppression = new InvalidSymbolCache({
    maxConsecutiveFailures: 3,
    normalize: (raw) => this.normalizeSymbol(raw),
    serviceTag: "[SafeTradeService]",
  });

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
    const stripped = raw.trim().replace(/^safetrade:/i, "").trim();
    return stripped.toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  public formatDisplayName(market: string): string {
    for (const q of QUOTE_ASSETS) {
      if (market.endsWith(q) && market.length > q.length) {
        const base = market.slice(0, -q.length).toUpperCase();
        return `${base}/${q.toUpperCase()}`;
      }
    }
    return market.toUpperCase();
  }

  public parseTicker(rawSymbol: string, market: string, data: SafeTradeTickerResponse): MarketItem | null {
    if (!data || typeof data !== "object") return null;
    // SafeTrade 直接返回扁平字段，同时兼容旧版 { at, ticker } 嵌套结构
    const t = data.ticker ?? data;
    if (!t || typeof t !== "object") return null;

    // 身份核对：返回的 id 若存在必须与请求 market 归一后一致，串话数据拒绝入账；
    // name 仅当呈交易对形态（归一后以已知计价后缀结尾）时核对，纯展示名（如币种全称）不误杀。
    for (const idCandidate of [data.id, t.id]) {
      if (typeof idCandidate === "string" && idCandidate.trim()) {
        if (this.normalizeSymbol(idCandidate) !== market) return null;
      }
    }
    for (const nameCandidate of [data.name, t.name]) {
      if (typeof nameCandidate === "string" && nameCandidate.trim()) {
        const norm = this.normalizeSymbol(nameCandidate);
        const pairLike = QUOTE_ASSETS.some((q) => norm.endsWith(q) && norm.length > q.length);
        if (pairLike && norm !== market) return null;
      }
    }

    const lastPrice = posNum(t.last);
    if (lastPrice === undefined) return null;

    // high/low/open 负数或非有限按缺失；vol/amount 负数或非有限按缺失
    const high = posNum(t.high);
    const low = posNum(t.low);
    const open = posNum(t.open);
    const volume = nonNegNum(t.volume ?? t.vol);
    const turnover = nonNegNum(t.amount);

    // price_change_percent 可能是 number：严格解析，禁止 .replace 抛错；
    // 极端值（<=-100）与正价格矛盾，视为脏数据，改由 open 推导或收敛为 0，
    // 防止 prev 推导出现负数/无穷。
    let changePercent = strictNum(t.price_change_percent);
    if (changePercent !== undefined && changePercent <= -100) changePercent = undefined;
    let change = 0;
    if (changePercent === undefined) {
      if (open !== undefined) {
        changePercent = ((lastPrice - open) / open) * 100;
        change = lastPrice - open;
      } else {
        changePercent = 0;
      }
    } else if (changePercent !== 0) {
      const prevPrice = lastPrice / (1 + changePercent / 100);
      if (Number.isFinite(prevPrice) && prevPrice > 0) {
        change = lastPrice - prevPrice;
      }
    }

    const name = (typeof data.name === "string" && data.name.trim()) ? data.name.trim() : this.formatDisplayName(market);

    // at 时间戳校验：容忍秒/毫秒；未来（超 5 分钟容差）、过旧（超 24h）或非有限一律不用，
    // updateTime 如实缺失，禁止用 Date.now() 冒充刚更新。
    let updateTime: number | undefined = undefined;
    const atRaw = strictNum(data.at);
    if (atRaw !== undefined && atRaw > 0) {
      const atMs = atRaw > 1e12 ? atRaw : atRaw * 1000;
      const now = Date.now();
      if (atMs <= now + 5 * 60 * 1000 && atMs >= now - 24 * 60 * 60 * 1000) {
        updateTime = atMs;
      }
    }

    // currency：稳定币计价按 U 本位，BTC/ETH 如实标注，其他计价或未知后缀一律 undefined
    const quote = QUOTE_ASSETS.find((q) => market.endsWith(q) && market.length > q.length);
    const currency: MarketItem["currency"] =
      quote === "btc" ? "BTC"
      : quote === "eth" ? "ETH"
      : quote !== undefined && STABLE_QUOTES.has(quote) ? "USDT"
      : undefined;

    const standardSymbol = rawSymbol.toLowerCase().startsWith("safetrade:")
      ? `safetrade:${market}`
      : rawSymbol;

    return {
      id: standardSymbol,
      name,
      symbol: standardSymbol,
      type: "CRYPTO",
      price: lastPrice,
      changePercent,
      change,
      open,
      high,
      low,
      volume,
      turnover,
      currency,
      updateTime,
      dataSource: "SafeTrade",
    };
  }

  public async fetchSingleQuote(
    symbol: string,
    options: CryptoNetworkOptions
  ): Promise<MarketItem | null> {
    return (await this.fetchSingleQuoteWithResult(symbol, options)).item;
  }

  /** 单币拉取的内部实现：返回值携带「是否网络/代理级失败」，供 fetchQuotes 聚合，避免共享字段并发互踩 */
  private async fetchSingleQuoteWithResult(
    symbol: string,
    options: CryptoNetworkOptions
  ): Promise<{ item: MarketItem | null; networkError: boolean }> {
    const market = this.normalizeSymbol(symbol);
    if (!market) return { item: null, networkError: false };

    if (this.suppression.isSuppressed(market)) {
      return { item: null, networkError: false };
    }

    const url = `https://safetrade.com/api/v2/trade/public/tickers/${market}`;
    try {
      const resp = await cryptoGet<SafeTradeTickerResponse>(url, options, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "application/json",
        },
      });

      const item = this.parseTicker(symbol, market, resp.data);
      if (!item) {
        // 200 但无有效 last 或身份不符：计失败（连续达阈值进 TTL 抑制），
        // 不是网络错误，也绝不能 clearSuppression 把坏标的当成功清零。
        this.suppression.incrementFailure(market);
        return { item: null, networkError: false };
      }
      this.suppression.clearSuppression([market]);
      return { item, networkError: false };
    } catch (err: unknown) {
      const status = httpStatus(err);
      if (status === 404 || status === 400) {
        this.suppression.markInvalid(market);
        return { item: null, networkError: false };
      }
      // 429/5xx/网络/代理错误：不计失效、不 incrementFailure，仅上报网络错误。
      // 429 尊重 Retry-After 的方式是不重试（批量场景避免长睡），下轮轮询恢复。
      const errObj = err as { message?: string } | null;
      logger.debug(`[SafeTradeService] 获取 ${describeForLog(symbol)} 失败:`, errObj?.message || err);
      return { item: null, networkError: true };
    }
  }

  public async fetchQuotes(
    symbols: string[],
    options: CryptoNetworkOptions = { mode: "proxy", proxyUrl: DEFAULT_PROXY_URL }
  ): Promise<SafeTradeFetchResult> {
    if (!symbols.length) return { quotes: [], hadNetworkError: false };
    const cleanSymbols = [...new Set(symbols.filter(Boolean))];
    // 单币并发上限（P3-18）：SafeTrade 每个标的一次 HTTP，数百标的若不限流会瞬时数百路并发。
    const results = await mapWithConcurrency(cleanSymbols, DEFAULT_CONCURRENCY_LIMIT, (sym) =>
      this.fetchSingleQuoteWithResult(sym, options)
    );
    const quotes: MarketItem[] = [];
    let hadNetworkError = false;
    for (const r of results) {
      if (r.item) {
        quotes.push(r.item);
      }
      if (r.networkError) {
        hadNetworkError = true;
      }
    }
    return { quotes, hadNetworkError };
  }

}
