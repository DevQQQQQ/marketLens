// src/extension.ts
import * as vscode from "vscode";
import { MarketManager } from "./services/marketManager.ts";
import { WatchlistProvider } from "./ui/watchlistProvider.ts";
import { AlertHistoryProvider } from "./ui/alertHistoryProvider.ts";
import { StatusBar } from "./ui/statusBar.ts";
import { logger } from "./utils/logger.ts";
import { isDisplayMasked, shouldAutoExitBossKey } from "./utils/maskState.ts";
import { setMaskSnapshotSource } from "./utils/feedback.ts";
import { resetProxyCache, validateAndNormalizeProxyUrl } from "./services/network.ts";
import { DEFAULT_PROXY_PORT, DEFAULT_PROXY_URL, ProxyUrlValidationError } from "./utils/proxyUrl.ts";
import {
  readConfig,
  getWatchlistFingerprint,
  getWatchlistContentFingerprint,
  applyProxyToAllSections,
  applyStatusBarToAllSections,
  recomputeStatusBarEnabled,
  readExplicitStatusBarEnabled,
  affectsNetworkConfig,
  isMarketSection,
  sanitizeAlerts,
  sanitizeWatchlist,
  migrateLegacyBinanceGroup,
  migrateLegacyColorScheme,
  GROUP_SORT_MODES,
} from "./utils/config.ts";
import { RefreshScheduler } from "./scheduler.ts";
import { fetchLiveFxRates } from "./services/fxRateService.ts";
import { WatchlistOps } from "./watchlistOps.ts";
import { registerCommands } from "./commands/index.ts";
import { SettingsWebviewPanel } from "./ui/settingsWebview.ts";
import { MarketPanoramaWebviewPanel } from "./ui/panoramaWebview.ts";
import { checkAndTriggerIpoReminder, resetIpoCache } from "./services/ipoService.ts";

// ── 模块级句柄：让 deactivate() 可以显式清理，防止热重载内存泄漏 ──
let _scheduler: RefreshScheduler | undefined;
let _statusBar: StatusBar | undefined;
let _configDebounceTimer: NodeJS.Timeout | undefined;

/**
 * 收敛「不需要等待结果、但绝不能漏掉 rejection」的持久化调用。
 *
 * `void thenable` 只是丢弃返回值；globalState/cfg.update 在宿主关闭或磁盘写入失败时
 * 仍会 reject，未处理 Promise 会污染扩展宿主日志（AGENTS.md §5.6 异步与生命周期）。
 */
function fireAndForgetPersist(label: string, task: PromiseLike<unknown>): void {
  void Promise.resolve(task).catch((err) => {
    logger.warn(`${label}落盘失败`, err);
  });
}

