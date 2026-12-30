// src/utils/configSanitize.ts
// 外部输入（配置文件、备份 JSON、Webview 镜像）进入内存真相源前的校验与消毒出口。
// 所有「脏数据可能长什么样」的判定集中在此，
// 与身份归一化、行情解析、展示格式化互不纠缠。

import type { AssetType, WatchConfigItem, PriceAlertItem, AlertsConfig } from "../types";
import { resolveItemAssetType } from "./sectionResolve.ts";
import { normalizeSymbolKey, isSameSymbol, isContractAddress } from "./symbolIdentity.ts";

/** 磁盘/外部 JSON 可能携带的原型污染键名，任何读写路径都必须丢弃 */
const DANGEROUS_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isDangerousKey(key: string): boolean {
  return DANGEROUS_CONFIG_KEYS.has(key);
}

/**
 * 暴露给调用方的危险键判定：组名 / 标的代码来自外部可控输入时，取键前必须先拦截
 * `__proto__` / `constructor` / `prototype`，否则 `obj[key]` 会命中原型链（P3-10）。
 */
export function isDangerousConfigKey(key: string): boolean {
  return isDangerousKey(key);
}

export const MAX_GROUP_NAME_LENGTH = 64;
export const MAX_SYMBOL_LENGTH = 128;
export const MAX_DISPLAY_NAME_LENGTH = 64;
export const MAX_WATCHLIST_GROUPS = 200;
export const MAX_WATCHLIST_ITEMS = 5000;
function truncate(value: string, max: number): string { return value.length > max ? value.slice(0, max) : value; }
function positiveFinite(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/**
 * 纯算法函数：深度清洗与规整 watchlist 配置
 * 1. 过滤非对象、null、数组等非法根结构，兜底为空字典 {}；
 * 2. 对每个分组，若其值为非数组（如 null、undefined、非数组对象）则规整为空数组 []；
 * 3. 兼容字符串简写（如 ["sh600519"]），自动规整为合规的 WatchConfigItem；
 * 4. 彻底剔除 null、undefined、非对象以及 symbol 为空/非法的脏元素；
 * 5. 校验并补齐合规的 AssetType，未知时使用 resolveItemAssetType 依据代码与组名推导；
 * 6. 清理 name 字段的空白字符串（忽略非 string 或空串）。
 */
export function sanitizeWatchlist(raw: unknown): Record<string, WatchConfigItem[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  const result: Record<string, WatchConfigItem[]> = {};
  let totalItems = 0;
  let groupCount = 0;
  for (const [rawGroup, items] of Object.entries(raw as Record<string, unknown>)) {
    const group = truncate(rawGroup.trim(), MAX_GROUP_NAME_LENGTH);
    if (!group || groupCount >= MAX_WATCHLIST_GROUPS) continue;
    groupCount++;
    // 与 sanitizeAlerts 同口径：原型污染键一律丢弃，防止备份导入触发 __proto__ setter
    if (isDangerousKey(group)) {
      continue;
    }
    if (!Array.isArray(items)) {
      result[group] = [];
      continue;
    }

    const cleanItems: WatchConfigItem[] = [];
    for (const it of items) {
      if (typeof it === "string") {
        const sym = truncate(it.trim(), MAX_SYMBOL_LENGTH);
        if (sym && !isDangerousKey(sym)) {
          const inferredType = resolveItemAssetType({ symbol: sym }, group) || "A_SHARE";
          // 链上标的的代码必须是合法合约地址，否则在导入阶段直接丢弃（P3-17 输入校验缺口）。
          if (inferredType === "ALPHA_TOKEN" && !isContractAddress(sym)) {
            continue;
          }
          cleanItems.push({ symbol: sym, type: inferredType });
        }
      } else if (it && typeof it === "object" && !Array.isArray(it)) {
        const candidate = it as Record<string, unknown>;
        if (typeof candidate.symbol === "string") {
          const sym = truncate(candidate.symbol.trim(), MAX_SYMBOL_LENGTH);
          if (sym && !isDangerousKey(sym)) {
            const rawType = candidate.type;
            const validAssetType: AssetType | undefined =
              rawType === "ALPHA_TOKEN" || rawType === "BSC_TOKEN"
                ? "ALPHA_TOKEN"
                : rawType === "CRYPTO"
                  ? "CRYPTO"
                  : rawType === "HK_STOCK"
                    ? "HK_STOCK"
                    : rawType === "US_STOCK"
                      ? "US_STOCK"
                      : rawType === "A_SHARE"
                        ? "A_SHARE"
                        : undefined;

            const item: WatchConfigItem = {
              symbol: sym,
              type: validAssetType || resolveItemAssetType({ symbol: sym }, group) || "A_SHARE",
            };

            if (typeof candidate.name === "string" && candidate.name.trim() !== "") {
              item.name = truncate(candidate.name.trim(), MAX_DISPLAY_NAME_LENGTH);
            }

            if (typeof candidate.cost === "number" && Number.isFinite(candidate.cost) && candidate.cost >= 0) {
              item.cost = candidate.cost;
            }

            if (typeof candidate.shares === "number" && Number.isFinite(candidate.shares) && candidate.shares >= 0) {
              item.shares = candidate.shares;
            }

            if (typeof candidate.showInStatusBar === "boolean") {
              item.showInStatusBar = candidate.showInStatusBar;
            }

            if (typeof candidate.alias === "string" && candidate.alias.trim() !== "") {
              item.alias = truncate(candidate.alias.trim(), MAX_DISPLAY_NAME_LENGTH);
            }

            // 链上标的的代码必须是合法合约地址，否则在导入阶段直接丢弃（P3-17 输入校验缺口）。
            if (item.type === "ALPHA_TOKEN" && !isContractAddress(sym)) {
              continue;
            }

            cleanItems.push(item);
          }
        }
      }
    }

    const seenExact = new Set<string>();
    const deduped = cleanItems.filter((item) => {
      const key = JSON.stringify(item);
      if (seenExact.has(key)) return false;
      seenExact.add(key);
      return true;
    });
    const capped = deduped.slice(0, Math.max(0, MAX_WATCHLIST_ITEMS - totalItems));
    totalItems += capped.length;
    result[group] = capped;
  }

  return result;
}

/**
 * 归一化单条预警规则：数值必须为有限正数，非法一律丢弃。
 * 返回 null 表示这条规则没有任何生效阈值（等同删除）。
 */
function normalizeAlertRule(raw: unknown, fallbackSymbol?: string): PriceAlertItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const above = positiveFinite(candidate.above);
  const below = positiveFinite(candidate.below);
  const changePercent = positiveFinite(candidate.changePercent);
  const rapidMove = positiveFinite(candidate.rapidMove);

  if (above === undefined && below === undefined && changePercent === undefined && rapidMove === undefined) {
    return null;
  }

  const symbol = truncate(typeof candidate.symbol === "string" && candidate.symbol.trim() ? candidate.symbol.trim() : (fallbackSymbol || ""), MAX_SYMBOL_LENGTH);
  if (!symbol) {
    return null;
  }

  const enabled =
    typeof candidate.enabled === "boolean" ? candidate.enabled
    : candidate.enabled === "false" ? false
    : candidate.enabled === "true" ? true
    : candidate.enabled === undefined ? true
    : false;
  const rule: PriceAlertItem = { symbol, enabled };
  if (above !== undefined) rule.above = above;
  if (below !== undefined) rule.below = below;
  if (changePercent !== undefined) rule.changePercent = changePercent;
  if (rapidMove !== undefined) rule.rapidMove = rapidMove;
  if (typeof candidate.name === "string" && candidate.name.trim() !== "") {
    rule.name = truncate(candidate.name.trim(), MAX_DISPLAY_NAME_LENGTH);
  }
  return rule;
}

