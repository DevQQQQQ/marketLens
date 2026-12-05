// src/utils/backupHelper.ts
import * as vscode from "vscode";
import type { MarketLensConfig, GroupSortMode, WatchConfigItem, PriceAlertItem } from "../types/index.ts";
import { GROUP_SORT_MODES, MARKET_SECTIONS, isClosingSection } from "./config.ts";
import { logger } from "./logger.ts";
import { sanitizeWatchlist, sanitizeAlerts } from "./symbolHelper.ts";
import { validateAndNormalizeProxyUrl, stripProxyCredentials } from "../services/network.ts";
import { isMasked, showInfoMessage } from "./feedback.ts";

/** MarketLens 标准备份数据结构 */
export interface MarketLensBackupData {
  version: string;
  exportedAt: string;
  schemaVersion: number;
  settings: {
    // 导出侧的可选设置来自内存配置（可能未设值），导入侧的归一化把非法类型显式写成
    // `undefined`；`exactOptionalPropertyTypes` 下「省略键」与「存 undefined」是两种类型，
    // 故契约如实允许 undefined（JSON 序列化时 undefined 键自然消失，产物格式不变）。
    autoRefresh?: boolean | undefined;
    refreshInterval?: number | undefined;
    maskMode?: boolean | undefined;
    colorNeutral?: boolean | undefined;
    colorScheme?: "greenUpRedDown" | "redUpGreenDown" | undefined;
    statusBarEnabled?: boolean | undefined;
    statusBarCompact?: boolean | undefined;
    statusBarHoldingEnabled?: boolean | undefined;
    statusBarHoldingInterval?: number | undefined;
    statusBarCarouselInterval?: number | undefined;
    statusBarInlineMax?: number | undefined;
    autoCollapseClosedGroups?: boolean | undefined;
    proxyPort?: number | undefined;
    proxyUrl?: string | undefined;

    fund?: unknown;
    aShare?: unknown;
    hkStock?: unknown;
    usStock?: unknown;
    binance?: unknown;
    alpha?: unknown;

    watchlist?: Record<string, WatchConfigItem[]> | undefined;
    alerts?: Record<string, PriceAlertItem> | undefined;
    alertNotificationMode?: "notification" | "statusBarOnly" | "both" | undefined;
    alertCooldownMinutes?: number | undefined;
    autoVolatilityAlert?: boolean | undefined;
    ipoReminder?: {
      enabled?: boolean | undefined;
      includeAShare?: boolean | undefined;
      includeConvertibleBond?: boolean | undefined;
      includeHkShare?: boolean | undefined;
    } | undefined;
    portfolio?: {
      baseCurrency?: "CNY" | "USD" | undefined;
      sidebarSummaryEnabled?: boolean | undefined;
    } | undefined;
  };
  groupSortModes?: Record<string, GroupSortMode>;
}

export interface ValidationSummary {
  totalSymbols: number;
  groupCount: number;
  alertCount: number;
}

// 备份导入规模上限：正常备份远小于这些量级，超限视为异常/恶意文件，
// 避免超大 JSON 解析与消毒阻塞扩展宿主，或把海量标的写进配置拖垮轮询
export const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_BACKUP_GROUPS = 200;
export const MAX_BACKUP_SYMBOLS = 5000;
export const MAX_BACKUP_ALERTS = 5000;

export interface ValidationResult {
  valid: boolean;
  error?: string;
  data?: MarketLensBackupData;
  summary?: ValidationSummary;
}

/**
 * 将当前配置序列化为标准备份对象
 */
