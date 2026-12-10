// src/services/marketManager.ts
import type { MarketItem } from "../types/index.ts";
import { AShareService } from "./aShareService.ts";
import { HKStockService } from "./hkStockService.ts";
import { USStockService } from "./usStockService.ts";
import { BinanceService } from "./binanceService.ts";
import { SafeTradeService } from "./safeTradeService.ts";
import { DexScreenerService } from "./dexScreenerService.ts";
import { type CryptoNetworkOptions } from "./network.ts";
import { DEFAULT_PROXY_URL } from "../utils/proxyUrl.ts";
import { logger } from "../utils/logger.ts";

export interface PollTargets {
  funds?: string[];
  aShares?: string[];
  hkStocks?: string[];
  usStocks?: string[];
  cryptos?: string[];
  bscTokens?: string[];
}

/**
 * pollAll 的聚合结果：行情 + 本轮腾讯/加密通道的失败板块清单。
 *
 * 失败清单随返回值传递（而非写入实例字段），使「fetchAndCacheSymbols 定向拉取」与
 * 「全量定时刷新」并发时各自持有自己的失败清单，互不覆盖（P3-4）。
 */
export interface PollAllResult {
  quotes: MarketItem[];
  failedTencentSections: string[];
  failedCryptoSections: string[];
}

export class MarketManager {
  private aShareService: AShareService;
  private hkStockService: HKStockService;
  private usStockService: USStockService;
  private binanceService: BinanceService;
  private safeTradeService: SafeTradeService;
  private dexScreenerService: DexScreenerService;

  constructor() {
    this.aShareService = new AShareService();
    this.hkStockService = new HKStockService();
    this.usStockService = new USStockService();
    this.binanceService = new BinanceService();
    this.safeTradeService = new SafeTradeService();
    this.dexScreenerService = new DexScreenerService();
  }

  public clearInvalidCache(): void {
    this.binanceService.clearInvalidCache();
    this.safeTradeService.clearInvalidCache();
    this.dexScreenerService.clearInvalidCache();
  }

  /** 清除指定标的/合约的临时失效抑制（P2-4：TTL 内重新添加的标的立即重试，而非等待 10 分钟） */
  public clearInvalidForSymbols(cryptos: readonly string[], bscTokens: readonly string[]): void {
    const binanceSymbols = cryptos.filter((s) => !/^safetrade:/i.test(s));
    const safeTradeSymbols = cryptos.filter((s) => /^safetrade:/i.test(s));
    this.binanceService.clearSuppression(binanceSymbols);
    this.safeTradeService.clearSuppression(safeTradeSymbols);
    this.dexScreenerService.clearSuppression(bscTokens);
  }

  /** 按当前自选全集修剪加密/链上标的的失效抑制与失败计数（板块临时停用不应清空抑制状态） */
  public pruneInvalidCaches(cryptos: readonly string[], bscTokens: readonly string[]): void {
    const binanceSymbols = cryptos.filter((s) => !/^safetrade:/i.test(s));
    const safeTradeSymbols = cryptos.filter((s) => /^safetrade:/i.test(s));
    this.binanceService.pruneInactiveSymbols(binanceSymbols);
    this.safeTradeService.pruneInactiveSymbols(safeTradeSymbols);
    this.dexScreenerService.pruneInactiveAddresses(bscTokens);
  }

