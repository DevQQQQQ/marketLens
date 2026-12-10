// src/utils/feedback.ts
import * as vscode from "vscode";
import { canEmitUserFeedback, isDisplayMasked, shouldBlockNodeCommand } from "./maskState.ts";

/**
 * 用户回显与对话框入口的统一出口。
 *
 * 存在理由：`vscode.window.setStatusBarMessage` 与 `showInformationMessage` 都独立于
 * `StatusBar.barItem.hide()`——行情条已隐藏时临时消息仍会闪现，弹窗仍会铺满真实标的名。
 * 因此所有面向用户的回显必须经本模块收口，严禁在 `feedback.ts` 之外直调状态栏消息 API。
 *
 * 脱敏状态不在此模块内自持，而是由 `extension.ts` 在 activate 时注入快照来源，
 * 这样既保证与状态栏 / 树视图读到同一份真相，又避免与 `StatusBar` 形成循环依赖。
 */
export interface MaskSnapshot {
  bossKeyActive: boolean;
  maskMode: boolean;
}

let maskSnapshotSource: () => MaskSnapshot = () => ({ bossKeyActive: false, maskMode: false });

/** 注入脱敏状态来源（由扩展入口在创建 StatusBar 后调用一次） */
export function setMaskSnapshotSource(source: () => MaskSnapshot): void {
  maskSnapshotSource = source;
}

/** 读取当前脱敏状态快照 */
export function getMaskSnapshot(): MaskSnapshot {
  return maskSnapshotSource();
}

/** 当前是否处于任一脱敏态（老板键或简洁展示） */
export function isMasked(): boolean {
  const { bossKeyActive, maskMode } = getMaskSnapshot();
  return isDisplayMasked(bossKeyActive, maskMode);
}

/**
 * 节点命令脱敏守卫（含中性反馈）。
 *
 * 与 maskState.shouldBlockNodeCommand 使用同一谓词，但在「简洁展示模式 + 无 node」
 * （即非老板键）被拒时，额外给一条不含标的名/代码/插件名/快捷键的中性占位提示，
 * 避免命令面板入口「点了没反应」（P3-20）；老板键（专注模式）激活期间仍完全静默，
 * 不做任何回显。showInfoMessage 内部会再过一遍老板键守卫，双保险且只会更保守。
 */
export function blockNodeCommand(bossKeyActive: boolean, maskMode: boolean, hasNode: boolean): boolean {
  if (shouldBlockNodeCommand(bossKeyActive, maskMode, hasNode)) {
    if (!bossKeyActive) {
      showInfoMessage("当前显示模式下此操作已停用，请切换显示模式后重试。");
    }
    return true;
  }
  return false;
}

/**
 * 判定对话框 / 向导入口是否允许开启（守卫下沉用）。
 *
 * 与命令层的 `shouldBlockNodeCommand` 使用同一谓词，构成纵深防御：
 * 命令面板与右键菜单是不同分支，模块入口必须自带判定，不能只依赖调用方。
 */
export function canOpenPrompt(hasNode: boolean): boolean {
  const { bossKeyActive, maskMode } = getMaskSnapshot();
  return !blockNodeCommand(bossKeyActive, maskMode, hasNode);
}

/** 老板键是否处于激活态（一票否决全部弹窗与回显） */
export function isBossKeyActive(): boolean {
  return getMaskSnapshot().bossKeyActive;
}

/** 脱敏态占位文本：不得含插件名与模式名，否则悬停即自曝 */
export const MASKED_VALUE_TEXT = "****";

/**
 * 出口 A：收敛数值段与标的身份，保留句式骨架（向导文案需要说明「在做什么」）。
 *
 * 覆盖两类暴露面：
 * 1. 数值：价格、涨跌幅、持仓股数、成本价；
 * 2. 标的身份：`【名称】`、`「名称」`、`“名称”`、`"名称"` 四类包裹写法。
 *
 * 设计动机（§5.4 脱敏守卫覆盖面）：简洁展示模式下侧边栏已把标的显示为 `****`，
 * 若向导/提示文案仍写出「请输入【贵州茅台】突破上限价格」，旁观者读到的正是
 * 屏幕上唯一一处真实名称——这等于把打码结果原样奉还。
 * 只替换数字而保留标的名，是此前最实质的一处漏网（命令面板、输入选择框均属点名入口）。
 */
export function maskNumbers(text: string): string {
  if (!isMasked()) {
    return text;
  }
  return text
    .replace(/【[^】]*】/g, `【${MASKED_VALUE_TEXT}】`)
    .replace(/「[^」]*」/g, `「${MASKED_VALUE_TEXT}」`)
    .replace(/“[^”]*”/g, `“${MASKED_VALUE_TEXT}”`)
    .replace(/"[^"]*"/g, `"${MASKED_VALUE_TEXT}"`)
    .replace(/\d+(?:[.,]\d+)?/g, MASKED_VALUE_TEXT);
}

/** 出口 B：脱敏态下整条收敛为中性占位（被动可见回显连名称一起藏） */
export function maskIfNeeded(text: string): string {
  return isMasked() ? MASKED_VALUE_TEXT : text;
}

/**
 * 状态栏临时消息统一出口。
 *
 * 两档处置，不可混为一谈：
 * 1. 老板键（专注模式）：完全静默。连「已添加」这类不带数值的回执都会暴露用户此刻在操作行情；
 * 2. 简洁展示模式：消息照常出现（保留「做了什么」的骨架，用户仍能确认操作成功），
 *    但正文强制再过一遍 `maskNumbers`，标的身份与数值一律收敛为占位符。
 *
 * 第 2 档是此前缺失的一档：出口只判老板键，于是 `已添加 "贵州茅台" 到 A股`
 * 会在打码态下于状态栏原样闪现——那是一条比侧边栏更醒目、且不受 `barItem.hide()` 约束的回显通道。
 * 出口侧再打一次码属纵深防御：调用方漏调 `maskNumbers` 时不会直接泄漏（`maskNumbers` 幂等）。
 */
export function emitStatusMessage(message: string, timeout: number = 2500): void {
  if (!canEmitUserFeedback(getMaskSnapshot().bossKeyActive)) {
    return;
  }
  vscode.window.setStatusBarMessage(maskNumbers(message), timeout);
}

/** 信息提示统一出口：老板键期间完全静默；简洁展示模式下正文同样过一遍打码 */
export function showInfoMessage(message: string): void {
  if (!canEmitUserFeedback(getMaskSnapshot().bossKeyActive)) {
    return;
  }
  void vscode.window.showInformationMessage(maskNumbers(message));
}

/** 带操作按钮的信息提示统一出口：老板键期间完全静默并返回 undefined；打码态正文同样过一遍打码 */
export async function showInfoMessageWithActions<T extends string>(
  message: string,
  ...actions: T[]
): Promise<T | undefined> {
  if (!canEmitUserFeedback(getMaskSnapshot().bossKeyActive)) {
    return undefined;
  }
  return await vscode.window.showInformationMessage(maskNumbers(message), ...actions);
}