/**
 * 预警规则消毒：`alerts` 与 `watchlist` 一样来自磁盘 JSON，禁止 `cfg.get("alerts", {})` 裸取后直接消费。
 *
 * 丢弃内容：非对象输入、原型污染键（`__proto__` / `constructor` / `prototype`）、
 * 无有效阈值的规则、非有限/非正数的阈值。
 */
export function sanitizeAlerts(raw: unknown): AlertsConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: AlertsConfig = Object.create(null);
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([key]) => !isDangerousKey(key))
    .sort(([a], [b]) => Number(normalizeSymbolKey(b) === b) - Number(normalizeSymbolKey(a) === a));
  for (const [key, value] of entries) {
    const rule = normalizeAlertRule(value, key);
    if (!rule) continue;
    const canonical = normalizeSymbolKey(key) || key.toLowerCase();
    if (!canonical || isDangerousKey(canonical)) continue;
    if (!isSameSymbol(rule.symbol, canonical)) continue;
    if (!(canonical in result)) result[canonical] = rule;
  }
  return result;
}

/**
 * 按标的增量合并预警规则（设置面板唯一的 alerts 写入口）。
 *
 * 为什么不能整幅镜像回写：后端快照会在防抖窗口内覆盖用户尚未落盘的其他编辑，
 * 且同一标的的历史别名键（大小写 / 前缀形态）会永久并存，导致冷却键与静音失效。
 * 因此本函数以**磁盘现值**为基准，只改动目标标的：写入规范键、回收该标的的全部别名键。
 *
 * @param diskAlerts 磁盘上的现有 alerts（已消毒）
 * @param rawKey     前端送来的标的键
 * @param rawRule    规则对象；传 null / undefined 表示删除该标的的所有预警
 * @returns 合并后的新对象；rawKey 非法时返回 null 表示拒绝本次写入
 */
