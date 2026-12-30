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

/**
 * pollAll 每路（板块）的总 deadline（毫秒）。
 *
 * 取值依据：腾讯单路最坏合法路径 = 主源首试 5s + 退避（Retry-After 封顶 5s）
 * + 主源重试 5s + 新浪备用源首试 5s + 退避/重试，加密路单请求 3.5~6s 且
 * 分片并发排队。15s 会误杀「主源超时→重试→切备用源」的正常恢复路径，
 * 故取 30s 作为不误杀的上限；超过即判定该路挂死，计入失败板块，
 * 其余板块结果照常聚合，迟到结果不回填已返回的聚合。
 */
export const POLL_ALL_DEADLINE_MS = 30_000;
/** `POLL_ALL_DEADLINE_MS` 的别名，供按模块名引用的调用方/测试使用。 */
export const MARKET_MANAGER_POLL_DEADLINE_MS = POLL_ALL_DEADLINE_MS;

/** pollAll 单路超时错误：与普通抓取失败区分，日志与失败归因不得混为一谈。 */
export class PollSectionTimeoutError extends Error {
  public readonly section: string;
  public readonly deadlineMs: number;

  constructor(section: string, deadlineMs: number) {
    super(`[MarketManager] ${section} fetch timed out after ${deadlineMs}ms`);
    this.name = "PollSectionTimeoutError";
    this.section = section;
    this.deadlineMs = deadlineMs;
  }
}

export class MarketManager {
  private aShareService: AShareService;
  private hkStockService: HKStockService;
  private usStockService: USStockService;
  private binanceService: BinanceService;
  private safeTradeService: SafeTradeService;
  private dexScreenerService: DexScreenerService;
  private readonly pollDeadlineMs: number;

  /** `pollDeadlineMs` 仅供测试注入短 deadline；生产默认 `POLL_ALL_DEADLINE_MS`。 */
  constructor(pollDeadlineMs: number = POLL_ALL_DEADLINE_MS) {
    this.pollDeadlineMs =
      Number.isFinite(pollDeadlineMs) && pollDeadlineMs > 0 ? pollDeadlineMs : POLL_ALL_DEADLINE_MS;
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
   * 单路 deadline 竞速：超时以 `PollSectionTimeoutError` reject，
   * 由 allSettled 归入失败板块。原 promise 的迟到结果被竞速丢弃，
   * 不影响已返回聚合；其迟到 reject 也已被竞速订阅，不产生 unhandled rejection。
   */
  private withDeadline<T>(section: string, promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new PollSectionTimeoutError(section, this.pollDeadlineMs)), this.pollDeadlineMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    });
  }

  private logSectionFailure(section: string, reason: unknown): void {
    if (reason instanceof PollSectionTimeoutError) {
      logger.error(
        `[MarketManager] ${section} fetch timed out after ${reason.deadlineMs}ms，本轮按失败板块处理`
      );
    } else {
      logger.error(`[MarketManager] ${section} fetch failed:`, reason);
    }
  }

  /**
   * 统一调度方法：并行抓取 基金、A股、港股、美股、主流加密货币、Alpha 链上代币六类资产并聚合输出。
   * 每路受 `POLL_ALL_DEADLINE_MS` 总 deadline 约束，单路挂死不拖住整轮聚合。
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

    // 板块串行错峰：启动/手动刷新时全板块并发齐发会在扩展宿主里互相拖到
    // 全部超时（2026-12-30 实测），逐板块 await，每路仍受 withDeadline 约束。
    const settle = async <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> => {
      try { return { status: "fulfilled", value: await p }; }
      catch (reason) { return { status: "rejected", reason }; }
    };
    const fundRes = await settle(funds.length ? this.withDeadline("Fund", this.aShareService.fetchQuotesWithResult(funds, fundOptions)) : Promise.resolve({ quotes: [], hadError: false }));
    const aShareRes = await settle(aShares.length ? this.withDeadline("AShare", this.aShareService.fetchQuotesWithResult(aShares, aShareOptions)) : Promise.resolve({ quotes: [], hadError: false }));
    const hkRes = await settle(hkStocks.length ? this.withDeadline("HKStock", this.hkStockService.fetchQuotesWithResult(hkStocks, hkStockOptions)) : Promise.resolve({ quotes: [], hadError: false }));
    const usRes = await settle(usStocks.length ? this.withDeadline("USStock", this.usStockService.fetchQuotesWithResult(usStocks, usStockOptions)) : Promise.resolve({ quotes: [], hadError: false }));
    const cryptoRes = await settle(binanceSymbols.length ? this.withDeadline("Binance", this.binanceService.fetchQuotes(binanceSymbols, binanceOptions)) : Promise.resolve({ quotes: [], hadNetworkError: false }));
    const safeTradeRes = await settle(safeTradeSymbols.length ? this.withDeadline("SafeTrade", this.safeTradeService.fetchQuotes(safeTradeSymbols, binanceOptions)) : Promise.resolve({ quotes: [], hadNetworkError: false }));
    const bscRes = await settle(bscTokens.length ? this.withDeadline("Alpha", this.dexScreenerService.fetchQuotes(bscTokens, alphaOptions)) : Promise.resolve({ quotes: [], hadNetworkError: false }));

    const aggregated: MarketItem[] = [];
    const failedTencentSections: string[] = [];

    if (fundRes.status === "fulfilled") {
      aggregated.push(...fundRes.value.quotes);
      if (fundRes.value.hadError) failedTencentSections.push("基金");
    } else {
      failedTencentSections.push("基金");
      this.logSectionFailure("Fund", fundRes.reason);
    }

    if (aShareRes.status === "fulfilled") {
      aggregated.push(...aShareRes.value.quotes);
      if (aShareRes.value.hadError) failedTencentSections.push("A股");
    } else {
      failedTencentSections.push("A股");
      this.logSectionFailure("AShare", aShareRes.reason);
    }

    if (hkRes.status === "fulfilled") {
      aggregated.push(...hkRes.value.quotes);
      if (hkRes.value.hadError) failedTencentSections.push("港股");
    } else {
      failedTencentSections.push("港股");
      this.logSectionFailure("HKStock", hkRes.reason);
    }

    if (usRes.status === "fulfilled") {
      aggregated.push(...usRes.value.quotes);
      if (usRes.value.hadError) failedTencentSections.push("美股");
    } else {
      failedTencentSections.push("美股");
      this.logSectionFailure("USStock", usRes.reason);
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
      this.logSectionFailure("Binance", cryptoRes.reason);
    }

    if (safeTradeRes.status === "fulfilled") {
      aggregated.push(...safeTradeRes.value.quotes);
      if (safeTradeSymbols.length > 0 && safeTradeRes.value.hadNetworkError) {
        failedCryptoSections.push("SafeTrade");
      }
    } else {
      failedCryptoSections.push("SafeTrade");
      this.logSectionFailure("SafeTrade", safeTradeRes.reason);
    }

    if (bscRes.status === "fulfilled") {
      aggregated.push(...bscRes.value.quotes);
      if (bscTokens.length > 0 && bscRes.value.hadNetworkError) {
        failedCryptoSections.push("Alpha");
      }
    } else {
      failedCryptoSections.push("Alpha");
      this.logSectionFailure("Alpha", bscRes.reason);
    }

    return { quotes: aggregated, failedTencentSections, failedCryptoSections };
  }
}