  /**
   * 统一调度方法：并行抓取 基金、A股、港股、美股、主流加密货币、Alpha 链上代币六类资产并聚合输出
   */
  async pollAll(
    targets: PollTargets,
    aShareOptions: CryptoNetworkOptions = { mode: "direct" },
    hkStockOptions: CryptoNetworkOptions = { mode: "direct" },
    usStockOptions: CryptoNetworkOptions = { mode: "direct" },
    binanceOptions: CryptoNetworkOptions = { mode: "proxy", proxyUrl: DEFAULT_PROXY_URL },
    alphaOptions: CryptoNetworkOptions = { mode: "proxy", proxyUrl: DEFAULT_PROXY_URL },
    fundOptions: CryptoNetworkOptions = { mode: "direct" }
  ): Promise<PollAllResult> {
    const { funds = [], aShares = [], hkStocks = [], usStocks = [], cryptos = [], bscTokens = [] } = targets;

    const binanceSymbols = cryptos.filter((s) => !/^safetrade:/i.test(s));
    const safeTradeSymbols = cryptos.filter((s) => /^safetrade:/i.test(s));

    const [fundRes, aShareRes, hkRes, usRes, cryptoRes, safeTradeRes, bscRes] = await Promise.allSettled([
      funds.length ? this.aShareService.fetchQuotesWithResult(funds, fundOptions) : Promise.resolve({ quotes: [], hadError: false }),
      aShares.length ? this.aShareService.fetchQuotesWithResult(aShares, aShareOptions) : Promise.resolve({ quotes: [], hadError: false }),
      hkStocks.length ? this.hkStockService.fetchQuotesWithResult(hkStocks, hkStockOptions) : Promise.resolve({ quotes: [], hadError: false }),
      usStocks.length ? this.usStockService.fetchQuotesWithResult(usStocks, usStockOptions) : Promise.resolve({ quotes: [], hadError: false }),
      binanceSymbols.length ? this.binanceService.fetchQuotes(binanceSymbols, binanceOptions) : Promise.resolve({ quotes: [], hadNetworkError: false }),
      safeTradeSymbols.length ? this.safeTradeService.fetchQuotes(safeTradeSymbols, binanceOptions) : Promise.resolve({ quotes: [], hadNetworkError: false }),
      bscTokens.length ? this.dexScreenerService.fetchQuotes(bscTokens, alphaOptions) : Promise.resolve({ quotes: [], hadNetworkError: false }),
    ]);

    const aggregated: MarketItem[] = [];
    const failedTencentSections: string[] = [];

    if (fundRes.status === "fulfilled") {
      aggregated.push(...fundRes.value.quotes);
      if (fundRes.value.hadError) failedTencentSections.push("基金");
    } else {
      failedTencentSections.push("基金");
      logger.error("[MarketManager] Fund fetch failed:", fundRes.reason);
    }

    if (aShareRes.status === "fulfilled") {
      aggregated.push(...aShareRes.value.quotes);
      if (aShareRes.value.hadError) failedTencentSections.push("A股");
    } else {
      failedTencentSections.push("A股");
      logger.error("[MarketManager] AShare fetch failed:", aShareRes.reason);
    }

    if (hkRes.status === "fulfilled") {
      aggregated.push(...hkRes.value.quotes);
      if (hkRes.value.hadError) failedTencentSections.push("港股");
    } else {
      failedTencentSections.push("港股");
      logger.error("[MarketManager] HKStock fetch failed:", hkRes.reason);
    }

    if (usRes.status === "fulfilled") {
      aggregated.push(...usRes.value.quotes);
      if (usRes.value.hadError) failedTencentSections.push("美股");
    } else {
      failedTencentSections.push("美股");
      logger.error("[MarketManager] USStock fetch failed:", usRes.reason);
    }

    const failedCryptoSections: string[] = [];

    if (cryptoRes.status === "fulfilled") {
      aggregated.push(...cryptoRes.value.quotes);
      // 空数组既可能是「自选全被抑制」也可能是「代理断开」：只有服务内部确认发生过
      // 网络/代理级失败时才计入，避免把币对下架误报成通道故障。
      if (binanceSymbols.length > 0 && cryptoRes.value.hadNetworkError) {
        failedCryptoSections.push("Binance");
      }
    } else {
      failedCryptoSections.push("Binance");
      logger.error("[MarketManager] Binance fetch failed:", cryptoRes.reason);
    }

    if (safeTradeRes.status === "fulfilled") {
      aggregated.push(...safeTradeRes.value.quotes);
      if (safeTradeSymbols.length > 0 && safeTradeRes.value.hadNetworkError) {
        failedCryptoSections.push("SafeTrade");
      }
    } else {
      failedCryptoSections.push("SafeTrade");
      logger.error("[MarketManager] SafeTrade fetch failed:", safeTradeRes.reason);
    }

    if (bscRes.status === "fulfilled") {
      aggregated.push(...bscRes.value.quotes);
      if (bscTokens.length > 0 && bscRes.value.hadNetworkError) {
        failedCryptoSections.push("Alpha");
      }
    } else {
      failedCryptoSections.push("Alpha");
      logger.error("[MarketManager] Alpha token fetch failed:", bscRes.reason);
    }

    return { quotes: aggregated, failedTencentSections, failedCryptoSections };
  }
}