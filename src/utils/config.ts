// src/utils/config.ts
import * as vscode from "vscode";
import type {
  MarketLensConfig,
  MarketSection,
  MarketClosingSection,
  Market24hSection,
  SectionBaseConfig,
  ClosingSectionConfig,
} from "../types/index.ts";
import { MARKET_SECTIONS, MARKET_CLOSING_SECTIONS } from "../types/index.ts";

import { sanitizeAlerts, sanitizeWatchlist } from "./configSanitize.ts";
import { getSystemProxyUrl, DEFAULT_PROXY_PORT } from "./proxyUrl.ts";
import { logger } from "./logger.ts";

function getConfiguration(section?: string): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(section);
}

function getGlobalTarget(): vscode.ConfigurationTarget {
  return vscode.ConfigurationTarget.Global;
}

interface RawSectionConfig {
  enabled?: boolean;
  statusBar?: boolean;
  networkMode?: "proxy" | "direct";
  proxyUrl?: string;
  stopOnMarketClosed?: boolean;
}

interface SectionReadDefaults {
  networkMode: "proxy" | "direct";
  proxyUrl: string;
}

/** 板块通用读取项：不含休市语义，7×24 板块（Binance / Alpha）只能走本函数 */
function readSectionBase(
  cfg: vscode.WorkspaceConfiguration,
  section: string,
  defaults: SectionReadDefaults
) {
  const sectionObj = cfg.get<RawSectionConfig>(section) || {};
  return {
    enabled: cfg.get<boolean>(`${section}.enabled`) ?? sectionObj.enabled ?? true,
    statusBar: cfg.get<boolean>(`${section}.statusBar`) ?? sectionObj.statusBar ?? true,
    networkMode: (cfg.get<"proxy" | "direct">(`${section}.networkMode`) ?? sectionObj.networkMode ?? defaults.networkMode) as "proxy" | "direct",
    proxyUrl: cfg.get<string>(`${section}.proxyUrl`) ?? sectionObj.proxyUrl ?? defaults.proxyUrl,
  };
}

/**
 * 带休市概念的板块读取：`stopOnMarketClosed` 只可能出现在这里。
 *
 * 参数类型限定为 `MarketClosingSection`，给 7×24 板块合成该字段会直接 typecheck 红
 * ——这是 AGENTS.md §5.3 约束的类型系统强制形态，不要退回「任何板块都能写」的宽签名。
 */
function readClosingSection(
  cfg: vscode.WorkspaceConfiguration,
  section: MarketClosingSection,
  defaults: SectionReadDefaults
) {
  const sectionObj = cfg.get<RawSectionConfig>(section) || {};
  return {
    ...readSectionBase(cfg, section, defaults),
    stopOnMarketClosed: cfg.get<boolean>(`${section}.stopOnMarketClosed`) ?? sectionObj.stopOnMarketClosed ?? true,
  };
}

/**
 * 读取 MarketLens 全局与用户配置
 */
