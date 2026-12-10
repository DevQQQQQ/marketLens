// src/utils/marketClosed.ts
import { isAShareMarketOpen, isHKMarketOpen, isUSMarketOpen } from "./marketHours.ts";
import { isFundGroupName, resolveItemAssetType } from "./sectionResolve.ts";

/**
 * 判断指定标的所属的市场当前是否处于休市状态（用于休市折叠与状态栏过滤）
 */
export function isItemMarketClosed(
  item: { symbol?: string; type?: string },
  groupName: string = "",
  now: Date = new Date()
): boolean {
  if (isFundGroupName(groupName)) {
    return !isAShareMarketOpen(now);
  }
  const assetType = resolveItemAssetType(item, groupName);
  if (assetType === "A_SHARE") {
    return !isAShareMarketOpen(now);
  }
  if (assetType === "HK_STOCK") {
    return !isHKMarketOpen(now);
  }
  if (assetType === "US_STOCK") {
    return !isUSMarketOpen(now);
  }
  return false;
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
