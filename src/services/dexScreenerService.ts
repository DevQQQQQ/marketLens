// src/services/dexScreenerService.ts
import type { MarketItem } from "../types";
import { cryptoGet, type CryptoNetworkOptions } from "./network.ts";
import { DEFAULT_PROXY_URL } from "../utils/proxyUrl.ts";
import { logger, describeForLog } from "../utils/logger.ts";
import { mapWithConcurrency, DEFAULT_CONCURRENCY_LIMIT } from "../utils/concurrency.ts";
import { InvalidSymbolCache } from "../utils/invalidSymbolCache.ts";

interface DexPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  priceUsd: string;
  liquidity?: { usd?: number };
  volume?: { h24?: number; h6?: number; h1?: number; m5?: number };
  priceChange?: { h24?: number; h6?: number; h1?: number; m5?: number };
}

interface DexScreenerResponse {
  schemaVersion: string;
  pairs: DexPair[] | null;
}

function isValidContractAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
}

function formatChainName(chainId: string | undefined): string {
  if (!chainId) return "DEX";
  const lower = chainId.toLowerCase();
  switch (lower) {
    case "bsc": return "BSC";
    case "solana": return "Solana";
    case "base": return "Base";
    case "ethereum": return "Ethereum";
    case "arbitrum": return "Arbitrum";
    case "polygon": return "Polygon";
    case "avalanche": return "Avalanche";
    case "sui": return "Sui";
    case "ton": return "TON";
    default: return chainId.toUpperCase();
  }
}

function formatDexName(dexId: string | undefined): string {
  if (!dexId) return "DEX";
  const lower = dexId.toLowerCase();
  switch (lower) {
    case "pancakeswap": return "PancakeSwap";
    case "raydium": return "Raydium";
    case "uniswap": return "Uniswap";
    case "pumpfun": return "Pump.fun";
    case "meteora": return "Meteora";
    case "aerodrome": return "Aerodrome";
    default: return dexId.charAt(0).toUpperCase() + dexId.slice(1);
  }
}

function pickBestPair(pairs: DexPair[]): DexPair | null {
  if (!pairs?.length) { return null; }
  // pairs[0] 经上方守卫确保非空，使用 pairs[0]! 防御下标越界并满足类型安全
  return pairs.reduce((best, cur) =>
    (cur.liquidity?.usd ?? 0) > (best.liquidity?.usd ?? 0) ? cur : best
  , pairs[0]!);
}

/** fetchQuotes 的结果：行情 + 本次调用是否发生网络/代理级失败（区别于「合约无池子/已下架」） */
export interface DexScreenerFetchResult {
  quotes: MarketItem[];
  hadNetworkError: boolean;
}

export class DexScreenerService {
  /** 无效合约地址临时抑制缓存（无流动性池/已下架/不存在） */
  private readonly suppression = new InvalidSymbolCache({
    maxConsecutiveFailures: 2, // 连续 2 轮确认无池子即加入抑制
    normalize: (raw) => raw.trim().toLowerCase(),
    serviceTag: "[DexScreenerService]",
  });

  public clearInvalidCache(): void {
    this.suppression.clear();
  }

  /** 清除指定合约地址的临时失效抑制与失败计数（用于 TTL 内重新添加的标的立即重试，P2-4） */
  public clearSuppression(addresses: readonly string[]): void {
    this.suppression.clearSuppression(addresses);
  }

  /** 修剪已不在当前自选中的合约的抑制与失败计数，防止 Map 随历史标的无界增长 */
  public pruneInactiveAddresses(activeAddresses: readonly string[]): void {
    this.suppression.pruneInactive(activeAddresses);
  }

  public isAddressSuppressed(addr: string): boolean {
    return this.suppression.isSuppressed(addr);
  }

  public markAddressInvalidForTest(addr: string): void {
    this.suppression.markInvalid(addr);
  }