export function readConfig(): MarketLensConfig {
  const cfg = getConfiguration("marketlens");
  const portInspect = cfg.inspect<number>("proxyPort");
  const urlInspect = cfg.inspect<string>("proxyUrl");
  const isCustomPort = portInspect?.globalValue !== undefined || portInspect?.workspaceValue !== undefined;
  const isCustomUrl = urlInspect?.globalValue !== undefined || urlInspect?.workspaceValue !== undefined;

  // L-9：手改 settings.json 可塞入非数值/越界值，读取侧统一收敛
  //（区间与 settingsWebview.NUMERIC_CONFIG_RANGES 对齐：proxyPort [1,65535]）
  const rawProxyPort = cfg.get<unknown>("proxyPort", DEFAULT_PROXY_PORT);
  let proxyPort = clampNumeric(rawProxyPort, 1, 65535, DEFAULT_PROXY_PORT);
  let globalProxy = cfg.get<string>("proxyUrl") || `http://127.0.0.1:${proxyPort}`;

  // 若用户未主动在 VS Code 设置中显式配置自定义代理端口与地址，自适应读取操作系统代理环境变量
  if (!isCustomPort && !isCustomUrl) {
    const sysProxy = getSystemProxyUrl();
    if (sysProxy) {
      globalProxy = sysProxy;
      try {
        const u = new URL(sysProxy);
        if (u.port) {
          proxyPort = clampNumeric(parseInt(u.port, 10), 1, 65535, proxyPort);
        }
      } catch (err) {
        logger.debug("[config] parse sysProxy URL failed", err);
      }
    }
  }

  // 板块读取按两个子集分组，注解为 Record<MarketClosingSection, …> / Record<Market24hSection, …>：
  // 新增板块漏写即 typecheck 红（此前是六行无注解的手写读取，新增板块只会运行时拿到 undefined）。
  const closingSections: Record<MarketClosingSection, ClosingSectionConfig> = {
    fund: readClosingSection(cfg, "fund", { networkMode: "direct", proxyUrl: globalProxy }),
    aShare: readClosingSection(cfg, "aShare", { networkMode: "direct", proxyUrl: globalProxy }),
    hkStock: readClosingSection(cfg, "hkStock", { networkMode: "direct", proxyUrl: globalProxy }),
    usStock: readClosingSection(cfg, "usStock", { networkMode: "direct", proxyUrl: globalProxy }),
  };
  const alwaysOnSections: Record<Market24hSection, SectionBaseConfig> = {
    binance: readSectionBase(cfg, "binance", { networkMode: "proxy", proxyUrl: globalProxy }),
    alpha: readSectionBase(cfg, "alpha", { networkMode: "proxy", proxyUrl: globalProxy }),
  };

  const explicitStatusBarEnabled = cfg.get<boolean>("statusBar.enabled");
  const anyTabsStatusBar = [...Object.values(closingSections), ...Object.values(alwaysOnSections)].some(
    (section) => section.statusBar
  );
  // 总控开关判定：显式关闭时彻底关闭状态栏；未显式关闭时，只要有任意板块开启轮播即保持状态栏展示
  const isStatusBarEnabled = computeStatusBarEnabled(explicitStatusBarEnabled, anyTabsStatusBar);

  return {
    autoRefresh:     cfg.get<boolean>("autoRefresh", true),
    refreshInterval: clampNumeric(cfg.get<unknown>("refreshInterval", 5000), 1000, 300000, 5000),
    maskMode:        cfg.get<boolean>("maskMode", false),
    colorNeutral:    cfg.get<boolean>("colorNeutral", false),
    colorScheme:     cfg.get<string>("colorScheme", "redUpGreenDown") === "greenUpRedDown" ? "greenUpRedDown" : "redUpGreenDown",
    proxyPort,
    proxyUrl:        globalProxy,

    statusBar: {
      enabled: isStatusBarEnabled,
      holdingEnabled: cfg.get<boolean>("statusBar.holdingEnabled", true),
      holdingInterval: Math.min(
        60,
        Math.max(1, Math.round(cfg.get<number>("statusBar.holdingInterval", 3)) || 3)
      ),
      carouselInterval: Math.min(
        60,
        Math.max(1, Math.round(cfg.get<number>("statusBar.carouselInterval", 3)) || 3)
      ),
      inlineMax: Math.min(
        5,
        Math.max(1, Math.round(cfg.get<number>("statusBar.inlineMax", 3)) || 3)
      ),
      compact: cfg.get<boolean>("statusBar.compact", false),
    },
    autoCollapseClosedGroups: cfg.get<boolean>("autoCollapseClosedGroups", true),

    ...closingSections,
    ...alwaysOnSections,

    watchlist: sanitizeWatchlist(cfg.get("watchlist", {})),
    alerts: sanitizeAlerts(cfg.get("alerts", {})),
    alertNotificationMode: cfg.get<"notification" | "statusBarOnly" | "both">("alertNotificationMode", "notification"),
    alertCooldownMinutes: clampNumeric(cfg.get<unknown>("alertCooldownMinutes", 15), 0, 1440, 15),
    autoVolatilityAlert: cfg.get<boolean>("autoVolatilityAlert", true),

    ipoReminder: {
      enabled: cfg.get<boolean>("ipoReminder.enabled", true),
      includeAShare: cfg.get<boolean>("ipoReminder.includeAShare", true),
      includeConvertibleBond: cfg.get<boolean>("ipoReminder.includeConvertibleBond", true),
      includeHkShare: cfg.get<boolean>("ipoReminder.includeHkShare", true),
    },

    portfolio: {
      // 消毒：仅接受 "USD"，其余非法值一律回落 "CNY"（§5.2 外部输入校验）
      baseCurrency: cfg.get<string>("portfolio.baseCurrency") === "USD" ? "USD" : "CNY",
      sidebarSummaryEnabled: cfg.get<boolean>("portfolio.sidebarSummaryEnabled", true),
    },
  };
}

