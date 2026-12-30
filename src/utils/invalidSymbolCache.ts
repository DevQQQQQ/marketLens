// src/utils/invalidSymbolCache.ts
// 通用「无效标的临时抑制缓存」工具类。
// 适用于行情轮询中确认失效（下架/400/无流动性池）的标的，避免每轮请求风暴；
// TTL 过期自动恢复探测，防止永久黑名单。

import { logger, describeForLog } from "./logger.ts";

export interface InvalidSymbolCacheOptions {
  /** TTL 毫秒数，默认 10 分钟 */
  ttlMs?: number;
  /** 连续失败计数阈值，达到后加入抑制；不同市场默认值不同（币安/SafeTrade=3，DexScreener=2） */
  maxConsecutiveFailures?: number;
  /**
   * 失败计数衰减窗口毫秒数：距上次失败超过该窗口后，连续失败计数重置为 0 再累计。
   * 默认与 ttlMs 相同（默认即 10 分钟），避免数小时前攒下的残留计数让一次偶发失败
   * 直接触发抑制。
   */
  failureWindowMs?: number;
  /** 标的 key 规范化函数（如 symbol 大小写规整、地址 trim+lower） */
  normalize?: (raw: string) => string;
  /** 抑制时的日志上下文标签，形如 `[BinanceService]` */
  serviceTag?: string;
}

interface FailureRecord {
  count: number;
  lastFailureAt: number;
}

/**
 * 通用无效标的抑制缓存。
 * 内部维护两张 Map：invalid（抑制到期时间戳）+ failureCounts（连续失败计数与上次失败时间）。
 * - isSuppressed：查询抑制状态，同时清理过期条目
 * - incrementFailure：累加失败计数（超衰减窗口先重置），达到阈值自动加入抑制
 * - markInvalid：直接强制加入抑制（用于 400/下架 等确定性失效）
 * - pruneInactive：修剪不在活跃列表中的条目，防止 Map 无界增长
 * - clear / clearSuppression：清理接口
 */
export class InvalidSymbolCache {
  private readonly invalid = new Map<string, number>();
  private readonly failureCounts = new Map<string, FailureRecord>();
  private readonly ttlMs: number;
  private readonly maxFailures: number;
  private readonly failureWindowMs: number;
  private readonly normalize: (raw: string) => string;
  private readonly serviceTag: string;

  constructor(options: InvalidSymbolCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxFailures = options.maxConsecutiveFailures ?? 3;
    this.failureWindowMs =
      options.failureWindowMs !== undefined &&
      Number.isFinite(options.failureWindowMs) &&
      options.failureWindowMs > 0
        ? options.failureWindowMs
        : this.ttlMs;
    this.normalize = options.normalize ?? ((s: string) => s);
    this.serviceTag = options.serviceTag ? `${options.serviceTag} ` : "";
  }

  /** 失败计数衰减：距上次失败超过窗口则删除记录，返回仍有效的记录（若有） */
  private decayedFailure(key: string, now: number): FailureRecord | undefined {
    const record = this.failureCounts.get(key);
    if (!record) return undefined;
    if (now - record.lastFailureAt > this.failureWindowMs) {
      this.failureCounts.delete(key);
      return undefined;
    }
    return record;
  }

  /** 清理所有已过期的抑制条目 */
  private pruneExpiredSuppressions(now: number): void {
    for (const [key, expireAt] of this.invalid) {
      if (now > expireAt) {
        this.invalid.delete(key);
      }
    }
  }

  /** 查询是否被抑制；同时清理过期条目 */
  public isSuppressed(raw: string): boolean {
    const key = this.normalize(raw);
    const expireAt = this.invalid.get(key);
    if (!expireAt) return false;
    if (Date.now() > expireAt) {
      this.invalid.delete(key);
      // 抑制条目由 markInvalid 写入，写入时失败计数已清零，因此过期后自然从 0 重新累计
      return false;
    }
    return true;
  }

  /** 当前处于抑制状态的条目数（先清理过期条目再计数，避免虚高） */
  public get suppressedCount(): number {
    this.pruneExpiredSuppressions(Date.now());
    return this.invalid.size;
  }

  /** 指定标的当前的连续失败计数（同步应用时间衰减） */
  public getFailureCount(raw: string): number {
    return this.decayedFailure(this.normalize(raw), Date.now())?.count ?? 0;
  }

  /** 累加连续失败计数，达到阈值自动抑制；返回是否已进入抑制 */
  public incrementFailure(raw: string): boolean {
    const key = this.normalize(raw);
    const now = Date.now();
    const count = (this.decayedFailure(key, now)?.count ?? 0) + 1;
    this.failureCounts.set(key, { count, lastFailureAt: now });
    if (count >= this.maxFailures) {
      this.markInvalid(raw);
      return true;
    }
    return false;
  }

  /** 强制标记为失效（用于确定性失效，如 400/下架） */
  public markInvalid(raw: string): void {
    const key = this.normalize(raw);
    this.invalid.set(key, Date.now() + this.ttlMs);
    // 清零失败计数：TTL 过期恢复后从 0 开始累计，避免残留计数使单次失败立即再抑制
    this.failureCounts.delete(key);
    logger.warn(
      `${this.serviceTag}标的 ${describeForLog(raw)} 在行情源不可用或已下架，已加入临时抑制黑名单(${Math.round(this.ttlMs / 60000)}分钟)`
    );
  }

  /** 清理整个缓存 */
  public clear(): void {
    this.invalid.clear();
    this.failureCounts.clear();
  }

  /** 清除指定标的的抑制与失败计数（用于 TTL 内重新添加的标的立即重试） */
  public clearSuppression(raws: readonly string[]): void {
    for (const raw of raws) {
      const key = this.normalize(raw);
      this.invalid.delete(key);
      this.failureCounts.delete(key);
    }
  }

  /** 修剪不在活跃列表中的条目，并顺带清理过期抑制与已衰减的失败计数，防止 Map 无界增长 */
  public pruneInactive(active: readonly string[]): void {
    const now = Date.now();
    const activeSet = new Set(active.map((s) => this.normalize(s)));
    for (const key of this.invalid.keys()) {
      if (!activeSet.has(key)) this.invalid.delete(key);
    }
    this.pruneExpiredSuppressions(now);
    for (const key of [...this.failureCounts.keys()]) {
      if (!activeSet.has(key)) {
        this.failureCounts.delete(key);
      } else {
        this.decayedFailure(key, now);
      }
    }
  }
}
