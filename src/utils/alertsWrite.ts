// src/utils/alertsWrite.ts
// alerts 的串行「读→改→写」出口：与 watchlistWrite.ts 同一治理口径（AGENTS.md §5.2）。
// 此前设置面板（_alertWriteChain 实例链）与 watchlistOps（直写）各自为政，
// 跨文件并发写盘仍可能互相覆盖；收敛为模块级单例链后，所有 alerts 写盘点共享一条链。

import * as vscode from "vscode";
import type { AlertsConfig } from "../types/index.ts";
import { sanitizeAlerts } from "./configSanitize.ts";

let writeChain: Promise<void> = Promise.resolve();

/**
 * 以磁盘现值为基准的 alerts 原子「读→改→写」。
 *
 * `mutator` 在串行链内收到**刚从磁盘消毒后**的最新 alerts，返回要写回的新对象；
 * 返回 `undefined` 表示中止本次写入（不落盘），由调用方决定如何提示用户。
 *
 * @returns 实际写回的新 alerts；mutator 返回 undefined 时返回 undefined。
 */
export async function mutateAlerts(
  mutator: (alerts: AlertsConfig) => AlertsConfig | undefined
): Promise<AlertsConfig | undefined> {
  let result: AlertsConfig | undefined;

  const run = async (): Promise<void> => {
    const cfg = vscode.workspace.getConfiguration("marketlens");
    const fresh = sanitizeAlerts(cfg.get("alerts", {}));
    const next = mutator(fresh);
    if (next === undefined) {
      result = undefined;
      return;
    }
    await cfg.update("alerts", next, vscode.ConfigurationTarget.Global);
    result = next;
  };

  // 无论上一条成功或失败都继续，避免单次异常永久卡死整条链
  writeChain = writeChain.then(run, run);
  await writeChain;
  return result;
}