export function generateBackupData(
  config: MarketLensConfig,
  groupSortModes?: Record<string, GroupSortMode>,
  version: string = "1.0.0"
): MarketLensBackupData {
  return {
    version,
    exportedAt: new Date().toISOString(),
    schemaVersion: 1,
    settings: {
      autoRefresh: config.autoRefresh,
      refreshInterval: config.refreshInterval,
      maskMode: config.maskMode,
      colorNeutral: config.colorNeutral,
      colorScheme: config.colorScheme,
      statusBarEnabled: config.statusBar?.enabled ?? true,
      statusBarCompact: config.statusBar?.compact ?? false,
      statusBarHoldingEnabled: config.statusBar?.holdingEnabled ?? true,
      statusBarHoldingInterval: config.statusBar?.holdingInterval ?? 3,
      statusBarCarouselInterval: config.statusBar?.carouselInterval ?? 3,
      statusBarInlineMax: config.statusBar?.inlineMax ?? 3,
      autoCollapseClosedGroups: config.autoCollapseClosedGroups ?? true,
      proxyPort: config.proxyPort,
      proxyUrl: config.proxyUrl ? stripProxyCredentials(config.proxyUrl) : config.proxyUrl,

      fund: config.fund
        ? {
            enabled: config.fund.enabled,
            statusBar: config.fund.statusBar,
            networkMode: config.fund.networkMode,
            proxyUrl: config.fund.proxyUrl ? stripProxyCredentials(config.fund.proxyUrl) : config.fund.proxyUrl,
            stopOnMarketClosed: config.fund.stopOnMarketClosed,
          }
        : undefined,
      aShare: config.aShare
        ? {
            enabled: config.aShare.enabled,
            statusBar: config.aShare.statusBar,
            networkMode: config.aShare.networkMode,
            proxyUrl: config.aShare.proxyUrl ? stripProxyCredentials(config.aShare.proxyUrl) : config.aShare.proxyUrl,
            stopOnMarketClosed: config.aShare.stopOnMarketClosed,
          }
        : undefined,
      hkStock: config.hkStock
        ? {
            enabled: config.hkStock.enabled,
            statusBar: config.hkStock.statusBar,
            networkMode: config.hkStock.networkMode,
            proxyUrl: config.hkStock.proxyUrl ? stripProxyCredentials(config.hkStock.proxyUrl) : config.hkStock.proxyUrl,
            stopOnMarketClosed: config.hkStock.stopOnMarketClosed,
          }
        : undefined,
      usStock: config.usStock
        ? {
            enabled: config.usStock.enabled,
            statusBar: config.usStock.statusBar,
            networkMode: config.usStock.networkMode,
            proxyUrl: config.usStock.proxyUrl ? stripProxyCredentials(config.usStock.proxyUrl) : config.usStock.proxyUrl,
            stopOnMarketClosed: config.usStock.stopOnMarketClosed,
          }
        : undefined,
      binance: config.binance
        ? {
            enabled: config.binance.enabled,
            statusBar: config.binance.statusBar,
            networkMode: config.binance.networkMode,
            proxyUrl: config.binance.proxyUrl ? stripProxyCredentials(config.binance.proxyUrl) : config.binance.proxyUrl,
          }
        : undefined,
      alpha: config.alpha
        ? {
            enabled: config.alpha.enabled,
            statusBar: config.alpha.statusBar,
            networkMode: config.alpha.networkMode,
            proxyUrl: config.alpha.proxyUrl ? stripProxyCredentials(config.alpha.proxyUrl) : config.alpha.proxyUrl,
          }
        : undefined,

      portfolio: config.portfolio
        ? {
            baseCurrency: config.portfolio.baseCurrency,
            sidebarSummaryEnabled: config.portfolio.sidebarSummaryEnabled,
          }
        : undefined,

      watchlist: config.watchlist ? JSON.parse(JSON.stringify(config.watchlist)) : {},
      alerts: config.alerts ? JSON.parse(JSON.stringify(config.alerts)) : {},
      alertNotificationMode: config.alertNotificationMode,
      alertCooldownMinutes: config.alertCooldownMinutes,
      autoVolatilityAlert: config.autoVolatilityAlert ?? true,
      ipoReminder: config.ipoReminder
        ? {
            enabled: config.ipoReminder.enabled,
            includeAShare: config.ipoReminder.includeAShare,
            includeConvertibleBond: config.ipoReminder.includeConvertibleBond,
            includeHkShare: config.ipoReminder.includeHkShare,
          }
        : undefined,
    },
    groupSortModes: groupSortModes ? { ...groupSortModes } : {},
  };
}

/**
 * 校验并清洗备份数据（支持标准结构与直接 settings 平铺结构兼容）
 */