/**
 * L-9：数值配置读取侧统一收敛——手改 settings.json 可塞入字符串/NaN/Infinity/越界值，
 * 非有限数一律回落 fallback，合法数值四舍五入并夹取到 [min, max]。
 * 区间必须与 settingsWebview.NUMERIC_CONFIG_RANGES（即 package.json schema）对齐。
 */
export function clampNumeric(raw: unknown, min: number, max: number, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.min(max, Math.max(min, Math.round(raw)))
    : fallback;
}

/**
 * 纯算法函数：计算状态栏总控与分板块开关聚合后的最终展示状态
 * @param explicitStatusBarEnabled 用户是否显式配置了 statusBar.enabled（undefined 表示未显式配置，遵循默认值开启）
 * @param anyTabsStatusBar 是否至少有一个分板块开启了状态栏轮播
 */
export function computeStatusBarEnabled(
  explicitStatusBarEnabled: boolean | undefined,
  anyTabsStatusBar: boolean
): boolean {
  return explicitStatusBarEnabled !== false && anyTabsStatusBar;
}

export {
  getWatchlistFingerprint,
  sanitizeWatchlist,
  sanitizeAlerts,
  applyAlertRuleDelta,
} from "./configSanitize.ts";

/**
 * 板块六项枚举的**唯一真相源**位于 `src/types/index.ts`（`MARKET_SECTIONS as const`）。
 * 本文件只做再导出，让既有调用点（settingsHtml / settingsWebview / backupHelper / test）
 * 保持 `from "../utils/config.ts"` 的导入路径不变。
 *
 * 旧版在 types 与 config 两处各写一份六项枚举，新增板块时漏改其一不会 typecheck 红，
 * 只会让运行时集合漏项（AGENTS.md §5.3 / 体检报告 P3-19）。现收敛为单处声明。
 */
export { MARKET_SECTIONS, MARKET_CLOSING_SECTIONS, GROUP_SORT_MODES } from "../types/index.ts";
export type { MarketSection, MarketClosingSection } from "../types/index.ts";

/** 默认分组名：与 `MARKET_SECTIONS` 同源的展示分组（AGENTS.md §5.3） */
export const SECTION_DEFAULT_GROUP_NAMES: Record<MarketSection, string> = {
  fund: "基金",
  aShare: "A股",
  hkStock: "港股",
  usStock: "美股",
  binance: "加密货币",
  alpha: "Alpha",
};

export const MIGRATION_BINANCE_GROUP_KEY = "migrated_binance_to_crypto_group_v2";

/**
 * 老用户 "Binance" 默认分组平滑迁移为 "加密货币"（一次性幂等执行）
 * 必须通过 `inspect("watchlist")?.globalValue` 读取用户真实持久化配置，
 * 避免 `cfg.get("watchlist")` 将 `package.json` 默认值中的 "加密货币" 深度合并进来导致误判跳过。
 * 仅在用户持久化配置中存在 "Binance" 且不存在 "加密货币" 时执行更名，保留内部所有币种与排序；
 * 尊重用户已有自定义名称，不覆盖任何其他分组；且终生只执行一次，未来用户可自由再次自定义。
 */