  /**
   * 全链 Alpha 抓取（支持代理模式与直连模式配置）
   */
  async fetchQuotes(
    contractAddresses: string[],
    options: CryptoNetworkOptions = { mode: "proxy", proxyUrl: DEFAULT_PROXY_URL }
  ): Promise<DexScreenerFetchResult> {
    if (!contractAddresses?.length) { return { quotes: [], hadNetworkError: false }; }

    const validAddresses = [...new Set(
      contractAddresses
        .map((a) => a.trim())
        .filter((a) => {
          if (!isValidContractAddress(a)) {
            logger.warn(
              `[DexScreenerService] 跳过无效地址 ${describeForLog(a)}` +
              " — Alpha 代币请使用 EVM (0x...) 或 Solana Mint 合约地址。"
            );
            return false;
          }
          return true;
        })
    )];

    if (!validAddresses.length) { return { quotes: [], hadNetworkError: false }; }

    // 过滤掉当前正处于 10 分钟临时抑制期内的失效合约地址，彻底消除降级风暴与重复单查
    const activeAddresses = validAddresses.filter((a) => !this.suppression.isSuppressed(a));
    if (!activeAddresses.length) { return { quotes: [], hadNetworkError: false }; }

    // DexScreener API 单次响应硬限制最多返回 30 个流动性池（pairs）。
    // 若代币较为热门，单个代币常包含 4~5 个交易池，若每批包含较多代币，总池数超过 30 就会导致排在后面的代币被服务端截断挤掉（如 quq）。
    // 因此将分批切片大小限制为安全的 5 个地址/批，既保证极低的 HTTP 开销，又彻底杜绝代币被截断丢失。
    const CHUNK_SIZE = 5;
    const chunks: string[][] = [];
    for (let i = 0; i < activeAddresses.length; i += CHUNK_SIZE) {
      chunks.push(activeAddresses.slice(i, i + CHUNK_SIZE));
    }

    // 分片并发上限（P3-18）：5 地址/批意味着数百 DEX 标的会切成数百批，若不限流会瞬时数百路并发 HTTP。
    const chunkResults = await mapWithConcurrency(chunks, DEFAULT_CONCURRENCY_LIMIT, (chunk) =>
      this.fetchBatch(chunk, options)
    );

    const items: MarketItem[] = [];
    const acquiredAddresses = new Set<string>();
    // 记录因网络/代理错误彻底失败的批次地址——这些是真正的网络故障，不做补查
    const networkFailedAddresses = new Set<string>();
    let hadNetworkError = false;

    for (let i = 0; i < chunkResults.length; i++) {
      // chunkResults 与 chunks 由同一批分片并行生成，长度严格一致，下标 i 必在界内
      const r = chunkResults[i]!;
      if (r.networkError) {
        hadNetworkError = true;
        // 批次因网络错误失败，将这批地址标记，补查无意义（只会再次超时）
        for (const addr of chunks[i]!) {
          networkFailedAddresses.add(addr.toLowerCase());
        }
      } else {
        for (const item of r.items) {
          items.push(item);
          if (item.id) {
            const lowId = item.id.toLowerCase();
            acquiredAddresses.add(lowId);
            this.suppression.clearSuppression([lowId]);
          }
        }
      }
    }

    // 自动漏网探测（Self-Healing）：仅对 HTTP 成功但因池子过多被截断的地址补查
    // 网络/代理故障的地址直接跳过，防止代理断开时 N 次单查重演
    const missingAddresses = activeAddresses.filter((a) => {
      const lower = a.toLowerCase();
      return !acquiredAddresses.has(lower) && !networkFailedAddresses.has(lower);
    });
    if (missingAddresses.length > 0) {
      // 补查同样受 8 路信号量约束（P3-18），避免大量漏网地址瞬时并发。
      const fallbackResults = await mapWithConcurrency(missingAddresses, DEFAULT_CONCURRENCY_LIMIT, (addr) =>
        this.fetchBatch([addr], options)
      );
      for (let i = 0; i < fallbackResults.length; i++) {
        // fallbackResults 与 missingAddresses 由 mapWithConcurrency 保序生成，长度严格一致
        const fr = fallbackResults[i]!;
        const targetAddr = missingAddresses[i]!;
        const lower = targetAddr.toLowerCase();
        if (fr.networkError) {
          hadNetworkError = true;
          continue;
        }
        if (fr.items.length > 0) {
          items.push(...fr.items);
          this.suppression.clearSuppression([lower]);
        } else {
          // 明确返回 HTTP 成功但依然无交易对（已归零/撤池/无效地址）
          this.suppression.incrementFailure(targetAddr);
        }
      }
    }

    return { quotes: items, hadNetworkError };
  }

