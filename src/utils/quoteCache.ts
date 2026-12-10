// src/utils/quoteCache.ts
import { normalizeSymbolKey, stripMarketPrefix } from "./symbolIdentity.ts";

/**
 * 纯算法函数：基于当前有效自选清单修剪清理 quoteCache 中已失效的历史死缓存（Active-Set Prune）
 * 无论标的是通过 UI 删除、快捷键清空，还是用户直接在 settings.json 中剪切/编辑，
 * 只要不在当前 watchlist 范围内的历史残留项，均从 quoteCache 中安全剔除。
 * 同时 100% 保留当前自选中即使闭市也依然需要的收盘报价缓存。
 *
 * @param watchlist 当前生效的自选配置
 * @param quoteCache 内存行情缓存 Map
 * @returns 实际被清理的失效缓存 Key 数量
 */
export function pruneQuoteCache<T extends { symbol?: string; id?: string }>(
  watchlist: Record<string, Array<{ symbol?: string; id?: string }>>,
  quoteCache: Map<string, T>
): number {
  if (!quoteCache || quoteCache.size === 0) {
    return 0;
  }

  // 1. 收集当前 watchlist 中所有合法活跃标的的标识符集合
  const activeIdentifiers = new Set<string>();
  for (const items of Object.values(watchlist || {})) {
    for (const item of items || []) {
      if (!item || !item.symbol) continue;

      const rawSym = String(item.symbol).trim();
      if (!rawSym) continue;

      activeIdentifiers.add(rawSym);
      activeIdentifiers.add(rawSym.toLowerCase());

      const normKey = normalizeSymbolKey(rawSym);
      if (normKey) {
        activeIdentifiers.add(normKey);
        activeIdentifiers.add(normKey.toLowerCase());
      }

      const rawTicker = stripMarketPrefix(rawSym);
      if (rawTicker) {
        activeIdentifiers.add(rawTicker);
      }

      if (item.id) {
        const rawId = String(item.id).trim();
        activeIdentifiers.add(rawId);
        activeIdentifiers.add(rawId.toLowerCase());
        const normId = normalizeSymbolKey(rawId);
        if (normId) {
          activeIdentifiers.add(normId);
          activeIdentifiers.add(normId.toLowerCase());
        }
      }
    }
  }

  // 2. 遍历检查 quoteCache，标记所有死缓存 Key
  const deadKeys: string[] = [];
  for (const [cacheKey, quote] of quoteCache.entries()) {
    const keyLower = cacheKey.toLowerCase();
    // 检查缓存键本身是否直接命中活跃标识
    if (activeIdentifiers.has(cacheKey) || activeIdentifiers.has(keyLower)) {
      continue;
    }

    // 检查缓存对象所关联的 symbol / id 是否能命中当前活跃标的
    let belongsToActive = false;
    if (quote) {
      if (quote.symbol) {
        const sym = String(quote.symbol).trim();
        const normSym = normalizeSymbolKey(sym);
        if (
          activeIdentifiers.has(sym) ||
          activeIdentifiers.has(sym.toLowerCase()) ||
          (normSym && activeIdentifiers.has(normSym))
        ) {
          belongsToActive = true;
        }
      }
      if (!belongsToActive && quote.id) {
        const id = String(quote.id).trim();
        const normId = normalizeSymbolKey(id);
        if (
          activeIdentifiers.has(id) ||
          activeIdentifiers.has(id.toLowerCase()) ||
          (normId && activeIdentifiers.has(normId))
        ) {
          belongsToActive = true;
        }
      }
    }

    if (!belongsToActive) {
      deadKeys.push(cacheKey);
    }
  }

  // 3. 执行安全的淘汰清理
  for (const k of deadKeys) {
    quoteCache.delete(k);
  }

  return deadKeys.length;
}