export async function migrateLegacyBinanceGroup(context: vscode.ExtensionContext): Promise<boolean> {
  if (context.globalState.get<boolean>(MIGRATION_BINANCE_GROUP_KEY)) {
    return false;
  }

  let migrated = false;
  try {
    const cfg = getConfiguration("marketlens");
    const rawWatchlist = cfg.inspect<Record<string, unknown>>("watchlist")?.globalValue;

    if (rawWatchlist && typeof rawWatchlist === "object" && !Array.isArray(rawWatchlist)) {
      const keys = Object.keys(rawWatchlist);
      if (keys.includes("Binance") && !keys.includes("加密货币")) {
        const newWatchlist: Record<string, unknown> = {};
        for (const k of keys) {
          if (k === "Binance") {
            newWatchlist["加密货币"] = rawWatchlist[k];
          } else {
            newWatchlist[k] = rawWatchlist[k];
          }
        }
        await cfg.update("watchlist", newWatchlist, getGlobalTarget());
        migrated = true;
        logger.info('[Migration] 已将旧版 "Binance" 自选分组平滑迁移为 "加密货币"');
      }
    }
  } catch (err) {
    logger.error("[Migration] 迁移 Binance 分组失败:", err);
  } finally {
    // 锁定迁移标记，保障用户未来自定义改名的自由，绝不再重复干预
    await context.globalState.update(MIGRATION_BINANCE_GROUP_KEY, true);
  }
  return migrated;
}

export const MIGRATION_COLOR_SCHEME_KEY = "migrated_legacy_color_scheme_v1";

/**
 * 老用户涨跌配色平滑兼容（一次性幂等执行）
 * v1.4.3 起将 `marketlens.colorScheme` 默认值由 `greenUpRedDown` 调整为 `redUpGreenDown`。
 * 若检测到老用户（已有历史缓存/迁移标记/自选/预警/持仓配置）且从未显式配置过 `colorScheme`，
 * 为其保留原有的 `"greenUpRedDown"`，避免升级后盘面红绿突然反转；全新安装用户直接使用 `"redUpGreenDown"`。
 */
export async function migrateLegacyColorScheme(context: vscode.ExtensionContext): Promise<boolean> {
  if (context.globalState.get<boolean>(MIGRATION_COLOR_SCHEME_KEY)) {
    return false;
  }

  let migrated = false;
  try {
    const cfg = getConfiguration("marketlens");
    const inspected = cfg.inspect<string>("colorScheme");
    const hasExplicitColorScheme =
      inspected?.globalValue !== undefined ||
      inspected?.workspaceValue !== undefined ||
      inspected?.workspaceFolderValue !== undefined;

    if (!hasExplicitColorScheme) {
      const hasLegacyState =
        Boolean(context.globalState.get(MIGRATION_BINANCE_GROUP_KEY)) ||
        context.globalState.get("marketlens.quoteCache.v1") !== undefined ||
        context.globalState.get("marketlens.groupSortModes") !== undefined ||
        context.globalState.get("marketlens.lastIpoRemindDate") !== undefined ||
        cfg.inspect("watchlist")?.globalValue !== undefined ||
        cfg.inspect("alerts")?.globalValue !== undefined ||
        cfg.inspect("holdings")?.globalValue !== undefined;

      if (hasLegacyState) {
        await cfg.update("colorScheme", "greenUpRedDown", getGlobalTarget());
        migrated = true;
        logger.info('[Migration] 检测到老用户未显式配置 colorScheme，已保留原有 "greenUpRedDown"（绿涨红跌）');
      }
    }
  } catch (err) {
    logger.error("[Migration] 迁移老用户 colorScheme 失败:", err);
  } finally {
    await context.globalState.update(MIGRATION_COLOR_SCHEME_KEY, true);
  }
  return migrated;
}