export function validateBackupData(raw: unknown): ValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, error: "备份文件内容必须是非空的 JSON 对象" };
  }

  const rawObj = raw as Record<string, unknown>;

  // 提取 settings 与 groupSortModes：兼容标准包装对象或平铺对象
  let settingsCandidate: Record<string, unknown>;
  let groupSortCandidate: unknown;

  if (rawObj.settings && typeof rawObj.settings === "object" && !Array.isArray(rawObj.settings)) {
    settingsCandidate = rawObj.settings as Record<string, unknown>;
    groupSortCandidate = rawObj.groupSortModes;
  } else {
    settingsCandidate = rawObj;
    groupSortCandidate = rawObj.groupSortModes;
  }

  // 校验 watchlist 结构（若提供，必须是 key -> array 的对象）
  let totalSymbols = 0;
  let groupCount = 0;
  let normalizedWatchlist: Record<string, WatchConfigItem[]> | undefined;

  if (settingsCandidate.watchlist !== undefined) {
    if (
      typeof settingsCandidate.watchlist !== "object" ||
      settingsCandidate.watchlist === null ||
      Array.isArray(settingsCandidate.watchlist)
    ) {
      return { valid: false, error: "watchlist 字段结构非法，必须为分组对象" };
    }

    for (const [group, items] of Object.entries(settingsCandidate.watchlist)) {
      if (!Array.isArray(items)) {
        return { valid: false, error: `分组【${group}】的标的列表必须为数组` };
      }
      groupCount += 1;
    }
    if (groupCount > MAX_BACKUP_GROUPS) {
      return { valid: false, error: `分组数量超出上限（${groupCount} > ${MAX_BACKUP_GROUPS}），疑似异常备份文件` };
    }
    normalizedWatchlist = sanitizeWatchlist(settingsCandidate.watchlist);
    for (const items of Object.values(normalizedWatchlist)) {
      totalSymbols += items.length;
    }
    if (totalSymbols > MAX_BACKUP_SYMBOLS) {
      return { valid: false, error: `自选标的数量超出上限（${totalSymbols} > ${MAX_BACKUP_SYMBOLS}），疑似异常备份文件` };
    }
  }

  // 校验 alerts 结构（若提供，必须是 key -> object 的对象）
  let alertCount = 0;
  let normalizedAlerts: Record<string, PriceAlertItem> | undefined;

  if (settingsCandidate.alerts !== undefined) {
    if (
      typeof settingsCandidate.alerts !== "object" ||
      settingsCandidate.alerts === null ||
      Array.isArray(settingsCandidate.alerts)
    ) {
      return { valid: false, error: "alerts 字段结构非法，必须为预警字典对象" };
    }

    // 与运行时 cfg.get("alerts") 消费路径共用唯一消毒出口。
    // 旧的手写归一化只判 typeof === "number"，会把 NaN / Infinity / 负阈值原样写回，
    // 且未过滤 __proto__ 等危险键；导入后 AlertManager 拿非有限阈值比较会永久静默。
    // Object.fromEntries 把 sanitizeAlerts 的 null 原型对象收敛回普通对象，保持备份结构一致。
    const sanitized = sanitizeAlerts(settingsCandidate.alerts);
    normalizedAlerts = Object.fromEntries(Object.entries(sanitized)) as Record<string, PriceAlertItem>;
    alertCount = Object.keys(normalizedAlerts).length;
    if (alertCount > MAX_BACKUP_ALERTS) {
      return { valid: false, error: `预警规则数量超出上限（${alertCount} > ${MAX_BACKUP_ALERTS}），疑似异常备份文件` };
    }
  }

  // 校验 groupSortModes 结构
  // 备份 JSON 是外部可控输入：排序模式必须按 GROUP_SORT_MODES 白名单收敛，
  // 不能 `as GroupSortMode` 盲转——非法值会一路进 globalState 并让排序分支静默走空。
  const normalizedGroupSortModes: Record<string, GroupSortMode> = {};
  if (groupSortCandidate && typeof groupSortCandidate === "object" && !Array.isArray(groupSortCandidate)) {
    for (const [grp, mode] of Object.entries(groupSortCandidate)) {
      if (typeof mode === "string" && (GROUP_SORT_MODES as readonly string[]).includes(mode)) {
        normalizedGroupSortModes[grp] = mode as GroupSortMode;
      }
    }
  }

  const normalizedData: MarketLensBackupData = {
    version: typeof rawObj.version === "string" ? rawObj.version : "1.0.0",
    exportedAt: typeof rawObj.exportedAt === "string" ? rawObj.exportedAt : new Date().toISOString(),
    schemaVersion: 1,
    settings: {
      autoRefresh: typeof settingsCandidate.autoRefresh === "boolean" ? settingsCandidate.autoRefresh : undefined,
      refreshInterval:
        typeof settingsCandidate.refreshInterval === "number" && Number.isFinite(settingsCandidate.refreshInterval)
          ? Math.min(300000, Math.max(1000, Math.round(settingsCandidate.refreshInterval)))
          : undefined,
      maskMode: typeof settingsCandidate.maskMode === "boolean" ? settingsCandidate.maskMode : undefined,
      colorNeutral: typeof settingsCandidate.colorNeutral === "boolean" ? settingsCandidate.colorNeutral : undefined,
      colorScheme: settingsCandidate.colorScheme === "redUpGreenDown" ? "redUpGreenDown" : settingsCandidate.colorScheme === "greenUpRedDown" ? "greenUpRedDown" : undefined,
      statusBarEnabled: typeof settingsCandidate.statusBarEnabled === "boolean" ? settingsCandidate.statusBarEnabled : undefined,
      statusBarCompact: typeof settingsCandidate.statusBarCompact === "boolean" ? settingsCandidate.statusBarCompact : undefined,
      statusBarHoldingEnabled: typeof settingsCandidate.statusBarHoldingEnabled === "boolean" ? settingsCandidate.statusBarHoldingEnabled : undefined,
      statusBarHoldingInterval:
        typeof settingsCandidate.statusBarHoldingInterval === "number" &&
        Number.isFinite(settingsCandidate.statusBarHoldingInterval)
          ? Math.min(60, Math.max(1, Math.round(settingsCandidate.statusBarHoldingInterval)))
          : undefined,
      statusBarCarouselInterval:
        typeof settingsCandidate.statusBarCarouselInterval === "number" &&
        Number.isFinite(settingsCandidate.statusBarCarouselInterval)
          ? Math.min(60, Math.max(1, Math.round(settingsCandidate.statusBarCarouselInterval)))
          : undefined,
      statusBarInlineMax:
        typeof settingsCandidate.statusBarInlineMax === "number" &&
        Number.isFinite(settingsCandidate.statusBarInlineMax)
          ? Math.min(5, Math.max(1, Math.round(settingsCandidate.statusBarInlineMax)))
          : undefined,
      autoCollapseClosedGroups: typeof settingsCandidate.autoCollapseClosedGroups === "boolean" ? settingsCandidate.autoCollapseClosedGroups : undefined,
      proxyPort:
        typeof settingsCandidate.proxyPort === "number" && Number.isFinite(settingsCandidate.proxyPort)
          ? Math.min(65535, Math.max(1, Math.round(settingsCandidate.proxyPort)))
          : undefined,
      // 备份里的代理地址与设置面板、请求侧共用同一规范化出口：
      // socks5://、纯端口、https:// 等异形输入不能原样写回公开契约键。
      proxyUrl:
        typeof settingsCandidate.proxyUrl === "string" && settingsCandidate.proxyUrl.trim() !== ""
          ? validateAndNormalizeProxyUrl(settingsCandidate.proxyUrl)
          : undefined,

      fund: settingsCandidate.fund,
      aShare: settingsCandidate.aShare,
      hkStock: settingsCandidate.hkStock,
      usStock: settingsCandidate.usStock,
      binance: settingsCandidate.binance,
      alpha: settingsCandidate.alpha,

      watchlist: normalizedWatchlist,
      alerts: normalizedAlerts,
      alertNotificationMode:
        typeof settingsCandidate.alertNotificationMode === "string" &&
        ["notification", "statusBarOnly", "both"].includes(settingsCandidate.alertNotificationMode)
          ? (settingsCandidate.alertNotificationMode as "notification" | "statusBarOnly" | "both")
          : undefined,
      alertCooldownMinutes:
        typeof settingsCandidate.alertCooldownMinutes === "number" && Number.isFinite(settingsCandidate.alertCooldownMinutes)
          ? Math.min(1440, Math.max(1, Math.round(settingsCandidate.alertCooldownMinutes)))
          : undefined,
      autoVolatilityAlert: typeof settingsCandidate.autoVolatilityAlert === "boolean" ? settingsCandidate.autoVolatilityAlert : undefined,
      ipoReminder:
        settingsCandidate.ipoReminder && typeof settingsCandidate.ipoReminder === "object"
          ? {
              enabled:
                typeof (settingsCandidate.ipoReminder as Record<string, unknown>).enabled === "boolean"
                  ? ((settingsCandidate.ipoReminder as Record<string, unknown>).enabled as boolean)
                  : undefined,
              includeAShare:
                typeof (settingsCandidate.ipoReminder as Record<string, unknown>).includeAShare === "boolean"
                  ? ((settingsCandidate.ipoReminder as Record<string, unknown>).includeAShare as boolean)
                  : undefined,
              includeConvertibleBond:
                typeof (settingsCandidate.ipoReminder as Record<string, unknown>).includeConvertibleBond === "boolean"
                  ? ((settingsCandidate.ipoReminder as Record<string, unknown>).includeConvertibleBond as boolean)
                  : undefined,
              includeHkShare:
                typeof (settingsCandidate.ipoReminder as Record<string, unknown>).includeHkShare === "boolean"
                  ? ((settingsCandidate.ipoReminder as Record<string, unknown>).includeHkShare as boolean)
                  : undefined,
            }
          : undefined,
      portfolio:
        settingsCandidate.portfolio && typeof settingsCandidate.portfolio === "object"
          ? {
              baseCurrency:
                (settingsCandidate.portfolio as Record<string, unknown>).baseCurrency === "USD"
                  ? "USD"
                  : (settingsCandidate.portfolio as Record<string, unknown>).baseCurrency === "CNY"
                  ? "CNY"
                  : undefined,
              sidebarSummaryEnabled:
                typeof (settingsCandidate.portfolio as Record<string, unknown>).sidebarSummaryEnabled === "boolean"
                  ? ((settingsCandidate.portfolio as Record<string, unknown>).sidebarSummaryEnabled as boolean)
                  : undefined,
            }
          : undefined,
    },
    groupSortModes: normalizedGroupSortModes,
  };

  return {
    valid: true,
    data: normalizedData,
    summary: {
      totalSymbols,
      groupCount,
      alertCount,
    },
  };
}

