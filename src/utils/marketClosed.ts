// src/utils/marketClosed.ts
import type { AssetType } from "../types/index.ts";
import { isAShareMarketOpen, isHKMarketOpen, isUSMarketOpen } from "./marketHours.ts";
import { isFundGroupName, resolveItemAssetType } from "./sectionResolve.ts";

/**
 * 各资产底层类型对应的休市判定（穷尽映射）。
 *
 * 新增 `AssetType` 时若忘记接线，`Record<AssetType, …>` 会让 typecheck 直接报错，
 * 避免休市门控 / 状态栏新鲜度判定静默漏掉新板块。7×24 市场恒不休市。
 */
const ASSET_TYPE_CLOSED_CHECKERS: Record<AssetType, (now: Date) => boolean> = {
  A_SHARE: (now) => !isAShareMarketOpen(now),
  HK_STOCK: (now) => !isHKMarketOpen(now),
  US_STOCK: (now) => !isUSMarketOpen(now),
  CRYPTO: () => false,
  BSC_TOKEN: () => false,
  ALPHA_TOKEN: () => false,
};

/** 按资产底层类型判定当前是否休市（共享唯一口径，禁止在各 UI/服务另写 type switch） */
export function isAssetTypeMarketClosed(assetType: AssetType, now: Date = new Date()): boolean {
  const checker = ASSET_TYPE_CLOSED_CHECKERS[assetType];
  // 运行时边界守卫：脏数据/旧缓存可能带来未知 type，未知类型按「不休市」处理（与 isItemMarketClosed 原口径一致），
  // 不允许因查表得到 undefined 而抛 TypeError 打断整轮刷新或预警评估。
  if (!checker) {
    return false;
  }
  return checker(now);
}

/** 按资产底层类型判定当前是否开市（isAssetTypeMarketClosed 的取反出口） */
export function isAssetTypeMarketOpen(assetType: AssetType, now: Date = new Date()): boolean {
  return !isAssetTypeMarketClosed(assetType, now);
}

/**
 * 判断指定标的所属的市场当前是否处于休市状态（用于休市折叠、状态栏过滤与预警门控）
 */
export function isItemMarketClosed(
  item: { symbol?: string; type?: string },
  groupName: string = "",
  now: Date = new Date()
): boolean {
  const assetType = resolveItemAssetType(item, groupName);
  if (isFundGroupName(groupName) && (assetType === "A_SHARE" || assetType === undefined)) {
    return !isAShareMarketOpen(now);
  }
  if (!assetType) {
    return false;
  }
  return isAssetTypeMarketClosed(assetType, now);
}

/**
 * 判断指定分组当前是否处于全休市状态
 * - 组内有标的时：仅当组内所有有效标的对应的市场均已休市，才判定为休市
 * - 组内无标的时：按组名关键词推导所属市场判定
 */
export function isGroupMarketClosed(
  groupName: string,
  items?: Array<{ symbol?: string; type?: string }>,
  now: Date = new Date()
): boolean {
  if (items && items.length > 0) {
    const validItems = items.filter((it) => it && it.symbol);
    if (validItems.length > 0) {
      return validItems.every((item) => isItemMarketClosed(item, groupName, now));
    }
  }
  return isItemMarketClosed({ symbol: "" }, groupName, now);
}
