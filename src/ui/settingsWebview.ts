import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { detectAvailablePort, getCachedWorkingPort, resetProxyCache, validateAndNormalizeProxyUrl } from "../services/network.ts";
import { DEFAULT_PROXY_PORT, DEFAULT_PROXY_URL, ProxyUrlValidationError } from "../utils/proxyUrl.ts";
import { getSettingsWebviewHtml } from "./settingsHtml.ts";
import { logger, describeForLog } from "../utils/logger.ts";
import type { MarketItem, WatchlistConfig, GroupSortMode } from "../types/index.ts";
import { resolveItemDisplayName } from "../utils/displayName.ts";
import { normalizeSymbolKey, stripMarketPrefix } from "../utils/symbolIdentity.ts";
import { applyAlertRuleDelta, isDangerousConfigKey, sanitizeWatchlist } from "../utils/configSanitize.ts";
import { mutateAlerts, runExclusiveAlertsWrite } from "../utils/alertsWrite.ts";
import { mutateWatchlist, runExclusiveWatchlistWrite } from "../utils/watchlistWrite.ts";
import {
  readConfig,
  persistProxyToAllSections,
  persistStatusBarToAllSections,
  persistSectionStatusBarAndRecompute,
  MARKET_SECTIONS,
  MARKET_CLOSING_SECTIONS,
  DEFAULT_GROUP_NAMES,
} from "../utils/config.ts";
import { exportSettingsToFile, importSettingsFromFile } from "../utils/backupHelper.ts";
import { isMasked, isBossKeyActive, maskIfNeeded, maskNumbers, showInfoMessage } from "../utils/feedback.ts";

const GLOBAL_CONFIG_KEYS = [
  "proxyPort",
  "proxyUrl",
  "autoRefresh",
  "refreshInterval",
  "maskMode",
  "colorNeutral",
  "colorScheme",
  "statusBar.enabled",
  "statusBar.holdingEnabled",
  "statusBar.holdingInterval",
  "statusBar.carouselInterval",
  "statusBar.inlineMax",
  "statusBar.compact",
  "autoCollapseClosedGroups",
  "alertNotificationMode",
  "alertCooldownMinutes",
  "autoVolatilityAlert",
  "ipoReminder.enabled",
  "ipoReminder.includeAShare",
  "ipoReminder.includeConvertibleBond",
  "ipoReminder.includeHkShare",
  "portfolio.baseCurrency",
  "portfolio.sidebarSummaryEnabled",
] as const;

const COMMON_SECTION_PROPERTIES = [
  "enabled",
  "statusBar",
  "networkMode",
  "proxyUrl",
] as const;

/**
 * 允许由 Webview 设置面板前端发起变更的配置项白名单，严格从 MARKET_SECTIONS 唯一真相源派生。
 *
 * 注意：`alerts` **不得**进入本白名单。预警规则只能由 `updateAlertRule` 按标的增量写入，
 * 整幅镜像回写会让后端快照在防抖窗口内覆盖用户未落盘的编辑（AGENTS.md §5.2）。
 */
export const ALLOWED_CONFIG_KEYS = new Set<string>([
  ...GLOBAL_CONFIG_KEYS,
  ...MARKET_SECTIONS.flatMap((sec) =>
    COMMON_SECTION_PROPERTIES.map((prop) => `${sec}.${prop}`)
  ),
  ...MARKET_CLOSING_SECTIONS.map((sec) => `${sec}.stopOnMarketClosed`),
]);

/**
 * 板块级状态栏开关键集合（同样由 MARKET_SECTIONS 派生）。
 * 消息分发处必须用本集合做成员判定，禁止把各板块的 statusBar 键逐个写进 || 链式条件
 * ——新增板块时链式判定必然漏项（AGENTS.md §5.3）。
 */
export const SECTION_STATUS_BAR_KEYS = new Set<string>(
  MARKET_SECTIONS.map((sec) => `${sec}.statusBar`)
);

/**
 * 数值型配置的 [最小值, 最大值]，与 package.json `configuration.properties` 的
 * minimum/maximum 对齐；非法输入一律「拒绝写入」而不是悄悄替换成默认值，
 * 避免把用户已保存的值改掉。契约测试会拿清单元数据反查本表。
 */
export const NUMERIC_CONFIG_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  proxyPort: [1, 65535],
  refreshInterval: [1000, 300000],
  "statusBar.holdingInterval": [1, 60],
  "statusBar.carouselInterval": [1, 60],
  "statusBar.inlineMax": [1, 5],
  alertCooldownMinutes: [0, 1440],
};

/** 枚举型配置的合法字面量，与 package.json 的 enum 对齐 */
export const ENUM_CONFIG_VALUES: Readonly<Record<string, readonly string[]>> = {
  colorScheme: ["greenUpRedDown", "redUpGreenDown"],
  alertNotificationMode: ["notification", "statusBarOnly", "both"],
  "portfolio.baseCurrency": ["CNY", "USD"],
};

const NETWORK_MODE_VALUES = ["direct", "proxy"] as const;

