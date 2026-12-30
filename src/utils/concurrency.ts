// src/utils/concurrency.ts

/**
 * 默认的 HTTP 分片并发上限（路数）。
 *
 * Binance 单币降级、SafeTrade 单币、DexScreener 分片与漏网补查都属于「随标的数量线性放大」的
 * HTTP 分片：若不设上限，数百个 DEX 标的会触发数百路并发请求（P3-18）。统一收敛到 8 路，
 * 既保留并发提速，又避免打满上游连接池、触发限流或耗尽本地 socket。
 */
export const DEFAULT_CONCURRENCY_LIMIT = 8;

/**
 * 以受控并发度（上限 `limit`）执行一组异步任务，返回结果数组（顺序与输入一致）。
 *
 * limit 语义：非有限值（NaN / Infinity / -Infinity）或 <= 0 一律钳制为
 * DEFAULT_CONCURRENCY_LIMIT——NaN 不得生成空洞结果数组，Infinity 不得变成无上限并发。
 * 有限正数向下取整且至少为 1；实际 worker 数再以 items.length 封顶。
 *
 * 失败语义：任一任务 reject 后，其余 worker 不再领取新任务（已在飞的无法取消，
 * 等其自然 settle），整体以首个错误 reject。避免整批已注定失败时仍继续派发
 * 带副作用的新请求。调用方传入的任务函数仍应自行捕获异常（本项目三个服务内部
 * 均有 try/catch，不会向外抛）。
 *
 * 实现为零依赖的「共享游标 + 工作者」模型：启动 `min(limit, items.length)` 个 worker，
 * 每个 worker 循环领取下一个未处理下标并执行，因此同一时刻在飞的任务不超过 `limit` 路。
 * 结果按下标写入，天然保持与输入一致的顺序。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results: R[] = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;

  const worker = async (): Promise<void> => {
    // 共享游标模型：每个 worker 每轮都从 nextIndex 领取下一个未处理下标，直到游标耗尽。
    // 读取与自增在同一同步临界区内完成（await 之前），不存在竞态。
    for (;;) {
      if (failed) {
        return;
      }
      const index = nextIndex;
      if (index >= items.length) {
        return;
      }
      nextIndex += 1;
      try {
        results[index] = await fn(items[index]!, index);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  };

  const safeLimit =
    !Number.isFinite(limit) || limit <= 0
      ? DEFAULT_CONCURRENCY_LIMIT
      : Math.max(1, Math.floor(limit));
  const workerCount = Math.min(safeLimit, items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  if (failed) {
    throw firstError;
  }
  return results;
}
