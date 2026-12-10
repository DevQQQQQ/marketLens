// src/utils/targetExtract.ts
import { isFundGroupName, resolveItemAssetType } from "./sectionResolve.ts";

export interface TargetExtractionOptions {
  fundEnabled?: boolean | undefined;
  aShareEnabled?: boolean | undefined;
  hkStockEnabled?: boolean | undefined;
  usStockEnabled?: boolean | undefined;
  binanceEnabled?: boolean | undefined;
  alphaEnabled?: boolean | undefined;
  /** 调用方传入的可空分组名（全局刷新时为 undefined），与下方 `= undefined` 解构默认值同源 */
  specificGroupName?: string | undefined;
  skipFund?: boolean | undefined;
  skipAShare?: boolean | undefined;
  skipHKStock?: boolean | undefined;
  skipUSStock?: boolean | undefined;
  skipBinance?: boolean | undefined;
  skipAlpha?: boolean | undefined;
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
 * 纯算法函数：从 watchlist 中按板块开关和闭市状态分桶提取抓取代码
 */
export function extractTargetsFromWatchlist(
  watchlist: Record<string, Array<{ symbol?: string; name?: string; type?: string }>>,
  options: TargetExtractionOptions = {}
): ExtractedTargets {
  const {
    fundEnabled = true,
    aShareEnabled = true,
    hkStockEnabled = true,
    usStockEnabled = true,
    binanceEnabled = true,
    alphaEnabled = true,
    specificGroupName,
    skipFund = false,
    skipAShare = false,
    skipHKStock = false,
    skipUSStock = false,
    skipBinance = false,
    skipAlpha = false,
  } = options;

  const funds: string[] = [];
  const aShares: string[] = [];
  const hkStocks: string[] = [];
  const usStocks: string[] = [];
  const cryptos: string[] = [];
  const bscTokens: string[] = [];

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

      if (resolvedType === "ALPHA_TOKEN" || resolvedType === "BSC_TOKEN") {
        if (alphaEnabled && !skipAlpha) {
          bscTokens.push(sym);
        }
      } else if (resolvedType === "CRYPTO") {
        if (binanceEnabled && !skipBinance) {
          cryptos.push(sym);
        }
      } else if (resolvedType === "HK_STOCK") {
        if (hkStockEnabled && !skipHKStock) {
          hkStocks.push(sym);
        }
      } else if (resolvedType === "US_STOCK") {
        if (usStockEnabled && !skipUSStock) {
          usStocks.push(sym);
        }
      } else if (resolvedType === "A_SHARE") {
        if (isFundGroup) {
          if (fundEnabled && !skipFund) {
            funds.push(sym);
          }
        } else {
          if (aShareEnabled && !skipAShare) {
            aShares.push(sym);
          }
        }
      }
    }
  }

  return {
    funds: [...new Set(funds)],
    aShares: [...new Set(aShares)],
    hkStocks: [...new Set(hkStocks)],
    usStocks: [...new Set(usStocks)],
    cryptos: [...new Set(cryptos)],
    bscTokens: [...new Set(bscTokens)],
  };
}