/** 布尔型配置键，由 MARKET_SECTIONS / MARKET_CLOSING_SECTIONS 派生，新增板块不会漏项 */
export const BOOLEAN_CONFIG_KEYS = new Set<string>([
  "autoRefresh",
  "maskMode",
  "colorNeutral",
  "statusBar.enabled",
  "statusBar.holdingEnabled",
  "statusBar.compact",
  "autoCollapseClosedGroups",
  "autoVolatilityAlert",
  "ipoReminder.enabled",
  "ipoReminder.includeAShare",
  "ipoReminder.includeConvertibleBond",
  "ipoReminder.includeHkShare",
  "portfolio.sidebarSummaryEnabled",
  ...MARKET_SECTIONS.flatMap((sec) => [`${sec}.enabled`, `${sec}.statusBar`]),
  ...MARKET_CLOSING_SECTIONS.map((sec) => `${sec}.stopOnMarketClosed`),
]);

export type CoercedConfigValue =
  | { ok: true; value: string | number | boolean }
  | { ok: false };

/**
 * 设置面板消息值的唯一消毒出口（内存镜像与磁盘写入共用）。
 *
 * 背景：Webview 的 `onDidReceiveMessage` 是 `Event<any>`，前端脚本可发任意 value。
 * 旧实现在 else 兜底分支直接 `cfg.update(key, value)`，只有内存侧 `onDidUpdateSetting`
 * 做过 `Number(value) || 5000` 之类的局部纠偏，形成「内存已消毒、settings.json 仍是
 * `"abc"`」双轨：重启后 `setTimeout(NaN)` 变成 0ms 全速轮询，`"false"` 字符串还会
 * 因为 truthy 让自动刷新关不掉。
 */
export function coerceConfigValue(key: string, raw: unknown): CoercedConfigValue {
  if (!ALLOWED_CONFIG_KEYS.has(key)) return { ok: false };

  const enumValues = ENUM_CONFIG_VALUES[key] ?? (key.endsWith(".networkMode") ? NETWORK_MODE_VALUES : undefined);
  if (enumValues) {
    return typeof raw === "string" && (enumValues as readonly string[]).includes(raw)
      ? { ok: true, value: raw }
      : { ok: false };
  }

  const range = NUMERIC_CONFIG_RANGES[key];
  if (range) {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return { ok: false };
    return { ok: true, value: Math.min(range[1], Math.max(range[0], raw)) };
  }

  if (key === "proxyUrl" || key.endsWith(".proxyUrl")) {
    return typeof raw === "string" ? { ok: true, value: raw } : { ok: false };
  }

  if (BOOLEAN_CONFIG_KEYS.has(key)) {
    return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false };
  }

  // 白名单内出现尚未分类的新键时保守拒绝，并由契约测试立刻判红
  return { ok: false };
}

const ALLOWED_EXTERNAL_HOSTS = new Set(["github.com", "t.me"]);
const ALLOWED_KEYBINDING_QUERIES = new Set([
  "marketlens",
  "marketlens.toggleMask",
  "marketlens.toggleColorNeutral",
]);

