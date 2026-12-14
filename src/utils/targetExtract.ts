// src/utils/targetExtract.ts
import type { MarketSection } from "../types";
import { ASSET_TYPE_TO_SECTION_MAP, isFundGroupName, resolveItemAssetType } from "./sectionResolve.ts";

export interface TargetExtractionOptions {
  /** 板块启用开关：缺省视为启用。 */
  enabled?: Partial<Record<MarketSection, boolean>> | undefined;
  /** 板块跳过开关（休市 / 代理挂起）：缺省视为不跳过。 */
  skip?: Partial<Record<MarketSection, boolean>> | undefined;
  /** 调用方传入的可空分组名（全局刷新时为 undefined） */
  specificGroupName?: string | undefined;
}

export interface ExtractedTargets {
  funds: string[];
  aShares: string[];
  hkStocks: string[];
  usStocks: string[];
  cryptos: string[];
  bscTokens: string[];
}

/**
 * 板块 → 抓取桶映射。穷尽性由 `Record<MarketSection, …>` 注解保证：
 * 新增板块必须显式归桶，漏写即 typecheck 红（此前是逐板块 if/else 链，新增板块静默丢标的）。
 */
const SECTION_BUCKETS: Record<MarketSection, keyof ExtractedTargets> = {
  fund: "funds",
  aShare: "aShares",
  hkStock: "hkStocks",
  usStock: "usStocks",
  binance: "cryptos",
  alpha: "bscTokens",
};

/**
 * 纯算法函数：从 watchlist 中按板块开关和闭市状态分桶提取抓取代码
 */
export function extractTargetsFromWatchlist(
  watchlist: Record<string, Array<{ symbol?: string; name?: string; type?: string }>>,
  options: TargetExtractionOptions = {}
): ExtractedTargets {
  const { enabled, skip, specificGroupName } = options;

  const buckets: Record<keyof ExtractedTargets, string[]> = {
    funds: [],
    aShares: [],
    hkStocks: [],
    usStocks: [],
    cryptos: [],
    bscTokens: [],
  };

  for (const [groupName, items] of Object.entries(watchlist || {})) {
    if (specificGroupName && groupName !== specificGroupName) {
      continue;
    }

    const isFundGroup = isFundGroupName(groupName);

    for (const item of items ?? []) {
      const sym = item?.symbol;
      if (!sym) {
        continue;
      }

      const resolvedType = resolveItemAssetType(item, groupName);
      // 中立分组（既无有效代码、组名也无市场特征）不归任何板块，保持原有「不入桶」行为
      if (!resolvedType) {
        continue;
      }

      // 基金没有独立 AssetType：场内 ETF 复用 A 股通道，板块归属只能由分组名判定（§5.3）
      const section: MarketSection =
        resolvedType === "A_SHARE" && isFundGroup ? "fund" : ASSET_TYPE_TO_SECTION_MAP[resolvedType];

      if (enabled?.[section] === false || skip?.[section] === true) {
        continue;
      }

      buckets[SECTION_BUCKETS[section]].push(sym);
    }
  }

  return {
    funds: [...new Set(buckets.funds)],
    aShares: [...new Set(buckets.aShares)],
    hkStocks: [...new Set(buckets.hkStocks)],
    usStocks: [...new Set(buckets.usStocks)],
    cryptos: [...new Set(buckets.cryptos)],
    bscTokens: [...new Set(buckets.bscTokens)],
  };
}
