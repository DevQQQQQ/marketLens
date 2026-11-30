// src/services/marketManager.ts
import type { MarketItem } from "../types/index.ts";
import { AShareService } from "./aShareService.ts";
import { HKStockService } from "./hkStockService.ts";
import { USStockService } from "./usStockService.ts";
import { BinanceService } from "./binanceService.ts";
import { SafeTradeService } from "./safeTradeService.ts";
import { DexScreenerService } from "./dexScreenerService.ts";
import { DEFAULT_PROXY_URL, type CryptoNetworkOptions } from "./network.ts";
import { logger } from "../utils/logger.ts";

export interface PollTargets {
  funds?: string[];
  aShares?: string[];
  hkStocks?: string[];
  usStocks?: string[];
  cryptos?: string[];
  bscTokens?: string[];
}

export class MarketManager {
  private aShareService: AShareService;
  private hkStockService: HKStockService;
  private usStockService: USStockService;
  private binanceService: BinanceService;
  private safeTradeService: SafeTradeService;
  private dexScreenerService: DexScreenerService;
  private lastTencentFailedSections: string[] = [];

  constructor() {
    this.aShareService = new AShareService();
    this.hkStockService = new HKStockService();
    this.usStockService = new USStockService();
    this.binanceService = new BinanceService();
    this.safeTradeService = new SafeTradeService();
    this.dexScreenerService = new DexScreenerService();
  }

  public getLastTencentFailedSections(): string[] {
    return [...this.lastTencentFailedSections];
  }

  public clearInvalidCache(): void {
    this.binanceService.clearInvalidCache();
    this.safeTradeService.clearInvalidCache();
    this.dexScreenerService.clearInvalidCache();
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
  ): Promise<MarketItem[]> {
    const { funds = [], aShares = [], hkStocks = [], usStocks = [], cryptos = [], bscTokens = [] } = targets;

    const binanceSymbols = cryptos.filter((s) => !/^safetrade:/i.test(s));
    const safeTradeSymbols = cryptos.filter((s) => /^safetrade:/i.test(s));

    const [fundRes, aShareRes, hkRes, usRes, cryptoRes, safeTradeRes, bscRes] = await Promise.allSettled([
      funds.length ? this.aShareService.fetchQuotesWithResult(funds, fundOptions) : Promise.resolve({ quotes: [], hadError: false }),
      aShares.length ? this.aShareService.fetchQuotesWithResult(aShares, aShareOptions) : Promise.resolve({ quotes: [], hadError: false }),
      hkStocks.length ? this.hkStockService.fetchQuotesWithResult(hkStocks, hkStockOptions) : Promise.resolve({ quotes: [], hadError: false }),
      usStocks.length ? this.usStockService.fetchQuotesWithResult(usStocks, usStockOptions) : Promise.resolve({ quotes: [], hadError: false }),
      binanceSymbols.length ? this.binanceService.fetchQuotes(binanceSymbols, binanceOptions) : Promise.resolve([]),
      safeTradeSymbols.length ? this.safeTradeService.fetchQuotes(safeTradeSymbols, binanceOptions) : Promise.resolve([]),
      bscTokens.length ? this.dexScreenerService.fetchQuotes(bscTokens, alphaOptions) : Promise.resolve([]),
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

    this.lastTencentFailedSections = failedTencentSections;

    if (cryptoRes.status === "fulfilled") {
      aggregated.push(...cryptoRes.value);
    } else {
      logger.error("[MarketManager] Binance fetch failed:", cryptoRes.reason);
    }

    if (safeTradeRes.status === "fulfilled") {
      aggregated.push(...safeTradeRes.value);
    } else {
      logger.error("[MarketManager] SafeTrade fetch failed:", safeTradeRes.reason);
    }

    if (bscRes.status === "fulfilled") {
      aggregated.push(...bscRes.value);
    } else {
      logger.error("[MarketManager] Alpha token fetch failed:", bscRes.reason);
    }

    return aggregated;
  }
}