function closeSensitiveSurfaces(): void {
  SettingsWebviewPanel.currentPanel?.dispose();
  MarketPanoramaWebviewPanel.currentPanel?.dispose();
  void Promise.resolve(vscode.commands.executeCommand("workbench.action.closeQuickOpen")).catch(() => undefined);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  logger.init(context);
  logger.info("MarketLens 正在激活...");

  // 老用户平滑迁移：fire-and-forget，不阻塞冷启动（activationEvents 是 onStartupFinished，
  // 迁移不影响后续初始化链，仅写 globalState 一次）
  fireAndForgetPersist("Binance 分组迁移", migrateLegacyBinanceGroup(context));
  fireAndForgetPersist("配色迁移", migrateLegacyColorScheme(context));

  let config = readConfig();

  const marketManager = new MarketManager();
  const treeProvider  = new WatchlistProvider(config.maskMode, config.colorNeutral, config.colorScheme);
  treeProvider.setAutoCollapseClosedGroups(config.autoCollapseClosedGroups ?? true);
  const statusBar     = new StatusBar({
    maskMode:     config.maskMode,
    colorNeutral: config.colorNeutral,
    colorScheme:  config.colorScheme,
  });
  if (config.statusBar?.enabled === false) {
    statusBar.hide();
  }
  statusBar.setCompact(config.statusBar?.compact ?? false);

  // 绑定到模块级变量，使 deactivate() 可以显式清理
  _statusBar = statusBar;

  // 脱敏状态唯一来源注入给回显统一出口：feedback.ts 与命令层必须读到同一份
  // bossKey / maskMode，否则会出现「守卫判定一套、回显判定另一套」。
  setMaskSnapshotSource(() => ({
    bossKeyActive: statusBar.isBossKeyActive(),
    maskMode: statusBar.isMaskModeActive(),
  }));

  const treeView = vscode.window.createTreeView("marketlens.watchlist", {
    treeDataProvider: treeProvider,
    dragAndDropController: treeProvider,
    showCollapseAll: true,
    canSelectMany: true,
  });

  const scheduler = new RefreshScheduler({
    marketManager,
    treeProvider,
    statusBar,
    treeView,
    globalState: context.globalState,
    fxRateFetcher: fetchLiveFxRates,
  });
  _scheduler = scheduler;
  const alertHistoryProvider = new AlertHistoryProvider(() =>
    scheduler.alertManager.getTodayAlertHistory()
  );
  const alertHistoryView = vscode.window.createTreeView("marketlens.alertHistory", {
    treeDataProvider: alertHistoryProvider,
  });
  scheduler.alertManager.onHistoryChangeCallback = () => {
    alertHistoryProvider.refresh();
  };
  SettingsWebviewPanel.getQuoteCache = () => scheduler.quoteCache;
  SettingsWebviewPanel.globalState = context.globalState;

  const watchlistOps = new WatchlistOps({
    quoteCache: scheduler.quoteCache,
    rebuildTree: (customWatchlist) => scheduler.rebuildTree(customWatchlist),
    treeProvider,
    refresh: (forceAll, customWatchlist) => scheduler.refresh(forceAll, customWatchlist),
    fetchAndCacheSymbols: (items) => scheduler.fetchAndCacheSymbols(items),
  });

  // 恢复持久化的各分组排序模式并监听变更
  // L-11：globalState 残留值必须过 GROUP_SORT_MODES 白名单（与备份导入侧 backupHelper 同口径）
  const savedSortModes = context.globalState.get<Record<string, import("./types").GroupSortMode>>(
    "marketlens.groupSortModes",
    {}
  ) ?? {};
  const validatedSortModes: Record<string, import("./types").GroupSortMode> = {};
  const safeSavedSortModes = savedSortModes && typeof savedSortModes === "object" && !Array.isArray(savedSortModes) ? savedSortModes : {};
  for (const [group, mode] of Object.entries(safeSavedSortModes)) {
    if ((GROUP_SORT_MODES as readonly string[]).includes(mode)) {
      validatedSortModes[group] = mode;
    }
  }
  treeProvider.setAllGroupSortModes(validatedSortModes);
  treeProvider.onGroupSortModeChangeCallback = async () => {
    try {
      await context.globalState.update("marketlens.groupSortModes", treeProvider.getAllGroupSortModes());
    } catch (err) {
      logger.warn("分组排序模式落盘失败", err);
    }
  };

  // 绑定拖拽排序回调（支持多选原子批量重排）
  treeProvider.onBatchReorderCallback = (items, targetGroup, targetSymbol) =>
    watchlistOps.handleBatchReorder(items, targetGroup, targetSymbol);

  // 恢复持久化的离线行情快照，实现冷启动 0 毫秒展示（无需等待首次网络请求返回）
  scheduler.restoreQuoteCache();
  scheduler.rebuildTree();
  scheduler.updateStatusBar();

  // 当用户展开侧边栏视图时，开启一次新的折叠会话（让休市分组回到默认折叠，
  // 避免 VS Code 恢复用户上一次的手动展开状态），并立即唤醒刷新一次保证最新数据
  context.subscriptions.push(
    treeView.onDidChangeVisibility((e) => {
      if (!e.visible) {
        return;
      }

      // 用户主动打开看板 = 明确要查看行情，此处作为专注模式（老板键）的自然出口：
      // 老板键状态仅存内存且原本只由 Alt+M 复位，若不在此解除，bossKeyActive 会
      // 一票否决 maskMode，导致「切换简洁展示模式 (Alt+K)」静默失效——界面永久停留在
      // 脱敏态且无任何提示。判据以 statusBar 为准（其 bossKeyActive 先于 treeProvider 更新）。
      if (shouldAutoExitBossKey(e.visible, statusBar.isBossKeyActive())) {
        statusBar.toggleBossKey(false);
        treeProvider.setBossKey(false);
        alertHistoryProvider.refresh();
        logger.info("检测到用户重新打开自选看板，已自动退出专注模式");
      }

      treeProvider.beginCollapseSession();
      void scheduler.refresh(true).catch((err) => {
        logger.error("自选看板可见性触发的强制刷新异常", err);
      });
    })
  );

  // 注册所有命令
  registerCommands(context, {
    scheduler,
    watchlistOps,
    statusBar,
    treeProvider,
    alertHistoryProvider,
  });

  // 监听 Webview 设置面板即时操作（0延迟同步更新内存，无需等待异步磁盘 I/O）
  SettingsWebviewPanel.onDidUpdateSetting = (key: string, value: unknown) => {
    if (key === "restoreDefaults") {
      config = readConfig();
      config.alerts = {};
      scheduler.alertManager.resetCooldown();
      treeProvider.setAlerts({});
      treeProvider.setAllGroupSortModes({});
      fireAndForgetPersist("分组排序复位", context.globalState.update("marketlens.groupSortModes", {}));
      scheduler.updateStatusBar(config);
      scheduler.rebuildTree(undefined, config);
      SettingsWebviewPanel.syncSettings();
      return;
    }

    if (key === "importSettings") {
      config = readConfig();
      treeProvider.setAlerts(config.alerts || {});
      if (value && typeof value === "object" && "groupSortModes" in value) {
        const modes = (value as { groupSortModes?: Record<string, import("./types").GroupSortMode> }).groupSortModes;
        if (modes) {
          treeProvider.setAllGroupSortModes(modes);
        }
      }
      scheduler.updateStatusBar(config);
      scheduler.rebuildTree(config.watchlist, config);
      SettingsWebviewPanel.syncSettings();
      return;
    }

    if (key === "alerts") {
      // 内存先行同样要过消毒：这里收到的 value 可能来自面板增量合并，也可能来自磁盘变更事件
      config.alerts = sanitizeAlerts(value);
      treeProvider.setAlerts(config.alerts);
      scheduler.rebuildTree(undefined, config);
      SettingsWebviewPanel.syncSettings();
      return;
    }

    if (key === "watchlist") {
      // 与 alerts 分支同口径：收到来自面板增量合并 / 磁盘变更事件的 value 必须过消毒，
      // 过滤原型污染键、非法根结构、脏元素并补齐 AssetType，绝不把未校验对象直接落到内存真相源。
      const sanitized = sanitizeWatchlist(value);
      config.watchlist = sanitized;
      scheduler.updateStatusBar(config);
      scheduler.rebuildTree(sanitized, config);
      return;
    }

    if (key === "statusBar.enabled") {
      applyStatusBarToAllSections(config, !!value);
    } else if (key === "statusBar.compact") {
      if (!config.statusBar) {
        config.statusBar = { enabled: true, holdingEnabled: true, holdingInterval: 3, carouselInterval: 3, inlineMax: 3, compact: false };
      }
      config.statusBar.compact = !!value;
      statusBar.setCompact(config.statusBar.compact);
    } else if (key === "statusBar.carouselInterval") {
      if (!config.statusBar) {
        config.statusBar = { enabled: true, holdingEnabled: true, holdingInterval: 3, carouselInterval: 3, inlineMax: 3, compact: false };
      }
      config.statusBar.carouselInterval = Number(value) || 3;
      statusBar.setCarouselConfig(config.statusBar.carouselInterval, config.statusBar.inlineMax ?? 3);
    } else if (key === "statusBar.inlineMax") {
      if (!config.statusBar) {
        config.statusBar = { enabled: true, holdingEnabled: true, holdingInterval: 3, carouselInterval: 3, inlineMax: 3, compact: false };
      }
      config.statusBar.inlineMax = Number(value) || 3;
      statusBar.setCarouselConfig(config.statusBar.carouselInterval ?? 3, config.statusBar.inlineMax);
    } else if (key === "autoCollapseClosedGroups") {
      config.autoCollapseClosedGroups = !!value;
      treeProvider.setAutoCollapseClosedGroups(config.autoCollapseClosedGroups);
    } else if (key === "autoVolatilityAlert") {
      config.autoVolatilityAlert = !!value;
    } else if (key === "maskMode") {
      config.maskMode = !!value;
      // 入口语义对齐（与 `marketlens.toggleMask` 命令同源）：老板键激活期间 maskMode 被
      // isDisplayMasked 一票否决，若放任自持状态会造成「配置已改、观感未变」的静默失效。
      // 此处先解除专注模式，保证用户在任何入口的显式显示开关都立即生效。
      if (statusBar.isBossKeyActive()) {
        statusBar.toggleBossKey(false);
        treeProvider.setBossKey(false);
        logger.info("检测到设置面板变更简洁展示模式，已自动退出专注模式");
      }
      statusBar.setMaskMode(config.maskMode);
      treeProvider.setMaskMode(config.maskMode);
      alertHistoryProvider.refresh();
      if (config.maskMode) closeSensitiveSurfaces();
    } else if (key === "colorNeutral") {
      config.colorNeutral = !!value;
      statusBar.setColorNeutral(config.colorNeutral);
      treeProvider.setColorNeutral(config.colorNeutral);
    } else if (key === "colorScheme") {
      config.colorScheme = value === "greenUpRedDown" ? "greenUpRedDown" : "redUpGreenDown";
      config.colorNeutral = false;
      statusBar.setColorNeutral(false);
      treeProvider.setColorNeutral(false);
      statusBar.setColorScheme(config.colorScheme);
      treeProvider.setColorScheme(config.colorScheme);
      MarketPanoramaWebviewPanel.setColorScheme(config.colorScheme);
    } else if (key === "autoRefresh") {
      config.autoRefresh = !!value;
      if (!config.autoRefresh) {
        scheduler.stop();
      }
      // 启用时不在此处 start()：Webview 随后必然落盘 autoRefresh，
      // flushConfigChange 会统一 start()；两处都 start 会连发两次全量强制刷新。
    } else if (key === "refreshInterval") {
      config.refreshInterval = Number(value) || 5000;
    } else if (key === "proxyPort") {
      const port = Number(value) || DEFAULT_PROXY_PORT;
      const currentUrl = config.proxyUrl || DEFAULT_PROXY_URL;
      let pUrl = `http://127.0.0.1:${port}`;
      try {
        const parsed = new URL(currentUrl);
        parsed.port = String(port);
        pUrl = parsed.toString().replace(/\/$/, "");
      } catch (err) {
        logger.warn("解析当前代理 URL 失败，已回退默认格式", err);
      }
      applyProxyToAllSections(config, pUrl, port);
      resetProxyCache();
      resetIpoCache();
      scheduler.clearProxySuspensions();
    } else if (key === "proxyUrl") {
      // 内存镜像与磁盘写入必须同一形态，否则「内存已纠偏、磁盘仍是 socks5:// 原样」
      // 会让下一次 readConfig 覆盖回异形值（规范化出口见 services/network.ts）。
      // 远程不安全代理（https/socks/明文认证）在规范化时抛 ProxyUrlValidationError，
      // 此处保持旧值并跳过更新——设置面板已在写入前拒绝，这里兜底「手动改 settings.json」场景。
      let pUrl: string;
      try {
        pUrl =
          typeof value === "string" && value.trim() !== ""
            ? validateAndNormalizeProxyUrl(value)
            : DEFAULT_PROXY_URL;
      } catch (err) {
        if (err instanceof ProxyUrlValidationError) {
          logger.warn(`忽略不安全的代理地址变更，保持当前配置: ${err.message}`);
          return;
        }
        throw err;
      }
      applyProxyToAllSections(config, pUrl);
      resetProxyCache();
      resetIpoCache();
      scheduler.clearProxySuspensions();
    } else if (key === "alertNotificationMode") {
      config.alertNotificationMode =
        value === "statusBarOnly" || value === "both" ? value : "notification";
    } else if (key === "alertCooldownMinutes") {
      // 显式 0 表示「关闭冷却」：禁止用 `|| 15` 把 0 吞掉，非法输入才回落默认值（P3-2）
      const minutes = Number(value);
      config.alertCooldownMinutes = Number.isFinite(minutes) && minutes >= 0 ? minutes : 15;
    } else if (key.startsWith("ipoReminder.")) {
      const sub = key.replace("ipoReminder.", "");
      if (!config.ipoReminder) {
        config.ipoReminder = { enabled: true, includeAShare: true, includeConvertibleBond: true, includeHkShare: true };
      }
      if (sub === "enabled") config.ipoReminder.enabled = !!value;
      else if (sub === "includeAShare") config.ipoReminder.includeAShare = !!value;
      else if (sub === "includeConvertibleBond") config.ipoReminder.includeConvertibleBond = !!value;
      else if (sub === "includeHkShare") config.ipoReminder.includeHkShare = !!value;
      resetIpoCache();
    } else if (key.startsWith("portfolio.")) {
      // 消毒口径与 readConfig 一致：baseCurrency 仅接受 "USD"，其余回落 "CNY"（§5.2）
      if (!config.portfolio) {
        config.portfolio = { baseCurrency: "CNY", sidebarSummaryEnabled: true };
      }
      const sub = key.replace("portfolio.", "");
      if (sub === "baseCurrency") {
        config.portfolio.baseCurrency = value === "USD" ? "USD" : "CNY";
      } else if (sub === "sidebarSummaryEnabled") {
        config.portfolio.sidebarSummaryEnabled = value !== false;
      }
    }

    const dotIndex = key.indexOf(".");
    if (dotIndex > 0) {
      const section = key.slice(0, dotIndex);
      if (isMarketSection(section)) {
        const targetSection = config[section];
        const field = key.slice(dotIndex + 1);
        if (targetSection && typeof targetSection === "object" && field in targetSection) {
          // 板块级代理地址与全局代理走同一规范化出口；留空仍是「继承全局代理」语义，原样保留。
          // 远程不安全代理抛 ProxyUrlValidationError 时保持旧值，跳过本次字段更新。
          if (field === "proxyUrl" && typeof value === "string" && value.trim() !== "") {
            try {
              (targetSection as Record<string, unknown>)[field] = validateAndNormalizeProxyUrl(value);
            } catch (err) {
              if (err instanceof ProxyUrlValidationError) {
                logger.warn(`忽略不安全的板块代理地址变更: ${err.message}`);
              } else {
                throw err;
              }
            }
          } else {
            (targetSection as Record<string, unknown>)[field] = value;
          }
          if (field === "proxyUrl" || field === "networkMode") {
            resetProxyCache();
            scheduler.clearProxySuspensions();
          }
          if (field === "statusBar") {
            // P2-1：与 persistSectionStatusBarAndRecompute 对齐 ——
            // 开启板块按聚合判定（允许恢复总控），关闭板块必须尊重用户显式总控的一票否决；
            // 否则 50ms 防抖窗口内内存镜像会把用户已关闭的状态栏重新点亮。
            const explicit = value === true ? undefined : readExplicitStatusBarEnabled();
            recomputeStatusBarEnabled(config, explicit);
          }
        }
      }
    }

    lastWebviewUpdateTimestamp = Date.now();
    scheduler.updateStatusBar(config);
    scheduler.rebuildTree(undefined, config);
  };

  // 配置变更监听（50ms 去抖动与状态聚合，杜绝连续修改多项配置时的重复重排与时序抖动）
  let lastWebviewUpdateTimestamp = 0;
  let pendingAffectsNetwork = false;
  let pendingAffectsColorScheme = false;
  let pendingAffectsColorNeutral = false;
  let baselineFingerprint: string | undefined;
  let baselineContentFingerprint: string | undefined;

  const flushConfigChange = () => {
    try {
      _configDebounceTimer = undefined;
      const oldFingerprint = baselineFingerprint ?? getWatchlistFingerprint(config.watchlist);
      const oldContentFingerprint = baselineContentFingerprint ?? getWatchlistContentFingerprint(config.watchlist);
      baselineFingerprint = undefined;
      baselineContentFingerprint = undefined;

      const hadNetworkChange = pendingAffectsNetwork;
      const hadColorSchemeChange = pendingAffectsColorScheme;
      const hadColorNeutralChange = pendingAffectsColorNeutral;
      pendingAffectsNetwork = false;
      pendingAffectsColorScheme = false;
      pendingAffectsColorNeutral = false;

      config = readConfig();

      if (hadColorSchemeChange && !hadColorNeutralChange) {
        const cfg = vscode.workspace.getConfiguration("marketlens");
        if (config.colorNeutral) {
          fireAndForgetPersist("配色中性化复位", cfg.update("colorNeutral", false, vscode.ConfigurationTarget.Global));
          config.colorNeutral = false;
        }
      }

      const isBossActive = statusBar.isBossKeyActive();
      treeProvider.setBossKey(isBossActive);
      treeProvider.setMaskMode(config.maskMode);
      alertHistoryProvider.refresh();
      treeProvider.setColorNeutral(config.colorNeutral);
      treeProvider.setColorScheme(config.colorScheme);
      treeProvider.setAlerts(config.alerts || {});
      treeProvider.setAutoCollapseClosedGroups(config.autoCollapseClosedGroups ?? true);
      statusBar.setMaskMode(config.maskMode);
      statusBar.setColorNeutral(config.colorNeutral);
      statusBar.setColorScheme(config.colorScheme);
      statusBar.setCompact(config.statusBar?.compact ?? false);
      MarketPanoramaWebviewPanel.setColorScheme(config.colorScheme);

      const isFromRecentWebview = Date.now() - lastWebviewUpdateTimestamp < 400;
      const watchlistSymbolsChanged = oldFingerprint !== getWatchlistFingerprint(config.watchlist);
      const watchlistContentChanged = oldContentFingerprint !== getWatchlistContentFingerprint(config.watchlist);

      scheduler.updateStatusBar(config);
      // 若变更由 Webview 面板发起且自选内容未变动，onDidUpdateSetting 已执行即时内存重排，跳过落盘二次重复 rebuild
      if (!isFromRecentWebview || watchlistContentChanged) {
        scheduler.rebuildTree(undefined, config);
      }
      SettingsWebviewPanel.syncSettings();

      // 仅在网络/轮询周期/板块开关变动，或自选列表发生实际标的增删时才重启定时器并触发网络拉取
      // 纯 UI 配置（如 maskMode, colorNeutral, statusBar）或同组拖拽、跨组移动完全不重复打全量网络（标的报价已在内存缓存中）
      if (!config.autoRefresh) {
        scheduler.stop();
      } else if (hadNetworkChange || watchlistSymbolsChanged) {
        resetProxyCache();
        marketManager.clearInvalidCache();
        scheduler.start();
      }
    } catch (err) {
      logger.error("flushConfigChange 处理配置变更时异常，防止脏数据阻塞后续轮询", err);
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("marketlens")) {
        // P2-2：脱敏状态是隐私防线，不进 50ms 防抖。原生设置 / 备份导入等绕过
        // 设置面板的入口一旦落盘，立即同步到内存单一写入口，避免这段窗口内
        // isMasked() / canOpenPrompt() 放行本应被拒绝的敏感操作。
        if (e.affectsConfiguration("marketlens.maskMode")) {
          const nextMaskMode = readConfig().maskMode;
          if (statusBar.isMaskModeActive() !== nextMaskMode) {
            statusBar.setMaskMode(nextMaskMode);
            treeProvider.setMaskMode(nextMaskMode);
            alertHistoryProvider.refresh();
            if (nextMaskMode) closeSensitiveSurfaces();
          }
        }
        if (baselineFingerprint === undefined) {
          baselineFingerprint = getWatchlistFingerprint(config.watchlist);
          baselineContentFingerprint = getWatchlistContentFingerprint(config.watchlist);
        }
        if (affectsNetworkConfig(e)) {
          pendingAffectsNetwork = true;
        }
        if (e.affectsConfiguration("marketlens.colorScheme")) {
          pendingAffectsColorScheme = true;
        }
        if (e.affectsConfiguration("marketlens.colorNeutral")) {
          pendingAffectsColorNeutral = true;
        }

        if (_configDebounceTimer) {
          clearTimeout(_configDebounceTimer);
        }
        _configDebounceTimer = setTimeout(flushConfigChange, 50);
      }
    })
  );

  // 注册生命周期清理：statusBar, treeView, treeProvider, alertHistoryView, alertHistoryProvider, 调度器释放
  context.subscriptions.push(statusBar, treeView, treeProvider, alertHistoryView, alertHistoryProvider, scheduler);

  scheduler.start();

  // 启动阶段异步触发今日打新与申购检测（符合窗口期且当天未提醒时主动弹窗）
  void checkAndTriggerIpoReminder(
    context.globalState,
    () => isDisplayMasked(statusBar.isBossKeyActive(), statusBar.isMaskModeActive())
  ).catch((err) => {
    logger.debug("[extension] initial IPO check error", err);
  });

  logger.info("activated ✓");
}

export function deactivate(): void {
  if (_configDebounceTimer) {
    clearTimeout(_configDebounceTimer);
    _configDebounceTimer = undefined;
  }

  SettingsWebviewPanel.currentPanel?.dispose();
  MarketPanoramaWebviewPanel.currentPanel?.dispose();

  // 三个静态注入位必须全部复位：activate 会重新注入，遗留旧实例会让 deactivate 之后的
  // 任何 webview 回调继续持有上一轮的 statusBar/config/quoteCache 引用。
  SettingsWebviewPanel.onDidUpdateSetting = undefined;
  SettingsWebviewPanel.getQuoteCache = undefined;
  SettingsWebviewPanel.globalState = undefined;

  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  resetIpoCache();

  _scheduler?.dispose();
  _scheduler = undefined;

  _statusBar?.dispose();
  _statusBar = undefined;

  logger.info("deactivated");
}