export function applyAlertRuleDelta(
  diskAlerts: AlertsConfig,
  rawKey: unknown,
  rawRule: unknown
): AlertsConfig | null {
  if (typeof rawKey !== "string") {
    return null;
  }
  const trimmed = rawKey.trim();
  if (!trimmed || isDangerousKey(trimmed)) {
    return null;
  }

  const canonicalKey = normalizeSymbolKey(trimmed) || trimmed.toLowerCase();
  if (!canonicalKey || isDangerousKey(canonicalKey)) {
    return null;
  }

  let rule: PriceAlertItem | null = null;
  if (rawRule !== null && rawRule !== undefined) {
    rule = normalizeAlertRule(rawRule, trimmed);
    if (!rule || !isSameSymbol(rule.symbol, canonicalKey)) return null;
  }
  const next: AlertsConfig = sanitizeAlerts(diskAlerts || {});
  for (const existingKey of Object.keys(next)) {
    if (existingKey === canonicalKey || isSameSymbol(existingKey, canonicalKey)) delete next[existingKey];
  }
  if (rule) next[canonicalKey] = rule;
  return next;
}

/**
 * 计算自选标的的唯一代码集合指纹（完全忽略分组归属与排列顺序）
 * 仅当有标的新增或删除（即全局监控标的集合改变）时指纹才会改变
 * 同组拖拽重排、跨组移动等仅改变本地展示层级，不会改变此指纹，避免重复触发全量网络请求
 */
export type RawWatchlistItem = unknown;

export type RawWatchlistMap = Record<string, RawWatchlistItem[]>;

export function getWatchlistFingerprint(watchlist: RawWatchlistMap): string {
  const allSymbols = new Set<string>();
  for (const items of Object.values(watchlist || {})) {
    for (const it of items || []) {
      const rawSym =
        typeof it === "string"
          ? it
          : it && typeof it === "object" && "symbol" in it
            ? (it as Record<string, unknown>).symbol
            : undefined;
      const norm = typeof rawSym === "string" ? normalizeSymbolKey(rawSym) : undefined;
      if (norm) {
        allSymbols.add(norm);
      }
    }
  }
  return Array.from(allSymbols).sort().join(",");
}

/** 内容指纹：含分组/顺序/名称/别名/成本/数量，供树重建判定（区别于标的集合指纹） */
export function getWatchlistContentFingerprint(watchlist: RawWatchlistMap): string {
  const parts: string[] = [];
  for (const [group, items] of Object.entries(watchlist || {})) {
    parts.push(`#${group}`);
    for (const it of items || []) {
      if (typeof it === "string") { parts.push(it); continue; }
      if (it && typeof it === "object") {
        const o = it as Record<string, unknown>;
        parts.push([o.symbol, o.type, o.name, o.alias, o.cost, o.shares, o.showInStatusBar].map((v) => String(v ?? "")).join("|"));
      }
    }
  }
  return parts.join("\n");
}
