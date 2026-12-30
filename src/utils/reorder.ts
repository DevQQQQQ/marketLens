// src/utils/reorder.ts
import type { WatchConfigItem } from "../types";
import { isSameSymbol } from "./symbolIdentity.ts";

export interface ReorderItemDescriptor {
  sourceGroup: string;
  sourceSymbol: string;
  sourceIndex?: number;
}

/**
 * 纯算法函数：批量计算同组/跨组拖拽重排后的新 watchlist 结构（原子性操作）
 * 无论单项或多项拖拽，均在内存中一次性完成字典变换，避免向磁盘发起多次重复写入
 * 若未发生有效变动返回 null
 */
export function batchReorderWatchlist<T extends { symbol?: string } = WatchConfigItem>(
  currentWatchlist: Record<string, T[]>,
  itemsToMove: ReorderItemDescriptor[],
  targetGroup: string,
  targetSymbol?: string
): Record<string, T[]> | null {
  if (!itemsToMove || !itemsToMove.length || !currentWatchlist[targetGroup]) {
    return null;
  }

  // 1. 若目标标的本身就是被拖拽标的之一，拖拽到自身无意义，直接忽略
  if (
    targetSymbol &&
    itemsToMove.some(
      (m) =>
        m.sourceGroup === targetGroup &&
        (isSameSymbol(m.sourceSymbol, targetSymbol) ||
          m.sourceSymbol.toLowerCase() === targetSymbol.toLowerCase())
    )
  ) {
    return null;
  }

  // 2. 严格限制：只能在当前分组内移动，禁止跨分组转移
  if (!itemsToMove.every((m) => m.sourceGroup === targetGroup)) {
    return null;
  }

  // 3. 克隆 watchlist 字典
  const updated: Record<string, T[]> = {};
  for (const [grp, itms] of Object.entries(currentWatchlist)) {
    updated[grp] = [...(itms || [])];
  }

  const targetGroupItemsBefore = currentWatchlist[targetGroup] || [];

  // 计算同组拖拽时的方向（以选中的首个标的与 targetSymbol 的相对位置判定）
  let isDownward = false;
  if (targetSymbol) {
    const origTargetIndex = targetGroupItemsBefore.findIndex(
      (it) =>
        isSameSymbol(it?.symbol || "", targetSymbol) ||
        it?.symbol?.toLowerCase() === targetSymbol.toLowerCase()
    );
    const firstSourceIndex = targetGroupItemsBefore.findIndex(
      (it) =>
        isSameSymbol(it?.symbol || "", itemsToMove[0]!.sourceSymbol) ||
        it?.symbol?.toLowerCase() === itemsToMove[0]!.sourceSymbol.toLowerCase()
    );
    if (origTargetIndex !== -1 && firstSourceIndex !== -1 && firstSourceIndex < origTargetIndex) {
      isDownward = true;
    }
  }

  // 4. 依次摘除需要移动的 items
  const extractedItems: T[] = [];
  for (const descriptor of itemsToMove) {
    const { sourceGroup, sourceSymbol } = descriptor;
    const groupList = updated[sourceGroup];
    if (!groupList) continue;

    let idx = -1;
    if (descriptor.sourceIndex !== undefined && groupList[descriptor.sourceIndex] &&
        (isSameSymbol(groupList[descriptor.sourceIndex]?.symbol || "", sourceSymbol) ||
         groupList[descriptor.sourceIndex]?.symbol?.toLowerCase() === sourceSymbol.toLowerCase())) {
      idx = descriptor.sourceIndex;
    } else {
      idx = groupList.findIndex(
        (it) => isSameSymbol(it?.symbol || "", sourceSymbol) ||
          it?.symbol?.toLowerCase() === sourceSymbol.toLowerCase()
      );
    }
    if (idx !== -1) {
      const [removed] = groupList.splice(idx, 1);
      extractedItems.push(removed!);
    }
  }

  if (extractedItems.length === 0) {
    return null;
  }

  // 5. 插入目标组
  const targetList = updated[targetGroup];
  if (!targetList) {
    return null;
  }

  if (targetSymbol) {
    const newTargetIndex = targetList.findIndex(
      (it) =>
        isSameSymbol(it?.symbol || "", targetSymbol) ||
        it?.symbol?.toLowerCase() === targetSymbol.toLowerCase()
    );

    if (newTargetIndex !== -1) {
      if (isDownward) {
        targetList.splice(newTargetIndex + 1, 0, ...extractedItems);
      } else {
        targetList.splice(newTargetIndex, 0, ...extractedItems);
      }
    } else {
      targetList.push(...extractedItems);
    }
  } else {
    // 拖拽到组名（targetSymbol 未指定）：同组拖到组名置顶
    targetList.unshift(...extractedItems);
  }

  return updated;
}

/**
 * 纯算法函数：计算同组拖拽重排后的新 watchlist 结构
 * 若未发生有效变动返回 null
 *
 * 注意：仅支持同组重排（实现与调用方 watchlistProvider 均禁止跨组拖拽，P3-11）。
 */
export function reorderWatchlist<T extends { symbol?: string } = WatchConfigItem>(
  currentWatchlist: Record<string, T[]>,
  sourceGroup: string,
  sourceSymbol: string,
  targetGroup: string,
  targetSymbol?: string
): Record<string, T[]> | null {
  return batchReorderWatchlist(
    currentWatchlist,
    [{ sourceGroup, sourceSymbol }],
    targetGroup,
    targetSymbol
  );
}