/** 由 MARKET_SECTIONS 派生的全量默认分组名，禁止手写平行列表 */
export const DEFAULT_GROUP_NAMES: readonly string[] = MARKET_SECTIONS.map((sec) => SECTION_DEFAULT_GROUP_NAMES[sec]);

/**
 * 板块键类型守卫：由 `MARKET_SECTIONS` 派生，调用方据此把磁盘/消息里的自由字符串收窄为板块。
 * 禁止在调用处再手写 `"fund" | "aShare" | …` 的内联联合类型（§5.3 单一真相源）。
 */
export function isMarketSection(value: string): value is MarketSection {
  return (MARKET_SECTIONS as readonly string[]).includes(value);
}

/**
 * 「有休市概念的板块子集」的唯一定义点位于 `src/types/index.ts`（`MARKET_CLOSING_SECTIONS as const`），
 * 由上方再导出对既有调用点保持可见。
 *
 * Binance / Alpha 为 7×24 市场，不存在休市跳过与 `stopOnMarketClosed` 配置项。
 * 其他文件不得再复制一份该子集：休市键的白名单组装、导入落盘守卫、休市判定读取
 * 全部必须回到这里取（AGENTS.md §5.3）。
 */
/** 判定任意板块名是否属于「有休市概念」子集（写入 stopOnMarketClosed 前的强制守卫） */
export function isClosingSection(sec: string): sec is MarketClosingSection {
  return (MARKET_CLOSING_SECTIONS as readonly string[]).includes(sec);
}

/**
 * 内存配置同步：将状态栏开关同步到所有板块
 */
export function applyStatusBarToAllSections(cfg: MarketLensConfig, enabled: boolean): void {
  cfg.statusBar.enabled = enabled;
  for (const section of MARKET_SECTIONS) {
    if (cfg[section]) {
      cfg[section].statusBar = enabled;
    }
  }
}

/**
 * 内存配置同步：将代理地址与端口同步到所有板块
 */
export function applyProxyToAllSections(cfg: MarketLensConfig, proxyUrl: string, port?: number): void {
  if (port !== undefined) {
    cfg.proxyPort = port;
  }
  cfg.proxyUrl = proxyUrl;
  for (const section of MARKET_SECTIONS) {
    if (cfg[section]) {
      cfg[section].proxyUrl = proxyUrl;
    }
  }
}

/**
 * 读取用户显式写入的状态栏总控值（含 package.json 默认值；undefined 表示完全未配置）。
 *
 * 板块级开关无权改写总控：总控是用户显式意图，派生显示一律由
 * `computeStatusBarEnabled(explicit, anyTabs)` 计算，与 `readConfig()` 同源。
 */
export function readExplicitStatusBarEnabled(): boolean | undefined {
  return getConfiguration("marketlens").get<boolean>("statusBar.enabled");
}

/**
 * 内存配置同步：重新计算状态栏聚合总控开关
 *
 * @param explicitStatusBarEnabled 用户显式总控值；不传（或传 undefined）表示按板块聚合判定。
 *   传入 false 时一票否决，与 `readConfig()` / `computeStatusBarEnabled` 使用同一谓词，
 *   杜绝「内存即时态」与「磁盘派生态」在 50ms 配置防抖窗口内给出相反结论
 *   （曾导致用户显式关总控后，板块写入让状态栏短暂闪现）。
 */
export function recomputeStatusBarEnabled(
  cfg: MarketLensConfig,
  explicitStatusBarEnabled?: boolean | undefined
): boolean {
  const anyActive = MARKET_SECTIONS.some((sec) => cfg[sec]?.statusBar !== false);
  const enabled = computeStatusBarEnabled(explicitStatusBarEnabled, anyActive);
  cfg.statusBar.enabled = enabled;
  return enabled;
}

