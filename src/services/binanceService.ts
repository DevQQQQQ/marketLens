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

/** 币安现货常见计价资产后缀（显示名拆分与计价币种识别共用同一列表） */
const QUOTE_ASSETS = ["USDT", "USDC", "FDUSD", "BUSD", "BTC", "ETH"] as const;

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

  public parseTickerItem(item: BinanceTicker24hr): MarketItem {
    const sym = item.symbol;
    // 按币对后缀识别计价资产：BTC/ETH 计价对（如 ETHBTC）如实标注计价资产，
    // 总账不做无汇率依据的强行折算（§5.5）；稳定币计价按 U 本位，未识别后缀沿用 U 本位口径。
    const quote = QUOTE_ASSETS.find((q) => sym.endsWith(q) && sym.length > q.length);
    const currency: NonNullable<MarketItem["currency"]> =
      quote === "BTC" || quote === "ETH" ? quote : "USDT";
    // 币安 24hr ticker 接口中以下字段为协议规范强制返回项（非可选指标），
    // 使用 parseFloat(...) || 0 仅作为数据非法/缺失时的保底数值兜底（与腾讯报文可选字段区分）。
    return {
      id:           sym,
      name:         this.formatDisplayName(sym),
      symbol:       sym,
      type:         "CRYPTO",
      price:        parseFloat(item.lastPrice)         || 0,
      changePercent: parseFloat(item.priceChangePercent) || 0,
      open:         parseFloat(item.openPrice)         || 0,
      prevClose:    parseFloat(item.prevClosePrice)    || 0,
      high:         parseFloat(item.highPrice)         || 0,
      low:          parseFloat(item.lowPrice)          || 0,
      change:       parseFloat(item.priceChange)       || 0,
      volume:       parseFloat(item.volume)            || 0,
      turnover:     parseFloat(item.quoteVolume)       || 0,
      // 加密标的按计价资产口径：稳定币计价对以交易对报价币种（U 本位）表达，BTC/ETH 计价对如实标注
      currency,
      dataSource:   "Binance",
    };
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

    const symbolsParam = encodeURIComponent(JSON.stringify(activeSymbols));
    const endpoints = [
      `https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${symbolsParam}`,
      `https://api.binance.com/api/v3/ticker/24hr?symbols=${symbolsParam}`,
    ];

    let is400Error = false;
    for (const url of endpoints) {
      try {
        const response = await cryptoGet<BinanceTicker24hr[] | BinanceTicker24hr>(
          url,
          options,
          { timeout: 5000 }
        );

        const rawList = Array.isArray(response.data) ? response.data : [response.data];
        // 只清零本批次标的的失败计数：多批次并发时不得互相重置其他批次的坏币累计
        this.suppression.clearSuppression(activeSymbols);

        return { quotes: rawList.map((item) => this.parseTickerItem(item)), hadNetworkError: false };
      } catch (err: unknown) {
        const httpErr = err as { response?: { status?: number }; status?: number } | null | undefined;
        // 只认结构化 HTTP 400：错误消息含 URL/端口/超时数字，字符串匹配 "400" 会把网络故障误判为退市
        if (httpErr?.response?.status === 400 || httpErr?.status === 400) {
          is400Error = true;
        }
      }
    }

    // 仅在批量接口明确返回 400（确认某个币对非法/已下架，导致整个批量接口报错）时，才降级为单币并发以挽救其余正常币
    // 若属于网络连接失败、超时或代理未通等网络级故障，直接返回，绝不放大并发重放 N 次单币请求
    if (!is400Error) {
      logger.error("[BinanceService] All endpoints failed (network or proxy error) for: " + describeListForLog(activeSymbols));
      return { quotes: [], hadNetworkError: true };
    }

    // 兜底策略：如果批量查询因某个退市/无效币种导致 400 失败，转为单币并发查询，保障正常币种正常展示并识别出失效币种
    // 单币并发同样受 8 路信号量约束（P3-18）：一个 400 批次最多 50 个币对，若不限流会瞬时 50 路并发。
    const successfulItems: MarketItem[] = [];
    // 400 降级路径同样可能整体是网络故障（批量接口的 400 只是个别坏币，但单查时代理已断），
    // 只有「没有任何一条成功且失败原因不含 400」时才记为网络故障，避免把退市误报成断网。
    let sawNetworkFailure = false;
    await mapWithConcurrency(activeSymbols, DEFAULT_CONCURRENCY_LIMIT, async (s) => {
      const singleUrl = `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(s)}`;
      try {
        const res = await cryptoGet<BinanceTicker24hr>(singleUrl, options, { timeout: 3500 });
        const item = res.data;
        const sym = item.symbol;
        this.suppression.clearSuppression([sym, s]);
        successfulItems.push(this.parseTickerItem(item));
      } catch (err: unknown) {
        const httpErr = err as { response?: { status?: number }; status?: number } | null | undefined;
        const is400 = httpErr?.response?.status === 400 || httpErr?.status === 400;
        if (!is400) {
          sawNetworkFailure = true;
        }

        // 若单币查询明确返回 400（即 Invalid symbol），或连续非 400 失败达到阈值（如连续 3 次超时），
        // 将其标为失效抑制，防止下轮继续拖垮批量接口引发单查重演风暴
        if (is400) {
          this.suppression.markInvalid(s);
        } else {
          this.suppression.incrementFailure(s);
        }
      }
    });

    if (successfulItems.length > 0) {
      return { quotes: successfulItems, hadNetworkError: false };
    }

    logger.error("[BinanceService] All endpoints and individual fallbacks failed for: " + describeListForLog(activeSymbols));
    return { quotes: [], hadNetworkError: sawNetworkFailure };
  }
}