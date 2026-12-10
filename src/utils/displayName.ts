// src/utils/displayName.ts
import { isSameSymbol, normalizeSymbolKey } from "./symbolIdentity.ts";

/**
 * 统一解析标的的最终展示名称：
 * 1. 优先使用用户在配置中显式定义的自定义名称（如 "Cloudflare"、"纳斯达克综合指数" 或用户设置的昵称）；
 * 2. 若配置中的名称为空，或与代码本身相同（如未命名直接填写的 "600030"、"usAAPL"），则回退使用实时行情接口返回的标准官方名称（如 "贵州茅台"、"苹果"）；
 * 3. 若均无，则兜底使用代码本身。
 * 确保侧边栏看板、设置面板、状态栏、预警向导等所有界面全局统一！
 */
export function resolveItemDisplayName(
  confName?: string,
  confSymbol?: string,
  cachedQuote?: { name?: string; symbol?: string },
  confAlias?: string
): string {
  const trimmedAlias = confAlias?.trim();
  if (trimmedAlias) {
    return trimmedAlias;
  }

  const trimmedConf = confName?.trim();
  const trimmedSym = confSymbol?.trim();

  const isCustomName =
    !!trimmedConf &&
    (!trimmedSym || (
      !isSameSymbol(trimmedConf, trimmedSym) &&
      trimmedConf.toLowerCase() !== trimmedSym.toLowerCase() &&
      trimmedConf.toLowerCase() !== normalizeSymbolKey(trimmedSym).toLowerCase()
    ));

  if (isCustomName) {
    return trimmedConf!;
  }

  if (cachedQuote?.name && cachedQuote.name.trim()) {
    return cachedQuote.name.trim();
  }

  return trimmedConf || trimmedSym || "";
}