/**
 * 弹出文件保存对话框，将当前配置导出到本地 JSON 文件
 */
export async function exportSettingsToFile(
  config: MarketLensConfig,
  groupSortModes?: Record<string, GroupSortMode>,
  version?: string
): Promise<boolean> {
  // 守卫下沉（AGENTS.md §5.4）：备份文件是含真实自选、成本价与预警阈值的明文 JSON，
  // 且 showSaveDialog 属系统对话框——任一脱敏态激活时都必须完全静默，连对话框与回执都不出现。
  // 与 showLogs / 总账浮窗共用 isMasked() 同一谓词：只判老板键会让「简洁展示模式」下
  // 仍能导出明文持仓成本、数量与代理凭据。
  if (isMasked()) {
    return false;
  }
  try {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const defaultFileName = `marketlens-backup-${dateStr}.json`;

    const targetUri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(defaultFileName),
      filters: {
        "JSON Files": ["json"],
      },
      title: "导出 MarketLens 配置备份",
    });

    if (!targetUri) {
      return false; // 用户取消
    }

    const backupData = generateBackupData(config, groupSortModes, version);
    const jsonContent = JSON.stringify(backupData, null, 2);
    const buffer = Buffer.from(jsonContent, "utf-8");

    await vscode.workspace.fs.writeFile(targetUri, buffer);

    const totalSymbols = Object.values(backupData.settings.watchlist || {}).reduce(
      (acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0),
      0
    );
    const alertCount = Object.keys(backupData.settings.alerts || {}).length;

    showInfoMessage(
      `✅ MarketLens 配置已成功导出至：${targetUri.fsPath}（包含 ${totalSymbols} 只标的，${alertCount} 条预警规则）`
    );
    return true;
  } catch (err: unknown) {
    logger.error("导出配置文件异常", err);
    void vscode.window.showErrorMessage(`导出配置失败: ${(err as Error)?.message || String(err)}`);
    return false;
  }
}

