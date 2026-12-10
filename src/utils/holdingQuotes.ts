// src/utils/holdingQuotes.ts
import type { AssetType, MarketSection, MarketItem } from "../types";
import { normalizeSymbolKey, normalizeAShareCode } from "./symbolIdentity.ts";
import { resolveQuoteCurrency } from "./format.ts";
import { ASSET_TYPE_TO_SECTION_MAP, isFundGroupName, resolveItemAssetType, resolveItemSection } from "./sectionResolve.ts";
import { isItemMarketClosed } from "./marketClosed.ts";
import { resolveItemDisplayName } from "./displayName.ts";

/** 状态栏持仓盈亏条目数据模型 */
export interface HoldingItemQuote {
  name: string;
  symbol: string;
  currency: NonNullable<MarketItem["currency"]>;
  cost: number;
  shares: number;
  price: number;
  changePercent: number;
  // 行情解析层对「上游未供数」产出 undefined（§5.5），此处的可选位同样如实允许
  change?: number | undefined;
  open?: number | undefined;
  prevClose?: number | undefined;
  // 条目归属业务板块（经 resolveItemSection 单一出口解析，§5.3）；undefined = 中立分组
  section?: MarketSection | undefined;
}

/** 提取持仓行情过滤选项 */
export interface ExtractHoldingQuotesOptions {
  statusBarEnabled?: boolean;
  autoCollapseClosedGroups?: boolean;
  now?: Date;
  /**
   * 持仓总账口径：忽略状态栏总控与分板块 statusBar 开关，保留休市标的
   * （沿用缓存收盘价，§5.5），仅按板块 enabled 过滤。
   * 状态栏持仓条与总账展示口径不同，总账必须覆盖全量有效持仓。
   */
  forPortfolio?: boolean;
  fund?: { enabled?: boolean; statusBar?: boolean };
  aShare?: { enabled?: boolean; statusBar?: boolean };
  hkStock?: { enabled?: boolean; statusBar?: boolean };
  usStock?: { enabled?: boolean; statusBar?: boolean };
  binance?: { enabled?: boolean; statusBar?: boolean };
  alpha?: { enabled?: boolean; statusBar?: boolean };
}

/**
 * 从自选列表中提取所有已设置持仓成本与数量的有效标的行情
 * 支持与状态栏总控开关、分板块开关及休市折叠对齐过滤
 */
export function extractHoldingQuotes(
  watchlist: import("../types/index.ts").WatchlistConfig,
  quoteCache: Map<string, MarketItem>,
  options?: ExtractHoldingQuotesOptions
): HoldingItemQuote[] {
  const forPortfolio = options?.forPortfolio === true;

  if (!forPortfolio && options && options.statusBarEnabled === false) {
    return [];
  }

  const resolvedSections: Record<MarketSection, { enabled?: boolean; statusBar?: boolean } | undefined> = {
    fund: options?.fund,
    aShare: options?.aShare,
    hkStock: options?.hkStock,
    usStock: options?.usStock,
    binance: options?.binance,
    alpha: options?.alpha,
  };

  const isSectionActive = (type?: string): boolean => {
    if (!type) return true;
    const sec = ASSET_TYPE_TO_SECTION_MAP[type as AssetType];
    if (!sec) return true;
    const conf = resolvedSections[sec];
    if (!conf) return true;
    // 总账口径只看板块 enabled，不受状态栏展示开关影响（§5.3）
    if (forPortfolio) return conf.enabled !== false;
    return conf.enabled !== false && conf.statusBar !== false;
  };

  const result: HoldingItemQuote[] = [];
  const seenSymbols = new Set<string>();

  for (const [groupName, items] of Object.entries(watchlist || {})) {
    const isFundGroup = isFundGroupName(groupName);

    for (const conf of items || []) {
      if (!conf || typeof conf === "string" || !conf.symbol) continue;
      if (
        conf.cost === undefined ||
        !Number.isFinite(conf.cost) ||
        conf.cost < 0 ||
        conf.shares === undefined ||
        !Number.isFinite(conf.shares) ||
        conf.shares <= 0
      ) {
        continue;
      }

      if (options) {
        const assetType = resolveItemAssetType(conf, groupName);
        if (isFundGroup) {
          if (
            options.fund?.enabled === false ||
            (!forPortfolio && options.fund?.statusBar === false)
          ) {
            continue;
          }
        } else if (!isSectionActive(assetType)) {
          continue;
        }

        // 总账口径保留休市标的（沿用缓存收盘价，§5.5），不做休市过滤
        if (!forPortfolio && options.autoCollapseClosedGroups) {
          const checkNow = options.now || new Date();
          if (isItemMarketClosed(conf, groupName, checkNow)) {
            continue;
          }
        }
      }

      const normKey = normalizeSymbolKey(conf.symbol);
      if (seenSymbols.has(normKey)) continue;

      // 裸 6 位代码兜底：与 extractStatusBarQuotes 同口径，补交易所前缀回查缓存
      const aShareFallbackKey = /^\d{6}$/.test(conf.symbol.trim()) ? normalizeAShareCode(conf.symbol) : "";
      const q =
        quoteCache.get(normKey) ||
        quoteCache.get(conf.symbol) ||
        (aShareFallbackKey ? quoteCache.get(aShareFallbackKey) : undefined);
      // 行情报价来自外部报文解析：NaN / Infinity 既不满足 `<= 0`，又会顺着
      // `price * shares` 污染原生币种桶，而折算进 total 时被 toBaseCurrency 静默归零，
      // 造成「明细市值 Infinity、总账少算、两者对不上」。必须和 cost/shares 同口径消毒。
      if (!q || q.price === undefined || !Number.isFinite(q.price) || q.price <= 0) continue;

      seenSymbols.add(normKey);

      const currency = resolveQuoteCurrency(q);

      result.push({
        name: resolveItemDisplayName(conf.name, conf.symbol, q, conf.alias),
        symbol: conf.symbol,
        currency,
        cost: conf.cost,
        shares: conf.shares,
        price: q.price,
        changePercent: q.changePercent ?? 0,
        change: q.change,
        open: q.open,
        prevClose: q.prevClose,
        section: resolveItemSection(conf, groupName),
      });
    }
  }

  return result;
}