  private async fetchBatch(
    addresses: string[],
    options: CryptoNetworkOptions
  ): Promise<{ items: MarketItem[]; networkError: boolean }> {
    if (addresses.length === 0) return { items: [], networkError: false };
    const joined = addresses.join(",");
    const url = `https://api.dexscreener.com/latest/dex/tokens/${joined}`;
    try {
      const response = await cryptoGet<DexScreenerResponse>(url, options, { timeout: 6000 });
      const pairs = response.data?.pairs || [];
      if (!pairs.length) return { items: [], networkError: false };

      // 按 baseToken address 将 pairs 分组
      const pairsByToken = new Map<string, DexPair[]>();
      for (const p of pairs) {
        const addr = p.baseToken?.address;
        if (!addr) continue;
        const lowAddr = addr.toLowerCase();
        if (!pairsByToken.has(lowAddr)) {
          pairsByToken.set(lowAddr, []);
        }
        pairsByToken.get(lowAddr)!.push(p);
      }

      const items: MarketItem[] = [];
      for (const targetAddr of addresses) {
        const tokenPairs = pairsByToken.get(targetAddr.toLowerCase()) || [];
        if (!tokenPairs.length) continue;

        const best = pickBestPair(tokenPairs);
        if (!best) continue;

        const priceUsd = parseFloat(best.priceUsd) || 0;
        // DexScreener 的 priceChange 各档位在脏数据/新上线池子里可能是字符串或 null，
        // 直接 `?? 0` 只挡住 null/undefined，挡不住 "abc" / NaN / Infinity：
        // 一旦漏进来，`priceUsd / (1 + NaN / 100)` 会把 estimatedOpen 变成 NaN，
        // changePercent 也会是 NaN，最终在 UI 的 toFixed 上抛 TypeError 打断整条渲染。
        // 与下方 priceChangeMulti 使用同一验型口径（§5.5 上游数据必须验型）。
        const rawH24 = best.priceChange?.h24;
        const changeH24 = typeof rawH24 === "number" && Number.isFinite(rawH24) ? rawH24 : 0;

        let estimatedOpen: number | undefined = undefined;
        // 开盘价反推要求分母 1 + h24/100 > 0，即 h24 > -100：只排除精确 -100 会让
        // h24=-99.9 反推出「现价×1000」、h24=-120 反推出负开盘价（P3-6）。
        if (priceUsd > 0 && changeH24 > -100) {
          estimatedOpen = priceUsd / (1 + changeH24 / 100);
        }

        const priceChangeMulti = best.priceChange ? {
          m5: typeof best.priceChange.m5 === "number" && Number.isFinite(best.priceChange.m5) ? best.priceChange.m5 : undefined,
          h1: typeof best.priceChange.h1 === "number" && Number.isFinite(best.priceChange.h1) ? best.priceChange.h1 : undefined,
          h6: typeof best.priceChange.h6 === "number" && Number.isFinite(best.priceChange.h6) ? best.priceChange.h6 : undefined,
          h24: typeof best.priceChange.h24 === "number" && Number.isFinite(best.priceChange.h24) ? best.priceChange.h24 : undefined,
        } : undefined;

        items.push({
          id:            targetAddr,
          name:          best.baseToken?.name   || best.baseToken?.symbol || "Unknown",
          symbol:        best.baseToken?.symbol || "TOKEN",
          type:          "ALPHA_TOKEN",
          price:         priceUsd,
          changePercent: changeH24,
          open:          estimatedOpen,
          prevClose:     estimatedOpen,
          turnover:      best.volume?.h24 ?? 0,
          liquidity:     best.liquidity?.usd ?? 0,
          chain:         formatChainName(best.chainId),
          dex:           formatDexName(best.dexId),
          priceChangeMulti,
          // 链上标的与币安同为 U 本位口径（价源自 priceUsd，稳定币计价）
          currency:      "USDT",
          updateTime:    Date.now(),
          dataSource:    "DexScreener",
        });
      }
      return { items, networkError: false };
    } catch (err: unknown) {
      // 有 err.response 说明是 HTTP 业务错误（如 404 合约不存在），不算网络故障
      const httpErr = err as { response?: unknown; message?: string } | null | undefined;
      const isNetworkError = !httpErr?.response;
      logger.error("[DexScreenerService] 批量拉取代币行情失败", err);
      return { items: [], networkError: isNetworkError };
    }
  }
}