/**
 * 弹出文件选择对话框，从本地 JSON 文件导入配置
 */
export async function importSettingsFromFile(options: {
  onSuccess?: (backupData: MarketLensBackupData) => Promise<void> | void;
  globalState?: vscode.Memento | undefined;
}): Promise<boolean> {
  // 同 exportSettingsToFile：导入流程会弹出明文备份内容与标的数量，任一脱敏态激活时静默拒绝。
  if (isMasked()) {
    return false;
  }
  try {
    const fileUris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: {
        "JSON Files": ["json"],
      },
      title: "选择 MarketLens 配置备份文件 (.json)",
    });

    if (!fileUris || fileUris.length === 0) {
      return false; // 用户取消
    }

    const uri = fileUris[0];
    let rawText = "";
    try {
      const fileBytes = await vscode.workspace.fs.readFile(uri);
      if (fileBytes.byteLength > MAX_BACKUP_FILE_BYTES) {
        void vscode.window.showErrorMessage(
          `导入失败：备份文件过大（${(fileBytes.byteLength / 1024 / 1024).toFixed(1)} MB，上限 ${MAX_BACKUP_FILE_BYTES / 1024 / 1024} MB），请确认选择的是 MarketLens 导出的 JSON 备份。`
        );
        return false;
      }
      rawText = Buffer.from(fileBytes).toString("utf-8");
    } catch (readErr: unknown) {
      void vscode.window.showErrorMessage(`读取备份文件失败: ${(readErr as Error)?.message || String(readErr)}`);
      return false;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      void vscode.window.showErrorMessage("导入失败：所选文件不是合法的 JSON 格式。");
      return false;
    }

    const validation = validateBackupData(parsed);
    if (!validation.valid || !validation.data) {
      void vscode.window.showErrorMessage(`导入失败：${validation.error || "文件数据结构不符合 MarketLens 备份格式"}`);
      return false;
    }

    const { data, summary } = validation;
    const symCount = summary?.totalSymbols ?? 0;
    const alertCount = summary?.alertCount ?? 0;

    const confirm = await vscode.window.showWarningMessage(
      `检测到有效的 MarketLens 备份配置：\n- 自选标的：共 ${symCount} 只\n- 价格预警：共 ${alertCount} 条\n\n是否确认导入？导入后将覆盖当前自选列表及对应设置。`,
      { modal: true },
      "确认导入",
      "取消"
    );

    if (confirm !== "确认导入") {
      return false;
    }

    // 写入 VS Code 配置
    const cfg = vscode.workspace.getConfiguration("marketlens");
    const target = vscode.ConfigurationTarget.Global;

    // 1. 核心 watchlist 与 alerts
    if (data.settings.watchlist !== undefined) {
      await cfg.update("watchlist", data.settings.watchlist, target);
    }
    if (data.settings.alerts !== undefined) {
      await cfg.update("alerts", data.settings.alerts, target);
    }

    // 2. 全局通用设置
    if (data.settings.autoRefresh !== undefined) {
      await cfg.update("autoRefresh", data.settings.autoRefresh, target);
    }
    if (data.settings.refreshInterval !== undefined) {
      await cfg.update("refreshInterval", data.settings.refreshInterval, target);
    }
    if (data.settings.maskMode !== undefined) {
      await cfg.update("maskMode", data.settings.maskMode, target);
    }
    if (data.settings.colorNeutral !== undefined) {
      await cfg.update("colorNeutral", data.settings.colorNeutral, target);
    }
    if (data.settings.colorScheme !== undefined) {
      await cfg.update("colorScheme", data.settings.colorScheme, target);
    }
    if (data.settings.statusBarEnabled !== undefined) {
      await cfg.update("statusBar.enabled", data.settings.statusBarEnabled, target);
    }
    if (data.settings.statusBarCompact !== undefined) {
      await cfg.update("statusBar.compact", data.settings.statusBarCompact, target);
    }
    if (data.settings.statusBarHoldingEnabled !== undefined) {
      await cfg.update("statusBar.holdingEnabled", data.settings.statusBarHoldingEnabled, target);
    }
    if (data.settings.statusBarHoldingInterval !== undefined) {
      await cfg.update("statusBar.holdingInterval", data.settings.statusBarHoldingInterval, target);
    }
    if (data.settings.statusBarCarouselInterval !== undefined) {
      await cfg.update("statusBar.carouselInterval", data.settings.statusBarCarouselInterval, target);
    }
    if (data.settings.statusBarInlineMax !== undefined) {
      await cfg.update("statusBar.inlineMax", data.settings.statusBarInlineMax, target);
    }
    if (data.settings.autoCollapseClosedGroups !== undefined) {
      await cfg.update("autoCollapseClosedGroups", data.settings.autoCollapseClosedGroups, target);
    }
    if (data.settings.portfolio?.baseCurrency !== undefined) {
      await cfg.update("portfolio.baseCurrency", data.settings.portfolio.baseCurrency, target);
    }
    if (data.settings.portfolio?.sidebarSummaryEnabled !== undefined) {
      await cfg.update("portfolio.sidebarSummaryEnabled", data.settings.portfolio.sidebarSummaryEnabled, target);
    }
    if (data.settings.alertNotificationMode !== undefined) {
      await cfg.update("alertNotificationMode", data.settings.alertNotificationMode, target);
    }
    if (data.settings.alertCooldownMinutes !== undefined) {
      await cfg.update("alertCooldownMinutes", data.settings.alertCooldownMinutes, target);
    }
    if (data.settings.autoVolatilityAlert !== undefined) {
      await cfg.update("autoVolatilityAlert", data.settings.autoVolatilityAlert, target);
    }
    if (data.settings.ipoReminder?.enabled !== undefined) {
      await cfg.update("ipoReminder.enabled", data.settings.ipoReminder.enabled, target);
    }
    if (data.settings.ipoReminder?.includeAShare !== undefined) {
      await cfg.update("ipoReminder.includeAShare", data.settings.ipoReminder.includeAShare, target);
    }
    if (data.settings.ipoReminder?.includeConvertibleBond !== undefined) {
      await cfg.update("ipoReminder.includeConvertibleBond", data.settings.ipoReminder.includeConvertibleBond, target);
    }
    if (data.settings.ipoReminder?.includeHkShare !== undefined) {
      await cfg.update("ipoReminder.includeHkShare", data.settings.ipoReminder.includeHkShare, target);
    }
    if (data.settings.proxyPort !== undefined) {
      await cfg.update("proxyPort", data.settings.proxyPort, target);
    }
    if (data.settings.proxyUrl !== undefined) {
      await cfg.update("proxyUrl", data.settings.proxyUrl, target);
    }

    // 3. 各市场板块独立配置
    //    导入文件是外部可控 JSON，写入公开契约前必须逐键验型；且 `stopOnMarketClosed`
    //    只能落在有休市概念的板块上，否则会把设置面板上永远不可见的野键写进 settings.json
    //    （AGENTS.md §5.1 公开契约 / §5.5 休市判定）。
    for (const sec of MARKET_SECTIONS) {
      const rawSecConfig = (data.settings as Record<string, unknown>)[sec];
      if (rawSecConfig && typeof rawSecConfig === "object") {
        const secConfig = rawSecConfig as Record<string, unknown>;
        if (typeof secConfig.enabled === "boolean") {
          await cfg.update(`${sec}.enabled`, secConfig.enabled, target);
        }
        if (typeof secConfig.statusBar === "boolean") {
          await cfg.update(`${sec}.statusBar`, secConfig.statusBar, target);
        }
        if (secConfig.networkMode === "proxy" || secConfig.networkMode === "direct") {
          await cfg.update(`${sec}.networkMode`, secConfig.networkMode, target);
        }
        if (typeof secConfig.proxyUrl === "string") {
          // 留空表示「继承全局代理」，必须原样保留；非空则与全局代理走同一规范化出口
          await cfg.update(
            `${sec}.proxyUrl`,
            secConfig.proxyUrl.trim() === "" ? "" : validateAndNormalizeProxyUrl(secConfig.proxyUrl),
            target
          );
        }
        if (typeof secConfig.stopOnMarketClosed === "boolean" && isClosingSection(sec)) {
          await cfg.update(`${sec}.stopOnMarketClosed`, secConfig.stopOnMarketClosed, target);
        }
      }
    }

    // 4. 分组排序模式 (globalState)
    if (data.groupSortModes && options.globalState) {
      await options.globalState.update("marketlens.groupSortModes", data.groupSortModes);
    }

    // 5. 触发成功回调（界面刷新等）
    // 写盘已完成，此阶段失败不应误导用户认为配置未导入
    if (options.onSuccess) {
      try {
        await options.onSuccess(data);
      } catch (refreshErr: unknown) {
        logger.error("配置已导入，但界面刷新阶段异常", refreshErr);
        void vscode.window.showWarningMessage(
          `配置已导入成功，但界面刷新失败：${(refreshErr as Error)?.message || String(refreshErr)}。请尝试执行 MarketLens: Refresh 命令手动刷新。`
        );
        return true;
      }
    }

    showInfoMessage(
      `🎉 MarketLens 配置导入成功！已成功恢复 ${symCount} 只自选标的与 ${alertCount} 条预警规则。`
    );
    return true;
  } catch (err: unknown) {
    logger.error("导入配置文件异常", err);
    void vscode.window.showErrorMessage(`导入配置失败: ${(err as Error)?.message || String(err)}`);
    return false;
  }
}
