// src/utils/statusBarQuotes.ts
import type { AssetType, MarketSection, SectionToggle, SectionToggleOptions } from "../types";
import { normalizeSymbolKey, stripMarketPrefix, normalizeAShareCode } from "./symbolIdentity.ts";
import { ASSET_TYPE_TO_SECTION_MAP, isFundGroupName, resolveItemAssetType } from "./sectionResolve.ts";
import { isItemMarketClosed } from "./marketClosed.ts";
import { resolveItemDisplayName } from "./displayName.ts";

export interface StatusBarQuotesOptions extends SectionToggleOptions {
  statusBarEnabled?: boolean;
  autoCollapseClosedGroups?: boolean;
  now?: Date;
}

const DEFAULT_SECTION_TOGGLE: SectionToggle = { enabled: true, statusBar: true };

/**
 * 纯算法函数：从 watchlist 中按板块开关与休市管理策略提取参与底部状态栏轮播的标的行情
 * 1. 优先从 quoteCache 读取最新报价，若 quoteCache 暂无则提供基础占位，确保标的正常流转；
 * 2. 组内全部标的均参与轮播：逐标的 `showInStatusBar` 开关不再过滤（该字段仅保留以兼容旧配置）；
 * 3. 休市管理协同（autoCollapseClosedGroups）：
 *    - 若开启 autoCollapseClosedGroups（默认开启），已闭市标的将被动态跳过剔除（全休市时返回空数组，促使状态栏静默隐藏）；
 *    - 若未开启 autoCollapseClosedGroups，即使对应市场因闭市跳过了周期网络拉取，依然保留收盘报价持续轮播。
 */
export function extractStatusBarQuotes<
  T extends { symbol: string; name?: string; type?: string; price?: number; changePercent?: number }
>(
  watchlist: Record<string, Array<{ symbol?: string; name?: string; type?: string; showInStatusBar?: boolean | undefined; alias?: string | undefined }>>,
  quoteCache: Map<string, T>,
  options: StatusBarQuotesOptions = {}
): T[] {
  const { statusBarEnabled = true } = options;

  if (statusBarEnabled === false) {
    return [];
  }

  // 穷尽性由 `Record<MarketSection, …>` 注解保证：新增板块漏写即 typecheck 红。
  const resolvedSections: Record<MarketSection, SectionToggle> = {
    fund: options.fund ?? DEFAULT_SECTION_TOGGLE,
    aShare: options.aShare ?? DEFAULT_SECTION_TOGGLE,
    hkStock: options.hkStock ?? DEFAULT_SECTION_TOGGLE,
    usStock: options.usStock ?? DEFAULT_SECTION_TOGGLE,
    binance: options.binance ?? DEFAULT_SECTION_TOGGLE,
    alpha: options.alpha ?? DEFAULT_SECTION_TOGGLE,
  };

  const isSectionActive = (type?: string): boolean => {
    if (!type) return true;
    const sec = ASSET_TYPE_TO_SECTION_MAP[type as AssetType];
    if (!sec) return true;
    const conf = resolvedSections[sec];
    return conf?.enabled !== false && conf?.statusBar !== false;
  };

  const result: T[] = [];
  const seenSymbols = new Set<string>();

  for (const [groupName, items] of Object.entries(watchlist || {})) {
    const isFundGroup = isFundGroupName(groupName);

    for (const item of items || []) {
      if (!item?.symbol) continue;
      // 去重按标准化标的身份（与 extractHoldingQuotes 同口径）：
      // lowercase 原始码会把 hk00700 / 00700 当成两只标的重复轮播
      const symKey = normalizeSymbolKey(item.symbol);
      if (seenSymbols.has(symKey)) continue;

      const assetType = resolveItemAssetType(item, groupName);
      if (isFundGroup) {
        const fundConf = resolvedSections.fund;
        if (fundConf.enabled === false || fundConf.statusBar === false) {
          continue;
        }
      } else if (!isSectionActive(assetType)) {
        continue;
      }

      if (options.autoCollapseClosedGroups) {
        const checkNow = options.now || new Date();
        if (isItemMarketClosed(item, groupName, checkNow)) {
          continue;
        }
      }

      seenSymbols.add(symKey);

      const normKey = normalizeSymbolKey(item.symbol);
      const rawTicker = stripMarketPrefix(item.symbol);
      // 裸 6 位代码兜底：抓取端按带交易所前缀键写缓存（sh600519），导入的裸代码（600519）需补前缀回查
      const aShareFallbackKey = /^\d{6}$/.test(item.symbol.trim()) ? normalizeAShareCode(item.symbol) : "";
      const cached =
        quoteCache.get(normKey) ||
        quoteCache.get(item.symbol) ||
        quoteCache.get(item.symbol.toLowerCase()) ||
        quoteCache.get(rawTicker) ||
        (aShareFallbackKey ? quoteCache.get(aShareFallbackKey) : undefined);

      const alias = item.alias;
      const displayName = resolveItemDisplayName(item.name, item.symbol, cached, alias);

      if (cached) {
        result.push({
          ...cached,
          name: displayName,
          alias,
        });
      } else {
        result.push({
          id: item.symbol,
          name: displayName,
          symbol: item.symbol,
          alias,
          type: (assetType || item.type || "A_SHARE") as AssetType,
          price: 0,
          changePercent: 0,
        } as unknown as T);
      }
    }
  }

  return result;
}