/**
 * 磁盘持久化：将代理端口与地址全量扇出写入 VS Code 全局配置（包括所有板块，彻底杜绝遗漏）
 */
export async function persistProxyToAllSections(
  cfg: vscode.WorkspaceConfiguration,
  proxyUrl: string,
  port?: number
): Promise<void> {
  const target = getGlobalTarget();
  const updates: Thenable<void>[] = [
    cfg.update("proxyUrl", proxyUrl, target),
  ];
  if (port !== undefined && port >= 1 && port <= 65535) {
    updates.push(cfg.update("proxyPort", port, target));
  }
  for (const section of MARKET_SECTIONS) {
    updates.push(cfg.update(`${section}.proxyUrl`, proxyUrl, target));
  }
  await Promise.all(updates);
}

/**
 * 磁盘持久化：将状态栏总控与各板块状态栏全量扇出写入 VS Code 全局配置
 */
export async function persistStatusBarToAllSections(
  cfg: vscode.WorkspaceConfiguration,
  enabled: boolean
): Promise<void> {
  const target = getGlobalTarget();
  const updates: Thenable<void>[] = [
    cfg.update("statusBar.enabled", enabled, target),
  ];
  for (const section of MARKET_SECTIONS) {
    updates.push(cfg.update(`${section}.statusBar`, enabled, target));
  }
  await Promise.all(updates);
}

/**
 * 磁盘持久化：写入单个板块状态栏开关，并按语义联动 statusBar.enabled
 *
 * P2-1：关闭单个板块时绝不把用户显式关闭的总控抬回开启。
 * - `value === true`（用户主动开启板块）：按板块聚合派生，保留「开一个即恢复轮播」的既有体验；
 * - `value === false`（用户关闭板块）：与 `readConfig()` 共用 `computeStatusBarEnabled`，
 *   显式总控 false 一票否决，其余情况才按聚合结果同步磁盘值。
 * 总控值未变化时跳过写盘，避免无谓的配置变更事件与树重建。
 */
export async function persistSectionStatusBarAndRecompute(
  cfg: vscode.WorkspaceConfiguration,
  sectionKey: string,
  value: boolean
): Promise<boolean> {
  const target = getGlobalTarget();
  const explicitMaster = cfg.get<boolean>("statusBar.enabled");
  await cfg.update(sectionKey, value, target);
  const anyActive = MARKET_SECTIONS.some((sec) => {
    return `${sec}.statusBar` === sectionKey
      ? value
      : (cfg.get<boolean>(`${sec}.statusBar`) ?? true);
  });
  const nextMaster = value === true
    ? anyActive
    : computeStatusBarEnabled(explicitMaster, anyActive);
  if (explicitMaster !== nextMaster) {
    await cfg.update("statusBar.enabled", nextMaster, target);
  }
  return nextMaster;
}

/**
 * 判定配置变更事件是否影响后台网络轮询
 * 集中由 MARKET_SECTIONS 派生，自动覆盖全局网络键与全部板块的 enabled / networkMode / proxyUrl / stopOnMarketClosed，杜绝漏项
 */
export function affectsNetworkConfig(e: { affectsConfiguration(section: string): boolean }): boolean {
  if (
    e.affectsConfiguration("marketlens.proxyPort") ||
    e.affectsConfiguration("marketlens.proxyUrl") ||
    e.affectsConfiguration("marketlens.autoRefresh") ||
    e.affectsConfiguration("marketlens.refreshInterval")
  ) {
    return true;
  }
  for (const section of MARKET_SECTIONS) {
    if (
      e.affectsConfiguration(`marketlens.${section}.enabled`) ||
      e.affectsConfiguration(`marketlens.${section}.networkMode`) ||
      e.affectsConfiguration(`marketlens.${section}.proxyUrl`) ||
      e.affectsConfiguration(`marketlens.${section}.stopOnMarketClosed`)
    ) {
      return true;
    }
  }
  return false;
}
