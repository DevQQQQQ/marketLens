// src/services/safeTradeService.ts
import type { MarketItem } from "../types";
import { cryptoGet, type CryptoNetworkOptions } from "./network.ts";
import { DEFAULT_PROXY_URL } from "../utils/proxyUrl.ts";
import { logger, describeForLog } from "../utils/logger.ts";
import { mapWithConcurrency, DEFAULT_CONCURRENCY_LIMIT } from "../utils/concurrency.ts";
import { InvalidSymbolCache } from "../utils/invalidSymbolCache.ts";

export interface SafeTradeTickerFields {
  buy?: string;
  sell?: string;
  low?: string;
  high?: string;
  open?: string;
  last?: string;
  vol?: string;
  volume?: string;
  amount?: string;
  price_change_percent?: string;
}

export interface SafeTradeTickerResponse extends SafeTradeTickerFields {
  at?: number;
  id?: string;
  name?: string;
  ticker?: SafeTradeTickerFields;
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
    const quotes = ["usdt", "usdc", "btc", "eth"];
    for (const q of quotes) {
      if (market.endsWith(q) && market.length > q.length) {
        const base = market.slice(0, -q.length).toUpperCase();
        return `${base}/${q.toUpperCase()}`;
      }
    }
    return market.toUpperCase();
  }

  public parseTicker(rawSymbol: string, market: string, data: SafeTradeTickerResponse): MarketItem | null {
    if (!data || typeof data !== "object") return null;
    // SafeTrade /api/v2/trade/public/tickers/:market 直接返回扁平字段，同时兼容旧版 { at, ticker } 嵌套结构
    const t = data.ticker ?? data;
    const lastPrice = parseFloat(t.last ?? "");
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) return null;

    const rawHigh = parseFloat(t.high ?? "");
    const rawLow = parseFloat(t.low ?? "");
    const rawOpen = parseFloat(t.open ?? "");
    const rawVol = parseFloat(t.volume ?? t.vol ?? "");
    const rawAmount = parseFloat(t.amount ?? "");
    const high = Number.isFinite(rawHigh) ? rawHigh : undefined;
    const low = Number.isFinite(rawLow) ? rawLow : undefined;
    const open = Number.isFinite(rawOpen) ? rawOpen : undefined;
    const volume = Number.isFinite(rawVol) ? rawVol : undefined;
    const turnover = Number.isFinite(rawAmount) ? rawAmount : undefined;

    let changePercent = 0;
    if (t.price_change_percent) {
      const cleanPercent = t.price_change_percent.replace("%", "").trim();
      const parsedPct = parseFloat(cleanPercent);
      changePercent = Number.isFinite(parsedPct) ? parsedPct : 0;
    }

    // 涨跌额推算：若存在有效涨跌幅且昨收不为0
    let change = 0;
    if (lastPrice > 0 && changePercent !== 0) {
      const prevPrice = lastPrice / (1 + changePercent / 100);
      if (Number.isFinite(prevPrice) && prevPrice > 0) {
        change = lastPrice - prevPrice;
      }
    }

    const name = (typeof data.name === "string" && data.name.trim()) ? data.name.trim() : this.formatDisplayName(market);
    const updateTime = data.at ? data.at * 1000 : Date.now();

    const upper = market.toUpperCase();
    let currency: MarketItem["currency"] = "USDT";
    if (upper.endsWith("BTC")) currency = "BTC";
    else if (upper.endsWith("ETH")) currency = "ETH";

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

      this.suppression.clearSuppression([market]);
      return { item: this.parseTicker(symbol, market, resp.data), networkError: false };
    } catch (err: unknown) {
      const errObj = err as { response?: { status?: number }; message?: string } | null;
      const status = errObj?.response?.status;
      if (status === 404 || status === 400) {
        this.suppression.markInvalid(market);
        return { item: null, networkError: false };
      }
      // 非 400/404：属于网络/代理/超时级别故障，与「标的失效」是两回事，
      // 必须单独上报，否则批量返回空数组时调用方无法区分「全下架」和「断网」。
      this.suppression.incrementFailure(market);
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
