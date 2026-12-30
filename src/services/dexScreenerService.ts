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
  priceUsd: string | number;
  liquidity?: { usd?: number };
  volume?: { h24?: number; h6?: number; h1?: number; m5?: number };
  priceChange?: { h24?: number; h6?: number; h1?: number; m5?: number };
  // 池子创建时间（毫秒）。注意：这不是行情更新时间，不得冒充 updateTime。
  pairCreatedAt?: number;

}

interface DexScreenerResponse {
  schemaVersion: string;
  pairs: DexPair[] | null;
}

function isValidContractAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
}

// 地址身份键：仅 EVM（0x）地址大小写不敏感可 lowercase；
// Solana 地址 Base58 大小写敏感，lowercase 会把不同地址撞成同一标的，必须保持原样。
function addressKey(addr: string): string {
  const t = addr.trim();
  return /^0x/i.test(t) ? t.toLowerCase() : t;
}

// 严格全串数值解析：拒绝 "12abc"、NaN、Infinity，非法返回 undefined
function strictNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

// 量类字段：负数或非有限视为缺失，真实的 0 保留
function nonNegNum(v: unknown): number | undefined {
  const n = strictNum(v);
  return n !== undefined && n >= 0 ? n : undefined;
}

function httpStatus(err: unknown): number | undefined {
  const e = err as { response?: { status?: unknown }; status?: unknown } | null | undefined;
  const st = e?.response?.status ?? e?.status;
  return typeof st === "number" && Number.isFinite(st) ? st : undefined;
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

// 选池评分：先过滤 priceUsd 非法（非有限或 <=0）的池子，绝不生成 0 价 item；
// 再综合流动性与 24h 成交量评分，流动性缺失/过低、volume 为 0 或缺失的陈旧池降权，
// 避免「流动性虚高但早已无交易」的僵尸池压过真实活跃池。
function pairScore(p: DexPair): number {
  const liq = nonNegNum(p.liquidity?.usd);
  const vol = nonNegNum(p.volume?.h24);
  let score = Math.log10(1 + (liq ?? 0)) * 2 + Math.log10(1 + (vol ?? 0));
  if (liq === undefined || liq <= 0) score -= 2;
  else if (liq < 100) score -= 1;
  if (vol === undefined || vol <= 0) score -= 2;
  return score;
}

function pickBestPair(pairs: DexPair[]): DexPair | null {
  const eligible = (pairs ?? []).filter((p) => {
    const price = strictNum(p?.priceUsd);
    return price !== undefined && price > 0;
  });
  if (!eligible.length) { return null; }
  return eligible.reduce((best, cur) => (pairScore(cur) > pairScore(best) ? cur : best), eligible[0]!);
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
    normalize: (raw) => addressKey(raw),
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

    const seenAddrKeys = new Set<string>();
    const validAddresses = contractAddresses
      .map((a) => a.trim())
      .filter((a) => {
        if (!isValidContractAddress(a)) {
          logger.warn(
            `[DexScreenerService] 跳过无效地址 ${describeForLog(a)}` +
            " — Alpha 代币请使用 EVM (0x...) 或 Solana Mint 合约地址。"
          );
          return false;
        }
        // 去重键：EVM lowercase、Solana 保持大小写（见 addressKey）
        const key = addressKey(a);
        if (seenAddrKeys.has(key)) return false;
        seenAddrKeys.add(key);
        return true;
      });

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
        // 批次因网络错误/429/5xx 失败，将这批地址标记，补查无意义且不计失效
        for (const addr of chunks[i]!) {
          networkFailedAddresses.add(addressKey(addr));
        }
      } else if (r.invalidError) {
        // 批次明确 400/404：直接计失败并排除补查，避免逐个单查放大
        for (const addr of chunks[i]!) {
          networkFailedAddresses.add(addressKey(addr));
          this.suppression.incrementFailure(addr);
        }
      } else {
        for (const item of r.items) {
          items.push(item);
          if (item.id) {
            acquiredAddresses.add(addressKey(item.id));
            this.suppression.clearSuppression([item.id]);
          }
        }
      }
    }

    // 自动漏网探测（Self-Healing）：仅对 HTTP 成功但因池子过多被截断的地址补查
    // 网络/代理故障的地址直接跳过，防止代理断开时 N 次单查重演
    const missingAddresses = activeAddresses.filter((a) => {
      const key = addressKey(a);
      return !acquiredAddresses.has(key) && !networkFailedAddresses.has(key);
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
        if (fr.networkError) {
          // 429/5xx/网络错误：不计失效
          hadNetworkError = true;
          continue;
        }
        if (fr.items.length > 0) {
          items.push(...fr.items);
          this.suppression.clearSuppression([targetAddr]);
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
  ): Promise<{ items: MarketItem[]; networkError: boolean; invalidError?: boolean }> {
    if (addresses.length === 0) return { items: [], networkError: false };
    const joined = addresses.join(",");
    const url = `https://api.dexscreener.com/latest/dex/tokens/${joined}`;
    try {
      const response = await cryptoGet<DexScreenerResponse>(url, options, { timeout: 6000 });
      const rawPairs: unknown = response.data?.pairs;
      if (rawPairs === null || rawPairs === undefined) {
        // 明确无池：由上层补查确认后计失败
        return { items: [], networkError: false };
      }
      if (!Array.isArray(rawPairs)) {
        // 200 但形状非法：不计失效，按网络级异常上报，避免误杀标的
        logger.error("[DexScreenerService] 响应 pairs 形状非法，本批按网络异常处理");
        return { items: [], networkError: true };
      }
      const pairs = rawPairs as DexPair[];
      if (!pairs.length) return { items: [], networkError: false };

      // 按地址身份键分组（EVM lowercase、Solana 保大小写）；元素形状非法直接跳过
      const pairsByToken = new Map<string, DexPair[]>();
      for (const p of pairs) {
        const addr = p?.baseToken?.address;
        if (typeof addr !== "string" || !addr) continue;
        const key = addressKey(addr);
        if (!pairsByToken.has(key)) {
          pairsByToken.set(key, []);
        }
        pairsByToken.get(key)!.push(p);
      }

      const items: MarketItem[] = [];
      for (const targetAddr of addresses) {
        const tokenPairs = pairsByToken.get(addressKey(targetAddr)) || [];
        if (!tokenPairs.length) continue;

        // 按链分组：同一 EVM 地址可能在多链部署，禁止跨链混挑单池。
        // 用户只给地址未给链时，选「该链全部合法池总流动性最高」的链，
        // 再在该链内用 pickBestPair 选池；item.chain 如实标注所选链。
        // 残留：item.id 仍为地址本身（下游按 id 匹配自选），同地址多链无法在 id 层区分。
        const byChain = new Map<string, DexPair[]>();
        for (const p of tokenPairs) {
          const chainKey = typeof p.chainId === "string" && p.chainId ? p.chainId.toLowerCase() : "unknown";
          if (!byChain.has(chainKey)) byChain.set(chainKey, []);
          byChain.get(chainKey)!.push(p);
        }
        let best: DexPair | null = null;
        let bestChainLiquidity = -1;
        for (const chainPairs of byChain.values()) {
          const chainBest = pickBestPair(chainPairs);
          if (!chainBest) continue;
          const chainLiquidity = chainPairs.reduce((sum, p) => {
            const price = strictNum(p.priceUsd);
            if (price === undefined || price <= 0) return sum;
            return sum + (nonNegNum(p.liquidity?.usd) ?? 0);
          }, 0);
          if (chainLiquidity > bestChainLiquidity) {
            bestChainLiquidity = chainLiquidity;
            best = chainBest;
          }
        }
        if (!best) continue;

        const priceUsd = strictNum(best.priceUsd);
        if (priceUsd === undefined || priceUsd <= 0) continue;

        const rawH24 = best.priceChange?.h24;
        const changeH24 = typeof rawH24 === "number" && Number.isFinite(rawH24) ? rawH24 : 0;

        let estimatedOpen: number | undefined = undefined;
        if (changeH24 > -100) {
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
          // 负数/非有限按缺失（undefined），不伪装成 0
          turnover:      nonNegNum(best.volume?.h24),
          liquidity:     nonNegNum(best.liquidity?.usd),
          chain:         formatChainName(best.chainId),
          dex:           formatDexName(best.dexId),
          priceChangeMulti,
          currency:      "USDT",
          // DexScreener 无行情更新时间字段（pairCreatedAt 是建池时间），
          // 不再用 Date.now() 冒充刚更新，updateTime 如实缺失。
          updateTime:    undefined,
          dataSource:    "DexScreener",
        });
      }
      return { items, networkError: false };
    } catch (err: unknown) {
      const status = httpStatus(err);
      logger.error("[DexScreenerService] 批量拉取代币行情失败", err);
      if (status === 400 || status === 404) {
        // 明确失效：计失败但不逐个补查放大
        return { items: [], networkError: false, invalidError: true };
      }
      // 429/5xx/网络/代理错误：不计失效、不补查。
      // 429 尊重 Retry-After 的方式是不重试（批量场景避免长睡），下轮轮询恢复。
      return { items: [], networkError: true };
    }
  }

}