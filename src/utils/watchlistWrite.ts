// src/utils/watchlistWrite.ts
// watchlist 的串行「读→改→写」出口：以磁盘现值为基准，杜绝「读快照 → await 用户交互 → 全量写回」
// 的 lost update（P1-1）。与 alerts 的 _alertWriteChain 保持同一治理口径，但抽为跨文件共享的单例，
// 让 watchlistOps 与 settingsWebview 的所有写盘点共享一条链，避免并发写盘互相覆盖。
//
// 放在 utils 而非 services，是为了让 UI 层（settingsWebview）与操作层（watchlistOps）都能引用，
// 且本模块只依赖 vscode 与 configSanitize，不引入 services 反向依赖（AGENTS.md §4 分层约定）。

import * as vscode from "vscode";
import type { WatchlistConfig } from "../types/index.ts";
import { sanitizeWatchlist } from "./configSanitize.ts";

let writeChain: Promise<void> = Promise.resolve();

/**
 * 以磁盘现值为基准的 watchlist 原子「读→改→写」。
 *
 * `mutator` 在串行链内收到**刚从磁盘消毒后**的最新 watchlist，返回要写回的新对象；
 * 返回 `undefined` 表示中止本次写入（不落盘），由调用方决定如何提示用户。
 *
 * 为什么必须在链内重读而不是用方法顶部的旧快照：addItem / pinToTop / removeItem / setHolding
 * 都在 `await` 用户交互（QuickPick / InputBox / modal）之后才写盘，交互窗口内的任何并发落盘
 * 都会被旧快照整幅覆盖。把「读→改→写」整体串行化并重读现盘，即可消除 lost update。
 *
 * @returns 实际写回的新 watchlist；mutator 返回 undefined 时返回 undefined。
 */
export async function mutateWatchlist(
  mutator: (watchlist: WatchlistConfig) => WatchlistConfig | undefined
): Promise<WatchlistConfig | undefined> {
  let result: WatchlistConfig | undefined;

  const run = async (): Promise<void> => {
    const cfg = vscode.workspace.getConfiguration("marketlens");
    const fresh = sanitizeWatchlist(cfg.get("watchlist", {}));
    const next = mutator(fresh);
    if (next === undefined) {
      result = undefined;
      return;
    }
    await cfg.update("watchlist", next, vscode.ConfigurationTarget.Global);
    result = next;
  };

  // 无论上一条成功或失败都继续，避免单次异常永久卡死整条链
  writeChain = writeChain.then(run, run);
  await writeChain;
  return result;
}

/**
 * 以磁盘现值为基准读一份已消毒的 watchlist（供去重快检等只读场景使用，不写盘）。
 * 仅做轻量读取，避免误用方法顶部的陈旧快照。
 */
export function readWatchlistFresh(): WatchlistConfig {
  const cfg = vscode.workspace.getConfiguration("marketlens");
  return sanitizeWatchlist(cfg.get("watchlist", {}));
}