/** 外链只允许面板自带按钮的目标主机：Webview 消息可被任意脚本伪造，任意 URL 等于数据外带通道。 */
function isAllowedUrl(urlString: unknown): urlString is string {
  if (typeof urlString !== "string" || urlString.length === 0 || urlString.length > 2048) {
    return false;
  }
  try {
    const parsed = new URL(urlString);
    return (
      parsed.protocol === "https:" &&
      ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/** 警告弹窗统一出口：老板键静默，简洁模式正文打码（与 feedback 的信息出口同口径）。 */
async function showMaskedWarning(
  message: string,
  options?: vscode.MessageOptions,
  ...items: string[]
): Promise<string | undefined> {
  if (isBossKeyActive()) {
    return undefined;
  }
  const text = isMasked() ? maskNumbers(message) : message;
  return options
    ? await vscode.window.showWarningMessage(text, options, ...items)
    : await vscode.window.showWarningMessage(text, ...items);
}

/**
 * 代理地址写入前的规范化：与请求侧 `parseProxy`、备份导入共用 `network.ts` 的同一出口。
 *
 * 空值/非字符串刻意原样返回：板块级 `*.proxyUrl` 留空表示「继承全局代理」，
 * 强行补默认端口会把继承语义变成显式代理。
 */
function normalizeProxyInput(raw: unknown): unknown {
  return typeof raw === "string" && raw.trim() !== "" ? validateAndNormalizeProxyUrl(raw) : raw;
}

/**
 * 设置面板 webview 消息体。
 *
 * 取自宿主签名：`Webview.onDidReceiveMessage` 是 `Event<any>`，其监听器入参本身就是宽类型，
 * 消息字段由前端脚本自由拼装。这里跟随宿主而不是自造一个「字段都受控」的形状——那会给下游
 * 错误的安全暗示；真正的约束在各分支内逐项校验（`ALLOWED_CONFIG_KEYS`、`isAllowedUrl`、
 * `normalizeProxyInput`、`sanitizeAlerts` 等）之后才生效。
 */
type MessageListener = Parameters<vscode.Webview["onDidReceiveMessage"]>[0];
type WebviewMessage = Parameters<MessageListener>[0];

/**
 * 收敛设置面板消息处理器的 rejection。
 *
 * 存在理由：`onDidReceiveMessage` 忽略回调返回值，处理器里 `readConfig()`、`openExternal`
 * 以及各分支外的异常会变成未处理 Promise（AGENTS.md §5.6 异步与生命周期）。
 * 各分支内部原有的 try/catch 只覆盖磁盘写入等局部环节，不能替代这层兜底。
 */
function guardMessageHandler(
  handler: (message: WebviewMessage) => Promise<void>
): (message: WebviewMessage) => void {
  return (message) => {
    handler(message).catch((err) => {
      logger.error("[SettingsWebview] 设置面板消息处理异常，已收敛为日志", err);
    });
  };
}

export class SettingsWebviewPanel {
  public static currentPanel: SettingsWebviewPanel | undefined;
  // 三个静态注入位由 activate() 写入、deactivate() 显式复位为 undefined（AGENTS.md §5.6 异步与生命周期）。
  // `exactOptionalPropertyTypes` 下必须声明成「必需但可为 undefined」，否则复位语句判红。
  public static onDidUpdateSetting: ((key: string, value: unknown) => void) | undefined;
  public static getQuoteCache: (() => Map<string, MarketItem>) | undefined;
  public static globalState: vscode.Memento | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private readonly _version: string;
  private _disposables: vscode.Disposable[] = [];
  // 普通设置写入串行链：与 alerts/watchlist 同理，多条 updateSetting 并发会在 await 处交错，
  // 后落盘的旧值覆盖新值；detectProxy 与 restoreDefaults 的配置写也走同一条链。
  private static settingWriteChain: Promise<void> = Promise.resolve();

  private static enqueueSettingWrite(task: () => Promise<void>): Promise<void> {
    const run = SettingsWebviewPanel.settingWriteChain.catch(() => undefined).then(task);
    // 链本身永不 reject，单次失败不毒化后续写入；失败已在 task 内处理并回滚
    SettingsWebviewPanel.settingWriteChain = run.catch(() => undefined);
    return run;
  }
  // alerts 增量写入串行链：onDidReceiveMessage 不等待上一条 async 处理器完成，
  // 两条快速预警消息会在 await cfg.update 处交错，后读磁盘缺前一条规则导致后写覆盖前写
  public static createOrShow(_extensionUri: vscode.Uri, version?: string) {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (SettingsWebviewPanel.currentPanel) {
      SettingsWebviewPanel.currentPanel._panel.reveal(column);
      SettingsWebviewPanel.currentPanel.sendCurrentSettings();
      return;
    }

    const resolvedVersion =
      version ||
      vscode.extensions.getExtension("devqqqqq.marketlens")?.packageJSON?.version ||
      "";

    const panel = vscode.window.createWebviewPanel(
      "marketlensSettings",
      "MarketLens 设置",
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      }
    );

    SettingsWebviewPanel.currentPanel = new SettingsWebviewPanel(panel, resolvedVersion);
  }

  private static _generateNonce(): string {
    return crypto.randomBytes(16).toString("base64");
  }

  private constructor(panel: vscode.WebviewPanel, version: string = "") {
    this._panel = panel;
    this._version = version;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    // 1. 先注册消息接收器，避免 webview 加载时发出的 getSettings 信号丢失
    this._panel.webview.onDidReceiveMessage(
      guardMessageHandler(async (message) => {
        switch (message.command) {
          case "getSettings":
            this.sendCurrentSettings();
            break;
          case "updateSetting":
            await SettingsWebviewPanel.enqueueSettingWrite(() => this.handleUpdateSetting(message));
            break;
          case "detectProxy": {
            const target =
              typeof message.target === "string" && message.target.length <= 32
                ? message.target
                : "global";
            await SettingsWebviewPanel.enqueueSettingWrite(async () => {
              const port = await detectAvailablePort();
              const url = port ? `http://127.0.0.1:${port}` : null;
              if (port && url) {
                // 与普通设置同序：内存先行、磁盘后落，失败回滚到磁盘现值
                try {
                  SettingsWebviewPanel.onDidUpdateSetting?.("proxyPort", port);
                  SettingsWebviewPanel.onDidUpdateSetting?.("proxyUrl", url);
                } catch (err) {
                  logger.warn("[SettingsWebview] notify proxy update failed", err);
                }
                try {
                  const cfg = vscode.workspace.getConfiguration("marketlens");
                  await persistProxyToAllSections(cfg, url, port);
                } catch (err) {
                  logger.error("[SettingsWebview] detectProxy persist failed", err);
                  this.rollbackSettingToDisk("proxyUrl");
                }
              }
              void Promise.resolve(
                this._panel.webview.postMessage({
                  command: "proxyDetected",
                  target,
                  port,
                  url: isMasked() ? null : url,
                })
              ).catch((err) => {
                logger.debug("[SettingsWebview] postMessage proxyDetected failed", err);
              });
            });
            break;
          }
          case "openKeybindings": {
            const query =
              typeof message.query === "string" && ALLOWED_KEYBINDING_QUERIES.has(message.query)
                ? message.query
                : "marketlens";
            await vscode.commands.executeCommand(
              "workbench.action.openGlobalKeybindings",
              query
            );
            break;
          }
          case "restoreDefaults":
            await SettingsWebviewPanel.restoreDefaults();
            break;
          case "showLogs":
            // 与命令面板入口共用同一脱敏判定：老板键与「简洁展示模式」任一激活都必须拒绝，
            // 只看 readConfig().maskMode 会让老板键态下的日志入口成为漏网之鱼（§5.4 脱敏守卫覆盖面）。
            if (isMasked()) {
              logger.info("简洁展示模式激活期间拒绝打开运行日志（打码守卫已生效）");
              break;
            }
            logger.show();
            break;
          case "addCommonIndices":
            await vscode.commands.executeCommand("marketlens.addCommonIndices");
            SettingsWebviewPanel.syncSettings();
            break;
          case "clearWatchlist":
            await SettingsWebviewPanel.clearWatchlist();
            break;
          case "exportSettings":
            await SettingsWebviewPanel.exportSettings();
            break;
          case "importSettings":
            await SettingsWebviewPanel.importSettings();
            break;
          case "updateAlertRule": {
            // alerts 只能按标的增量写入：以**磁盘现值**为基准合并单个标的，
            // 绝不接受前端整幅镜像回写——那会让后端快照在防抖窗口内覆盖用户未落盘的编辑，
            // 并让同一标的的历史别名键永久并存（AGENTS.md §5.2 配置与状态流）。
            // 读盘→合并→落盘整段走模块级共享串行链 mutateAlerts（M-4：与 watchlistOps 同一条链），
            // 杜绝跨文件并发写盘在 await 处交错互相覆盖。
            try {
              const merged = await mutateAlerts((diskAlerts) => {
                const next = applyAlertRuleDelta(diskAlerts, message.key, message.rule);
                if (!next) {
                  // 预警键即标的身份，属于 §5.4「自选内容不得写入日志」范围：只记不可逆标签
                  logger.warn(`[SettingsWebview] 拒绝非法预警标的键: ${describeForLog(String(message.key))}`);
                  return undefined;
                }
                try {
                  SettingsWebviewPanel.onDidUpdateSetting?.("alerts", next);
                } catch (err) {
                  logger.warn("[SettingsWebview] notify alert delta failed", err);
                }
                return next;
              });
              if (merged) {
                this.sendCurrentSettings();
              }
            } catch (err) {
              logger.warn("[SettingsWebview] alert delta write failed", err);
            }
            break;
          }
          case "clearAllAlerts": {
            if (isMasked()) {
              break;
            }
            const confirm = await showMaskedWarning(
              "确定要清空当前所有自选标的的价格预警规则吗？",
              { modal: true },
              "确认清空",
              "取消"
            );
            if (confirm === "确认清空" && !isMasked()) {
              try {
                // 整表清空走独占写：作废此前/期间排队的增量写，防清空后被旧规则复活
                await runExclusiveAlertsWrite(async () => {
                  try {
                    SettingsWebviewPanel.onDidUpdateSetting?.("alerts", {});
                  } catch (err) {
                    logger.warn("[SettingsWebview] notify clearAllAlerts failed", err);
                  }
                  const cfg = vscode.workspace.getConfiguration("marketlens");
                  await cfg.update("alerts", {}, vscode.ConfigurationTarget.Global);
                });
                this.sendCurrentSettings();
                showInfoMessage("✅ 已清空所有价格预警规则");
              } catch (err) {
                logger.warn("[SettingsWebview] clearAllAlerts write failed", err);
              }
            }
            break;
          }
          case "openExternal":
            if (isAllowedUrl(message.url)) {
              await vscode.env.openExternal(vscode.Uri.parse(message.url));
            } else {
              logger.warn(`拦截到非白名单外部链接请求: ${describeForLog(String(message.url).slice(0, 256))}`);
            }
            break;
          case "updateHolding": {
            if (
              typeof message.group === "string" &&
              message.group.length > 0 &&
              message.group.length <= 200 &&
              typeof message.symbol === "string" &&
              message.symbol.length > 0 &&
              message.symbol.length <= 200
            ) {
              // 组名来自 webview 消息，属外部可控输入：`__proto__` 等危险键会命中原型链（P3-10）。
              if (isDangerousConfigKey(String(message.group))) {
                logger.warn(`[SettingsWebview] 拒绝非法自选分组名: ${describeForLog(String(message.group))}`);
                break;
              }
              // 持仓写入同样走串行「读→改→写」，避免与命令层的 addItem / removeItem / setHolding
              // 并发时用旧快照整幅覆盖（P1-1）。
              try {
                const result = await mutateWatchlist((fresh) => {
                  const grpList = [...(fresh[message.group] || [])];
                  const idx = grpList.findIndex(
                    (x: { symbol?: string } | undefined) =>
                      x &&
                      typeof x.symbol === "string" &&
                      (normalizeSymbolKey(x.symbol) === normalizeSymbolKey(message.symbol) ||
                        x.symbol === message.symbol)
                  );
                  if (idx === -1) return undefined;
                  const updated = { ...grpList[idx]! };
                  if (typeof message.cost === "number" && Number.isFinite(message.cost) && message.cost >= 0) {
                    updated.cost = message.cost;
                  } else {
                    delete updated.cost;
                  }
                  if (typeof message.shares === "number" && Number.isFinite(message.shares) && message.shares > 0) {
                    updated.shares = message.shares;
                  } else {
                    delete updated.shares;
                  }
                  grpList[idx] = updated;
                  return { ...fresh, [message.group]: grpList };
                });
                if (result !== undefined) {
                  this.sendCurrentSettings();
                }
              } catch (err) {
                logger.error("[SettingsWebview] updateHolding write failed", err);
              }
            }
            break;
          }
          case "copyToClipboard":
            if (
              typeof message.text === "string" &&
              message.text.length > 0 &&
              message.text.length <= 4096 &&
              !isMasked()
            ) {
              await vscode.env.clipboard.writeText(message.text);
              // 剪贴板按用户意图写入原文，但回显是被动可见面：脱敏态下必须收敛内容
              showInfoMessage(`📋 已复制到剪贴板: ${maskIfNeeded(String(message.text))}`);
            }
            break;
          case "checkTodayIpo":
            await vscode.commands.executeCommand("marketlens.checkTodayIpo");
            break;
        }
      }),
      null,
      this._disposables
    );

    // 2. 监听 panel 视图可见性状态改变，切回前台时自动重新同步配置
    this._panel.onDidChangeViewState(
      (e) => {
        if (e.webviewPanel.visible) {
          this.sendCurrentSettings();
        }
      },
      null,
      this._disposables
    );

    // 3. 赋值 webview HTML
    this._panel.webview.html = this._getHtmlForWebview();

    // 4. 主动推一次配置（双向握手保障）
    this.sendCurrentSettings();
  }

  /** 普通设置写入（已在串行链内执行）：内存与磁盘消费同一份有效值，落盘失败回滚内存并重同步。 */
  private async handleUpdateSetting(message: WebviewMessage): Promise<void> {
    if (message.key && ALLOWED_CONFIG_KEYS.has(message.key)) {
      // 内存镜像与磁盘写入必须消费同一份已消毒值：否则「内存已纠偏、settings.json
      // 仍是非法值」会在重启后绕过所有运行时消毒（见 coerceConfigValue 注释）。
      const coerced = coerceConfigValue(message.key, message.value);
      if (!coerced.ok) {
        logger.warn(`拦截到类型或取值非法的设置项写入: ${message.key}`);
        return;
      }
      const value = coerced.value;

      // 代理地址的远程不安全协议校验（S-3 / P-1）：远程 https://、socks:// 或带认证的
      // http:// 在规范化出口抛 ProxyUrlValidationError，此处明确拒绝——不更新内存、不落盘，
      // 并提示用户改用本地代理或 HTTP/Mixed 地址，绝不静默降级为明文 HTTP 代理。
      if (message.key === "proxyUrl" || message.key.endsWith(".proxyUrl")) {
        if (typeof value === "string" && value.trim() !== "") {
          try {
            validateAndNormalizeProxyUrl(value);
          } catch (err) {
            if (err instanceof ProxyUrlValidationError) {
              void showMaskedWarning(err.message);
              return;
            }
            throw err;
          }
        }
      }

      // 有效值先算清：内存与磁盘必须消费同一形态（代理规范化后），
      // 旧实现内存收原始输入、磁盘写规范化值，两边长期不一致。
      const cfg = vscode.workspace.getConfiguration("marketlens");
      let effectiveValue: string | number | boolean = value;
      let derivedProxyUrl: string | undefined;
      if (message.key === "proxyUrl") {
        const normalized = normalizeProxyInput(value);
        effectiveValue =
          typeof normalized === "string" && normalized !== "" ? normalized : DEFAULT_PROXY_URL;
      } else if (message.key.endsWith(".proxyUrl")) {
        effectiveValue = normalizeProxyInput(value) as string;
      } else if (message.key === "proxyPort") {
        const port = value as number;
        derivedProxyUrl = `http://127.0.0.1:${port}`;
        try {
          const parsed = new URL(cfg.get<string>("proxyUrl") || DEFAULT_PROXY_URL);
          parsed.port = String(port);
          derivedProxyUrl = parsed.toString().replace(/\/$/, "");
        } catch (err) {
          logger.debug("[SettingsWebview] parse currentUrl failed", err);
        }
      }

      // 1. 立即同步触发内存配置更新（0ms 响应，立即刷新状态栏与看板，无需等待磁盘写入）
      try {
        SettingsWebviewPanel.onDidUpdateSetting?.(message.key, effectiveValue);
        if (derivedProxyUrl !== undefined) {
          SettingsWebviewPanel.onDidUpdateSetting?.("proxyUrl", derivedProxyUrl);
        }
        if (message.key === "colorScheme") {
          // 与磁盘侧一致：切配色方案同时关闭颜色脱敏，内存侧不得漏通知
          SettingsWebviewPanel.onDidUpdateSetting?.("colorNeutral", false);
        }
      } catch (syncErr) {
        logger.error(`即时内存配置更新异常: ${message.key}`, syncErr);
      }

      // 2. 异步持久化配置到 VS Code 配置（磁盘 I/O）
      try {
        if (message.key === "proxyPort") {
          resetProxyCache();
          const port = value as number;
          if (port >= 1 && port <= 65535 && derivedProxyUrl !== undefined) {
            await persistProxyToAllSections(cfg, derivedProxyUrl, port);
            this.sendCurrentSettings();
          }
        } else if (message.key === "proxyUrl") {
          resetProxyCache();
          const pUrl = effectiveValue as string;
          let port = DEFAULT_PROXY_PORT;
          try {
            const u = new URL(pUrl);
            if (u.port) port = parseInt(u.port, 10);
          } catch (err) {
            logger.debug("[SettingsWebview] parse proxyUrl port failed", err);
          }
          await persistProxyToAllSections(cfg, pUrl, port);
          this.sendCurrentSettings();
        } else if (message.key === "statusBar.enabled") {
          const enableAll = value === true;
          await persistStatusBarToAllSections(cfg, enableAll);
          this.sendCurrentSettings();
        } else if (SECTION_STATUS_BAR_KEYS.has(message.key)) {
          await persistSectionStatusBarAndRecompute(cfg, message.key, value === true);
          this.sendCurrentSettings();
        } else if (message.key === "colorScheme") {
          // 顺序写而非 Promise.all：任一失败时已写部分可被回滚逻辑按磁盘现值对齐
          await cfg.update("colorScheme", effectiveValue, vscode.ConfigurationTarget.Global);
          await cfg.update("colorNeutral", false, vscode.ConfigurationTarget.Global);
          this.sendCurrentSettings();
        } else if (message.key.endsWith(".proxyUrl")) {
          // 板块级代理地址与全局代理共用规范化出口，避免「同一次导入后各板块代理形态不一致」
          await cfg.update(message.key, effectiveValue, vscode.ConfigurationTarget.Global);
        } else {
          await cfg.update(message.key, effectiveValue, vscode.ConfigurationTarget.Global);
        }
      } catch (err) {
        logger.error(`更新设置项失败: ${message.key}`, err);
        this.rollbackSettingToDisk(message.key);
      }
    } else {
      logger.warn(`拦截到未知或非法的设置项写入: ${describeForLog(String(message.key).slice(0, 64))}`);
    }
    return;
  }

  /** 落盘失败后把内存镜像拉回磁盘现值，避免内存/磁盘/面板三方不一致到下次重启。 */
  private rollbackSettingToDisk(key: string): void {
    try {
      const cfg = vscode.workspace.getConfiguration("marketlens");
      const notify = (k: string, v: unknown) => {
        try {
          SettingsWebviewPanel.onDidUpdateSetting?.(k, v);
        } catch (err) {
          logger.warn("[SettingsWebview] rollback notify failed", err);
        }
      };
      if (key === "proxyPort" || key === "proxyUrl") {
        notify("proxyUrl", cfg.get<string>("proxyUrl") || DEFAULT_PROXY_URL);
        notify("proxyPort", cfg.get<number>("proxyPort") || DEFAULT_PROXY_PORT);
      } else if (key === "colorScheme") {
        notify("colorScheme", cfg.get<string>("colorScheme"));
        notify("colorNeutral", cfg.get<boolean>("colorNeutral"));
      } else {
        notify(key, cfg.get(key));
      }
    } catch (err) {
      logger.warn("[SettingsWebview] rollback read failed", err);
    }
    this.sendCurrentSettings();
  }

  public static async restoreDefaults(): Promise<boolean> {
    // 守卫下沉（AGENTS.md §5.4）：本方法可由命令面板直达，简洁展示模式与老板键激活时
    // 既不能弹出 modal 确认框（文案自曝插件名），也不能执行破坏性重置。
    if (isMasked()) {
      return false;
    }
    const confirm = await showMaskedWarning(
      "确定要将 MarketLens 恢复为出厂默认设置吗？\n所有自选标的列表将重置为初始预设（基金/A股/港股/美股/加密货币各 5 只 + Alpha 示例 1 只，共 26 个标的），所有价格预警规则与自定义配置也将全部还原。",
      { modal: true },
      "确认恢复",
      "取消"
    );
    if (confirm !== "确认恢复" || isMasked()) {
      return false;
    }

    const cfg = vscode.workspace.getConfiguration("marketlens");
    const keys = ["watchlist", "alerts", ...Array.from(ALLOWED_CONFIG_KEYS)];
    const failedKeys: string[] = [];

    // 1. 先清空磁盘配置（watchlist、alerts 及所有公开配置项），再通知内存层重读；
    //    否则 extension.ts 在 onDidUpdateSetting("restoreDefaults") 中调用 readConfig()
    //    时会读到尚未清空的旧配置，导致状态栏与侧边栏先用旧配置闪现一帧。
    //    顺序逐个写并收集失败：Promise.all 并发清空时任一失败都会留下半套配置且无从知晓。
    await SettingsWebviewPanel.enqueueSettingWrite(async () => {
      // watchlist/alerts 整表重置走双独占写：排队中的增量写一律作废，防恢复后复活旧数据
      await runExclusiveWatchlistWrite(() =>
        runExclusiveAlertsWrite(async () => {
          for (const k of keys) {
            try {
              await cfg.update(k, undefined, vscode.ConfigurationTarget.Global);
            } catch (err) {
              failedKeys.push(k);
              logger.error(`[SettingsWebview] restoreDefaults 清空失败: ${k}`, err);
            }
          }
        })
      );
    });

    // 2. 同步重置内存状态（清空树节点 🔔 图标、冷却记录与排序缓存并按默认配置重绘）
    try {
      SettingsWebviewPanel.onDidUpdateSetting?.("restoreDefaults", true);
    } catch (err) {
      logger.warn("[SettingsWebview] notify restoreDefaults failed", err);
    }

    if (SettingsWebviewPanel.currentPanel) {
      SettingsWebviewPanel.currentPanel.sendCurrentSettings();
    }

    // 触发全局强制刷新全部最新行情
    await vscode.commands.executeCommand("marketlens.refresh");

    if (failedKeys.length > 0) {
      void showMaskedWarning(
        `恢复默认设置未完全成功：${failedKeys.length} 项配置清空失败（${failedKeys.join("、")}），其余已还原。请检查 settings.json 是否可写后重试。`
      );
      return false;
    }
    showInfoMessage("✅ MarketLens 已成功恢复为出厂默认设置（价格预警与自选列表均已还原初始状态）！");
    return true;
  }

  public static async clearWatchlist(): Promise<boolean> {
    // 同 restoreDefaults：命令面板可直达，简洁展示模式与老板键激活时必须静默拒绝（modal 文案自曝插件名，且属破坏性操作）
    if (isMasked()) {
      return false;
    }
    const confirm = await showMaskedWarning(
      "确定要一键清空当前所有自选标的吗？\n清空后自选列表将变为空白（保留板块分类），方便您从零开始自由添加喜欢的资产。\n（注：您后续仍可随时通过【恢复出厂默认设置】重新找回系统预设标的）",
      { modal: true },
      "确认清空",
      "取消"
    );
    if (confirm !== "确认清空" || isMasked()) {
      return false;
    }

    const cfg = vscode.workspace.getConfiguration("marketlens");
    // L-10：组名读取必须走消毒出口——手改 settings.json 混入 `__proto__` 组时，
    // 裸 Object.keys + 赋值会命中原型 setter，导致该组漏清空
    const currentWatchlist = sanitizeWatchlist(cfg.get("watchlist", {}));
    const emptyWatchlist: WatchlistConfig = {};
    for (const group of Object.keys(currentWatchlist)) {
      emptyWatchlist[group] = [];
    }
    // 保留板块分类：六个默认分组名由 MARKET_SECTIONS 派生，禁止在此手写平行列表（§5.3）。
    // 新增板块时只改 config.ts 的 SECTION_DEFAULT_GROUP_NAMES，这里自动跟上。
    for (const group of DEFAULT_GROUP_NAMES) {
      if (!emptyWatchlist[group]) emptyWatchlist[group] = [];
    }

    // 立即同步清空内存列表，状态栏立刻清空并隐藏
    try {
      SettingsWebviewPanel.onDidUpdateSetting?.("watchlist", emptyWatchlist);
    } catch (err) {
      logger.warn("[SettingsWebview] notify clearWatchlist failed", err);
    }

    await SettingsWebviewPanel.enqueueSettingWrite(async () => {
      // 整表清空走独占写：作废排队中的增量写，防清空后旧标的复活
      await runExclusiveWatchlistWrite(async () => {
        await cfg.update("watchlist", emptyWatchlist, vscode.ConfigurationTarget.Global);
      });
    });

    // 触发全局强制刷新
    await vscode.commands.executeCommand("marketlens.refresh");

    showInfoMessage("🗑️ 已成功清空所有自选标的！您可以点击自选栏顶部的加号 [+] 开始添加属于您的标的。");
    return true;
  }

  public static async exportSettings(globalState?: vscode.Memento): Promise<boolean> {
    const config = readConfig();
    const targetState = globalState || SettingsWebviewPanel.globalState;
    const savedSortModes = targetState?.get<Record<string, GroupSortMode>>("marketlens.groupSortModes", {}) || {};
    const version = vscode.extensions.getExtension("devqqqqq.marketlens")?.packageJSON?.version;
    return await exportSettingsToFile(config, savedSortModes, version);
  }

  public static async importSettings(globalState?: vscode.Memento): Promise<boolean> {
    const targetState = globalState || SettingsWebviewPanel.globalState;
    return await importSettingsFromFile({
      globalState: targetState,
      onSuccess: async (backupData) => {
        SettingsWebviewPanel.onDidUpdateSetting?.("importSettings", backupData);
        SettingsWebviewPanel.syncSettings();
        await vscode.commands.executeCommand("marketlens.refresh");
      },
    });
  }

  private _getCurrentSettingsData() {
    const config = readConfig();
    const masked = isMasked();

    // 解析当前生效的统一代理端口与地址（优先尊重用户配置的自定义代理地址）
    const cachedPort = getCachedWorkingPort();
    const effectivePort = masked
      ? DEFAULT_PROXY_PORT
      : config.proxyPort || cachedPort || DEFAULT_PROXY_PORT;
    const proxyUrl = masked
      ? "****"
      : config.proxyUrl || (cachedPort ? `http://127.0.0.1:${cachedPort}` : DEFAULT_PROXY_URL);

    return {
      autoRefresh:              config.autoRefresh,
      refreshInterval:          config.refreshInterval,
      maskMode:                 config.maskMode,
      masked,
      colorNeutral:             config.colorNeutral,
      colorScheme:              config.colorScheme,
      // 总控开关直接采用全局 statusBar.enabled 语义（未显式关闭即为开启）。
      // 此前用五个板块 statusBar 的逻辑与判定，会导致「只关掉 A 股轮播」时总控开关被误显示为关闭。
      statusBarEnabled:         config.statusBar.enabled,
      statusBarCompact:         config.statusBar.compact ?? false,
      statusBarHoldingEnabled:  config.statusBar.holdingEnabled ?? true,
      statusBarHoldingInterval: config.statusBar.holdingInterval ?? 3,
      statusBarCarouselInterval: config.statusBar.carouselInterval ?? 3,
      statusBarInlineMax:       config.statusBar.inlineMax ?? 3,
      autoCollapseClosedGroups: config.autoCollapseClosedGroups ?? true,
      proxyPort:                effectivePort,
      proxyUrl:                 proxyUrl,
      fundEnabled:              config.fund.enabled,
      fundStatusBar:            config.fund.statusBar,
      fundStopOnMarketClosed:   config.fund.stopOnMarketClosed,
      fundNetworkMode:          config.fund.networkMode,
      aShareEnabled:            config.aShare.enabled,
      aShareStatusBar:          config.aShare.statusBar,
      aShareStopOnMarketClosed: config.aShare.stopOnMarketClosed,
      aShareNetworkMode:        config.aShare.networkMode,
      hkStockEnabled:           config.hkStock.enabled,
      hkStockStatusBar:         config.hkStock.statusBar,
      hkStockStopOnMarketClosed: config.hkStock.stopOnMarketClosed,
      hkStockNetworkMode:       config.hkStock.networkMode,
      usStockEnabled:           config.usStock.enabled,
      usStockStatusBar:         config.usStock.statusBar,
      usStockStopOnMarketClosed: config.usStock.stopOnMarketClosed,
      usStockNetworkMode:       config.usStock.networkMode,
      binanceEnabled:           config.binance.enabled,
      binanceStatusBar:         config.binance.statusBar,
      binanceNetworkMode:       config.binance.networkMode,
      alphaEnabled:             config.alpha.enabled,
      alphaStatusBar:           config.alpha.statusBar,
      alphaNetworkMode:         config.alpha.networkMode,
      alerts:                   masked ? {} : config.alerts || {},
      alertNotificationMode:    config.alertNotificationMode,
      alertCooldownMinutes:     config.alertCooldownMinutes,
      autoVolatilityAlert:      config.autoVolatilityAlert ?? true,
      ipoReminderEnabled:       config.ipoReminder?.enabled ?? true,
      ipoReminderIncludeAShare: config.ipoReminder?.includeAShare ?? true,
      ipoReminderIncludeConvertibleBond: config.ipoReminder?.includeConvertibleBond ?? true,
      ipoReminderIncludeHkShare: config.ipoReminder?.includeHkShare ?? true,
      portfolioBaseCurrency:    config.portfolio?.baseCurrency ?? "CNY",
      portfolioSidebarSummaryEnabled: config.portfolio?.sidebarSummaryEnabled ?? true,
      watchlist:                masked ? {} : (() => {
        const rawWatchlist = config.watchlist || {};
        const quoteCache = SettingsWebviewPanel.getQuoteCache?.();
        const resolvedWatchlist: WatchlistConfig = {};

        for (const [grp, items] of Object.entries(rawWatchlist)) {
          resolvedWatchlist[grp] = (items || []).map((it) => {
            if (!it) return it;
            const sym = typeof it === "string" ? it : it.symbol;
            const confName = typeof it === "object" ? it.name : undefined;
            let cached: MarketItem | undefined;
            if (quoteCache && sym) {
              const normKey = normalizeSymbolKey(sym);
              const rawTicker = stripMarketPrefix(sym);
              cached =
                quoteCache.get(normKey) ||
                quoteCache.get(sym) ||
                quoteCache.get(sym.toLowerCase()) ||
                quoteCache.get(rawTicker);
            }
            const finalName = resolveItemDisplayName(confName, sym, cached);
            return typeof it === "object"
              ? { ...it, name: finalName }
              : { symbol: sym, name: finalName, type: cached?.type || "A_SHARE" };
          });
        }
        return resolvedWatchlist;
      })(),
    };
  }

  public sendCurrentSettings(): void {
    if (this._panel && this._panel.webview) {
      const data = this._getCurrentSettingsData();
      void Promise.resolve(this._panel.webview.postMessage({ command: "initSettings", data })).catch((err) => {
        logger.debug("[SettingsWebview] postMessage initSettings failed", err);
      });
    }
  }

  public static syncSettings(): void {
    if (SettingsWebviewPanel.currentPanel) {
      SettingsWebviewPanel.currentPanel.sendCurrentSettings();
    }
  }

  public dispose() {
    SettingsWebviewPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) { x.dispose(); }
    }
  }

  private _getHtmlForWebview(): string {
    const nonce = SettingsWebviewPanel._generateNonce();
    const currentData = this._getCurrentSettingsData();
    return getSettingsWebviewHtml(nonce, this._version, this._panel.webview.cspSource, currentData);
  }
}
