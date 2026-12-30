// test/wiring.test.ts
import assert from "node:assert";
import test from "node:test";
import * as vscode from "vscode";

import {
  readConfig,
  persistProxyToAllSections,
  persistStatusBarToAllSections,
  persistSectionStatusBarAndRecompute,
  applyStatusBarToAllSections,
  applyProxyToAllSections,
  recomputeStatusBarEnabled,
  affectsNetworkConfig
} from "../src/utils/config.ts";
import { importSettingsFromFile, exportSettingsToFile } from "../src/utils/backupHelper.ts";
import { WatchlistProvider, GroupItem, StockItem } from "../src/ui/watchlistProvider.ts";
import { WatchlistOps } from "../src/watchlistOps.ts";
import { setMaskSnapshotSource, getMaskSnapshot } from "../src/utils/feedback.ts";
import { setCachedIpoForTesting, resetIpoCache } from "../src/services/ipoService.ts";
import { setFxRateFetcherForTesting } from "../src/services/fxRateService.ts";
import { MASKED_TOOLTIP_TEXT } from "../src/utils/maskState.ts";
import { isPortfolioHudVisible, closePortfolioHud } from "../src/ui/portfolioHud.ts";
import { applyAlertRuleDelta, sanitizeAlerts } from "../src/utils/configSanitize.ts";
import { logger } from "../src/utils/logger.ts";
import type { MarketItem } from "../src/types/index.ts";

/**
 * 捕获 logger sink 落到宿主 console 的行。
 * mock 的 `OutputChannel.appendLine` 是空实现，日志取证只能走 console 侧；
 * sink 刻意让 OutputChannel 与 console 共用同一行已清洗文本。
 */
async function withCapturedConsole(run: () => void | Promise<void>): Promise<string[]> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await run();
  } finally {
    console.log = original;
  }
  return lines;
}

/**
 * 设置面板消息总线夹具：接管 createWebviewPanel 并收集 onDidReceiveMessage 监听器，
 * 让用例能真实走完「webview 报文 → 后端处理器」链路（R2026-12-P1-1、R2026-12-P1-2 的守卫都在这条链上）。
 */
function installWebviewMessageHarness() {
  const listeners: Array<(msg: any) => any> = [];
  const originalPanel = vscode.window.createWebviewPanel;
  (vscode.window as any).createWebviewPanel = (...args: any[]) => {
    const panel = (originalPanel as any).apply(vscode.window, args);
    const origOn = panel.webview.onDidReceiveMessage.bind(panel.webview);
    panel.webview.onDidReceiveMessage = (listener: any) => {
      listeners.push(listener);
      return origOn(listener);
    };
    return panel;
  };

  return {
    listenerCount: () => listeners.length,
    fire: async (msg: any) => {
      for (const listener of listeners) {
        await listener(msg);
      }
      // guardMessageHandler 返回 void（宿主忽略回调返回值），且 updateSetting/alerts
      // 经串行写入链异步落盘：await listener 只等到同步段，必须冲刷任务队列，
      // 否则断言读到的是落盘前旧值（代理规范化用例曾因此误报）。
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    uninstall: () => {
      (vscode.window as any).createWebviewPanel = originalPanel;
    },
  };
}

void test("config - readConfig 端到端读取与默认值回退", async () => {
  (vscode as any).__resetMock();

  // 1. 无任何设置时读取默认值
  const cfg1 = readConfig();
  assert.strictEqual(cfg1.autoRefresh, true);
  assert.strictEqual(cfg1.refreshInterval, 5000);
  assert.strictEqual(cfg1.maskMode, false);
  assert.strictEqual(cfg1.colorNeutral, false);
  assert.strictEqual(cfg1.colorScheme, "redUpGreenDown");
  assert.strictEqual(cfg1.fund.networkMode, "direct");
  assert.strictEqual(cfg1.binance.networkMode, "proxy");

  // 2. 写入自定义配置后重新读取
  const vcfg = vscode.workspace.getConfiguration("marketlens");
  await vcfg.update("proxyPort", 7890, vscode.ConfigurationTarget.Global);
  await vcfg.update("proxyUrl", "http://127.0.0.1:7890", vscode.ConfigurationTarget.Global);
  await vcfg.update("maskMode", true, vscode.ConfigurationTarget.Global);
  await vcfg.update("watchlist", { "自选": [{ symbol: "sh600519", type: "A_SHARE" }] }, vscode.ConfigurationTarget.Global);

  const cfg2 = readConfig();
  assert.strictEqual(cfg2.proxyPort, 7890);
  assert.strictEqual(cfg2.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(cfg2.maskMode, true);
  assert.strictEqual(cfg2.watchlist["自选"]?.[0]?.symbol, "sh600519");
});

void test("config - persistProxyToAllSections 与 persistStatusBarToAllSections 批量写盘", async () => {
  (vscode as any).__resetMock();
  const vcfg = vscode.workspace.getConfiguration("marketlens");

  await persistProxyToAllSections(vcfg, "http://127.0.0.1:8888", 8888);
  let cfg = readConfig();
  assert.strictEqual(cfg.proxyPort, 8888);
  assert.strictEqual(cfg.proxyUrl, "http://127.0.0.1:8888");
  assert.strictEqual(cfg.fund.proxyUrl, "http://127.0.0.1:8888");
  assert.strictEqual(cfg.binance.proxyUrl, "http://127.0.0.1:8888");

  await persistStatusBarToAllSections(vcfg, false);
  cfg = readConfig();
  assert.strictEqual(cfg.statusBar.enabled, false);
  assert.strictEqual(cfg.fund.statusBar, false);
  assert.strictEqual(cfg.aShare.statusBar, false);

  await persistSectionStatusBarAndRecompute(vcfg, "fund.statusBar", true);
  cfg = readConfig();
  assert.strictEqual(cfg.fund.statusBar, true);
  assert.strictEqual(cfg.statusBar.enabled, true);

  // 内存配置同步函数覆盖
  applyStatusBarToAllSections(cfg, true);
  assert.strictEqual(cfg.statusBar.enabled, true);
  assert.strictEqual(cfg.fund.statusBar, true);

  applyProxyToAllSections(cfg, "http://127.0.0.1:9090", 9090);
  assert.strictEqual(cfg.proxyPort, 9090);
  assert.strictEqual(cfg.binance.proxyUrl, "http://127.0.0.1:9090");

  const recomputed = recomputeStatusBarEnabled(cfg);
  assert.strictEqual(recomputed, true);

  // 判定网络配置是否影响
  const affects1 = affectsNetworkConfig({ affectsConfiguration: (sec) => sec.includes("proxyPort") });
  assert.strictEqual(affects1, true);
  const affects2 = affectsNetworkConfig({ affectsConfiguration: (sec) => sec.includes("fund.networkMode") });
  assert.strictEqual(affects2, true);
  const affects3 = affectsNetworkConfig({ affectsConfiguration: () => false });
  assert.strictEqual(affects3, false);
});

void test("R2026-12-P2-1 关闭单个板块不得把用户显式关闭的状态栏总控抬回开启", async () => {
  (vscode as any).__resetMock();
  const vcfg = vscode.workspace.getConfiguration("marketlens");
  await vcfg.update("statusBar.enabled", false, vscode.ConfigurationTarget.Global);
  assert.strictEqual(readConfig().statusBar.enabled, false, "前置：用户显式关闭总控");

  // 6 个板块仍为默认开启；旧实现会按 anyActive=true 无条件反写 statusBar.enabled=true。
  await persistSectionStatusBarAndRecompute(vcfg, "aShare.statusBar", false);
  const cfg = readConfig();
  assert.strictEqual(cfg.aShare.statusBar, false);
  assert.strictEqual(
    vcfg.get<boolean>("statusBar.enabled"),
    false,
    "总控是用户显式意图，关闭板块不得反写它"
  );
  assert.strictEqual(cfg.statusBar.enabled, false, "派生显示也必须继续保持关闭");

  // 对照组：用户主动开启板块仍允许把总控抬回，保留「开一个即恢复轮播」的既有体验。
  await persistSectionStatusBarAndRecompute(vcfg, "aShare.statusBar", true);
  assert.strictEqual(readConfig().statusBar.enabled, true);
});

void test("backupHelper - exportSettingsToFile 与 importSettingsFromFile 全流程", async () => {
  (vscode as any).__resetMock();
  // feedback 快照注入前默认脱敏（fail-safe），本用例走正常导出/导入路径须显式注入未脱敏快照
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const mockConfig = readConfig();
  mockConfig.proxyPort = 9999;
  mockConfig.proxyUrl = "http://127.0.0.1:9999";
  mockConfig.statusBar.compact = true;
  mockConfig.portfolio = { baseCurrency: "USD", sidebarSummaryEnabled: false };
  mockConfig.watchlist = {
    "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }]
  };
  mockConfig.alerts = {
    "sh600519": { symbol: "sh600519", above: 2000, enabled: true }
  };

  // 1. 导出测试
  const exportSuccess = await exportSettingsToFile(mockConfig);
  assert.strictEqual(exportSuccess, true);

  // 2. 导入测试（使用导出的备份文件）
  let callbackCalled = false;
  const importSuccess = await importSettingsFromFile({
    onSuccess: async (backupData) => {
      callbackCalled = true;
      assert.strictEqual(backupData.settings.proxyPort, 9999);
      assert.strictEqual(backupData.settings.proxyUrl, "http://127.0.0.1:9999");
      assert.strictEqual(backupData.settings.statusBarCompact, true);
      assert.strictEqual(backupData.settings.portfolio?.baseCurrency, "USD");
    }
  });

  assert.strictEqual(importSuccess, true);
  assert.strictEqual(callbackCalled, true);

  // 3. 验证配置落盘
  const reloadedCfg = readConfig();
  assert.strictEqual(reloadedCfg.proxyPort, 9999);
  assert.strictEqual(reloadedCfg.proxyUrl, "http://127.0.0.1:9999");
  assert.strictEqual(reloadedCfg.statusBar.compact, true);
  assert.strictEqual(reloadedCfg.portfolio.baseCurrency, "USD");
  assert.strictEqual(reloadedCfg.portfolio.sidebarSummaryEnabled, false);
  assert.strictEqual(reloadedCfg.watchlist["A股"]?.[0]?.symbol, "sh600519");
  assert.strictEqual(reloadedCfg.alerts["sh600519"]?.above, 2000);
});

void test("WatchlistProvider - 树节点构建、空组过滤与脏数据防御", async () => {
  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  const quoteMap = new Map<string, MarketItem>();
  quoteMap.set("sh600519", {
    id: "sh600519",
    symbol: "sh600519",
    name: "贵州茅台",
    type: "A_SHARE",
    price: 1800,
    changePercent: 2.5,
  });

  // 注入包含正常与脏数据的 watchlist
  provider.buildTree(
    {
      "A股": [
        null as any,
        { symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" },
      ],
      "空组": [],
    },
    quoteMap,
    { aShare: true, fund: true, hkStock: true, usStock: true, binance: true, alpha: true }
  );

  const groups = await provider.getChildren();
  assert.ok(groups && groups.length >= 1);
  const aGroup = groups!.find((g) => (g as GroupItem).groupName === "A股") as GroupItem;
  assert.ok(aGroup);

  const children = await provider.getChildren(aGroup);
  assert.strictEqual(children!.length, 1);
  const stockNode = children![0] as StockItem;
  assert.strictEqual(stockNode.confSymbol, "sh600519");

  // 验证 Tooltip 包含 marketlens.copyCode 命令链接与白名单授权
  assert.ok(stockNode.tooltip instanceof vscode.MarkdownString);
  const md = stockNode.tooltip as vscode.MarkdownString;
  assert.ok(md.value.includes("command:marketlens.copyCode"));
  assert.deepStrictEqual((md as any).isTrusted?.enabledCommands, ["marketlens.copyCode"]);
});

void test("WatchlistOps - 基础操作与安全防护", async () => {
  (vscode as any).__resetMock();

  // 写入初始数据
  await vscode.workspace.getConfiguration("marketlens").update(
    "watchlist",
    {
      "A股": [
        { symbol: "sh600519", type: "A_SHARE", name: "茅台" },
        { symbol: "sh601398", type: "A_SHARE", name: "工行" }
      ]
    },
    vscode.ConfigurationTarget.Global
  );

  const dummyCache = new Map<string, MarketItem>();
  dummyCache.set("sh600519", {
    id: "sh600519",
    symbol: "sh600519",
    name: "茅台",
    type: "A_SHARE",
    price: 1800,
    changePercent: 1.5,
  });
  dummyCache.set("sh601398", {
    id: "sh601398",
    symbol: "sh601398",
    name: "工行",
    type: "A_SHARE",
    price: 5.5,
    changePercent: 0.5,
  });

  let treeRebuilt = false;
  let rebuiltWatchlist: any = null;
  const ops = new WatchlistOps({
    quoteCache: dummyCache,
    rebuildTree: (customWatchlist) => {
      treeRebuilt = true;
      rebuiltWatchlist = customWatchlist;
    },
  });

  // 测试批量重排接口：将工行拖动到茅台之前
  await ops.handleBatchReorder(
    [{ sourceGroup: "A股", sourceSymbol: "sh601398" }],
    "A股",
    "sh600519"
  );

  assert.strictEqual(treeRebuilt, true);
  assert.ok(rebuiltWatchlist);
  assert.strictEqual(rebuiltWatchlist["A股"][0].symbol, "sh601398");
  assert.strictEqual(rebuiltWatchlist["A股"][1].symbol, "sh600519");

  // 测试 pinToTop 操作
  const stockItem = new StockItem(
    dummyCache.get("sh600519")!,
    "A股",
    "sh600519",
    false,
    false,
    undefined,
    "茅台",
    "greenUpRedDown"
  );
  await ops.pinToTop(stockItem);
  const cfgAfterPin = readConfig();
  assert.strictEqual(cfgAfterPin.watchlist["A股"]?.[0]?.symbol, "sh600519");

  // 测试 removeItem 操作（包含 active-set pruning 同步清理缓存）
  assert.ok(dummyCache.has("sh600519"));
  await ops.removeItem(stockItem);
  assert.strictEqual(dummyCache.has("sh600519"), false, "删除自选标的必须在同一次调用中同步清理 quoteCache");
  const cfgAfterRemove = readConfig();
  assert.strictEqual(cfgAfterRemove.watchlist["A股"]?.some((it) => it.symbol === "sh600519"), false);
});

void test("StatusBar - 正常渲染、轮播、伪装与老板键模式", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const bar = new StatusBar({
    maskMode: false,
    colorNeutral: false,
    colorScheme: "greenUpRedDown",
  });

  const quotes: MarketItem[] = [
    { id: "sh600519", symbol: "sh600519", name: "茅台", type: "A_SHARE", price: 1800, changePercent: 2.1 },
    { id: "BTCUSDT", symbol: "BTCUSDT", name: "BTC", type: "CRYPTO", price: 65000, changePercent: -1.5 },
  ];

  bar.setQuotes(quotes);
  bar.show();
  assert.strictEqual(bar.isBossKeyActive(), false, "初始化后老板键必须为未激活");

  bar.setMaskMode(true);
  bar.setColorNeutral(true);
  bar.setColorScheme("redUpGreenDown");

  // 老板键激活测试：状态栏隐藏且老板键状态变为 true
  bar.toggleBossKey(true);
  assert.strictEqual(bar.isBossKeyActive(), true, "激活老板键后状态必须为 true");

  // 老板键解除测试：状态栏恢复
  bar.toggleBossKey(false);
  assert.strictEqual(bar.isBossKeyActive(), false, "解除老板键后状态必须为 false");

  // 清空行情测试：状态栏清空隐藏
  bar.setQuotes([]);
  assert.strictEqual(bar.isCarouselRunning(), false, "行情为空时轮播定时器必须停止");

  bar.hide();
  bar.dispose();
  assert.strictEqual(bar.isCarouselRunning(), false, "dispose 后轮播定时器必须停止");
});

void test("StatusBar - 点击命令、轮播上限配置与交易时段陈旧数据提示", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const createdItems: any[] = [];
  const origCreate = vscode.window.createStatusBarItem;
  (vscode.window as any).createStatusBarItem = (alignment: any, priority: number) => {
    const item = origCreate.call(vscode.window, alignment, priority);
    createdItems.push(item);
    return item;
  };

  try {
    const bar = new StatusBar({
      maskMode: false,
      colorNeutral: false,
      colorScheme: "redUpGreenDown",
    });
    const quoteBarItem = createdItems[0];
    const holdingBarItem = createdItems[1];
    assert.strictEqual(quoteBarItem.command, "marketlens.watchlist.focus", "行情条点击应聚焦自选看板");
    assert.strictEqual(holdingBarItem.command, "marketlens.showPortfolioSummary", "持仓条点击应打开总账浮窗");

    // 1. 新鲜行情（updateTime 为 10 秒前）：不显示陈旧标记，tooltip 展示真实时间
    const freshTs = Date.now() - 10_000;
    const freshQuotes: MarketItem[] = [
      { id: "BTCUSDT", symbol: "BTCUSDT", name: "BTC", type: "CRYPTO", price: 65000, changePercent: 1.2, updateTime: freshTs },
      { id: "ETHUSDT", symbol: "ETHUSDT", name: "ETH", type: "CRYPTO", price: 3200, changePercent: 0.5, updateTime: freshTs },
      { id: "SOLUSDT", symbol: "SOLUSDT", name: "SOL", type: "CRYPTO", price: 150, changePercent: -0.3, updateTime: freshTs },
      { id: "BNBUSDT", symbol: "BNBUSDT", name: "BNB", type: "CRYPTO", price: 600, changePercent: 0.8, updateTime: freshTs },
    ];
    bar.setCarouselConfig(5, 5);
    bar.setQuotes(freshQuotes);
    assert.strictEqual(bar.isCarouselRunning(), false, "4 只标的小于 inlineMax=5 时不应启动轮播");
    assert.ok(String(quoteBarItem.text).startsWith("$(graph-line) "), "新鲜行情不应显示警告图标");
    assert.ok(!String(quoteBarItem.text).includes("3m+"), "新鲜行情状态栏不应包含陈旧角标");
    assert.ok(!String(quoteBarItem.tooltip).includes("数据陈旧"), "新鲜行情 tooltip 不应包含陈旧提示");

    // 2. 下调 inlineMax 为 2 -> 启动轮播
    bar.setCarouselConfig(2, 2);
    assert.strictEqual(bar.isCarouselRunning(), true, "4 只标的大于 inlineMax=2 时应启动轮播");

    // 3. 伪装模式下点击命令必须清空，且文本用 diff 行数编码涨跌方向
    bar.setMaskMode(true);
    assert.strictEqual(quoteBarItem.command, undefined, "伪装模式下行情条不得暴露点击命令");
    assert.ok(String(quoteBarItem.text).includes("(+12)"), "伪装模式应编码上涨方向 (+12)");
    bar.setMaskMode(false);
    assert.strictEqual(quoteBarItem.command, "marketlens.watchlist.focus", "退出伪装模式后恢复点击命令");

    // 4. 陈旧行情（7x24 加密市场 updateTime 为 10 分钟前）：状态栏与 tooltip 必须提示陈旧
    const staleTs = Date.now() - 10 * 60_000;
    bar.setQuotes([
      { id: "BTCUSDT", symbol: "BTCUSDT", name: "BTC", type: "CRYPTO", price: 65000, changePercent: 1.2, updateTime: staleTs },
    ]);
    assert.ok(String(quoteBarItem.text).startsWith("$(warning) "), "交易时段内陈旧数据必须显示警告图标");
    assert.ok(String(quoteBarItem.text).includes("⚠ 3m+"), "陈旧数据状态栏必须直接展示 ⚠ 3m+ 角标");
    assert.ok(String(quoteBarItem.tooltip).includes("数据陈旧"), "陈旧数据 tooltip 必须包含陈旧提示");

    // 5. 腾讯通道局部故障提示（不与全网退避重复）
    bar.setTencentStatus(2, ["A股", "港股"]);
    assert.ok(String(quoteBarItem.tooltip).includes("腾讯行情通道异常 (A股、港股 连续失败 2 次)"));

    bar.dispose();
  } finally {
    (vscode.window as any).createStatusBarItem = origCreate;
  }
});

void test("SettingsWebviewPanel - 白名单校验与面板生命周期", async () => {
  const { SettingsWebviewPanel, ALLOWED_CONFIG_KEYS } = await import("../src/ui/settingsWebview.ts");
  assert.ok(ALLOWED_CONFIG_KEYS.has("autoRefresh"));
  assert.ok(ALLOWED_CONFIG_KEYS.has("maskMode"));
  assert.ok(ALLOWED_CONFIG_KEYS.has("fund.enabled"));
  assert.ok(ALLOWED_CONFIG_KEYS.has("aShare.networkMode"));
  assert.ok(ALLOWED_CONFIG_KEYS.has("ipoReminder.enabled"));
  assert.ok(ALLOWED_CONFIG_KEYS.has("ipoReminder.includeHkShare"));
  assert.ok(!ALLOWED_CONFIG_KEYS.has("maliciousKey"));

  // 面板创建与同步
  SettingsWebviewPanel.createOrShow(vscode.Uri.file("/mock/extension"));
  assert.ok(SettingsWebviewPanel.currentPanel);

  SettingsWebviewPanel.syncSettings();
  SettingsWebviewPanel.currentPanel.dispose();
  assert.strictEqual(SettingsWebviewPanel.currentPanel, undefined);
});

void test("RefreshScheduler 与 MarketManager 调度集成测试", async () => {
  const { MarketManager } = await import("../src/services/marketManager.ts");
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { StatusBar } = await import("../src/ui/statusBar.ts");

  const marketManager = new MarketManager();
  marketManager.clearInvalidCache();

  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  const statusBar = new StatusBar({
    maskMode: false,
    colorNeutral: false,
  });

  const mockTreeView: any = {
    onDidChangeVisibility: () => ({ dispose: () => {} }),
    dispose: () => {},
  };

  const scheduler = new RefreshScheduler({
    marketManager,
    treeProvider: provider,
    statusBar,
    treeView: mockTreeView,
  });

  const targets = scheduler.extractTargets(readConfig());

  assert.ok(targets.aShares !== undefined);
  assert.ok(targets.cryptos !== undefined);

  scheduler.stop();
  scheduler.dispose();
  statusBar.dispose();
});

void test("extension 与 commands - 扩展完整生命周期与命令分发集成", async () => {
  (vscode as any).__resetMock();

  const { activate, deactivate } = await import("../src/extension.ts");

  const subscriptions: any[] = [];
  const mockContext: any = {
    subscriptions,
    extensionUri: vscode.Uri.file("/mock/extension"),
    globalState: {
      get: () => undefined,
      update: async () => {},
    },
  };

  // 1. 测试扩展激活（预置打新与汇率空钩子，隔离集成测试真实外网请求）
  setCachedIpoForTesting([]);
  setFxRateFetcherForTesting(async () => undefined);
  await activate(mockContext);
  assert.ok(subscriptions.length > 0, "扩展激活必须注册命令与事件侦听器");

  // 2. 测试已注册核心命令派发与防窥守卫
  await vscode.commands.executeCommand("marketlens.toggleMask");
  assert.strictEqual(
    vscode.workspace.getConfiguration("marketlens").get("maskMode"),
    true,
    "toggleMask 执行后 maskMode 必须切换为 true"
  );
  // R2026-12-P2-2 回归①：命令落盘后必须立刻同步 statusBar 内存态，不等 50ms 防抖，
  // 也不依赖配置变更事件（测试宿主根本不派发 onDidChangeConfiguration）。
  assert.deepStrictEqual(
    getMaskSnapshot(),
    { bossKeyActive: false, maskMode: true },
    "toggleMask 后脱敏快照必须立即反映新状态，不得存在 50ms 空窗"
  );
  // R2026-12-P2-2 回归②：连续切换时决议必须取内存单一真相，不能因 readConfig() 滞后而反向。
  await vscode.commands.executeCommand("marketlens.toggleMask");
  assert.strictEqual(vscode.workspace.getConfiguration("marketlens").get("maskMode"), false);
  assert.strictEqual(getMaskSnapshot().maskMode, false);
  await vscode.commands.executeCommand("marketlens.toggleMask");
  assert.strictEqual(vscode.workspace.getConfiguration("marketlens").get("maskMode"), true);
  assert.strictEqual(getMaskSnapshot().maskMode, true);
  await vscode.commands.executeCommand("marketlens.toggleColorNeutral");
  await vscode.commands.executeCommand("marketlens.openSettings");
  await vscode.commands.executeCommand("marketlens.refresh");
  await vscode.commands.executeCommand("marketlens.refreshGroup");
  setCachedIpoForTesting([]);
  await vscode.commands.executeCommand("marketlens.checkTodayIpo");
  await vscode.commands.executeCommand("marketlens.toggleBossKey");
  await vscode.commands.executeCommand("marketlens.toggleBossKey");

  // 3. 测试命令守卫（maskMode 下从命令面板无 node 唤起 addItem / sortGroup 应被拦截）
  await vscode.commands.executeCommand("marketlens.addItem");
  await vscode.commands.executeCommand("marketlens.sortGroup");

  // 3.1 R2026-12-P1-1 回归：命令面板入口的 showLogs 必须与设置面板入口共用同一脱敏判定。
  //     此刻老板键已连按两次回到未激活，唯一生效的是 toggleMask 置起的 maskMode；
  //     旧实现只看老板键，命令面板就成了「简洁展示模式」下的漏网入口。
  //     R2026-12-P2-2 之后命令已会直接同步状态栏内存态；这里仍显式注入脱敏快照，
  //     是为了把该用例与状态栏实例解耦，只验证 showLogs 守卫本身。
  let logPanelOpened = 0;
  const originalLoggerShow = logger.show;
  (logger as any).show = () => {
    logPanelOpened++;
  };
  try {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    const refused = await withCapturedConsole(async () => {
      await vscode.commands.executeCommand("marketlens.showLogs");
    });
    assert.strictEqual(logPanelOpened, 0, "简洁展示模式下命令面板入口不得打开运行日志");
    assert.ok(
      refused.join("\n").includes("拒绝打开运行日志"),
      `拒绝必须留痕，而不是静默吞掉命令: ${refused.join("\n")}`
    );

    // 3.2 对照组：解除脱敏后同一命令必须恢复放行，守卫不能把功能封死
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.commands.executeCommand("marketlens.showLogs");
    assert.strictEqual(logPanelOpened, 1, "常态下命令面板入口必须打开运行日志");
  } finally {
    (logger as any).show = originalLoggerShow;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }

  // 3.3 持仓总账浮窗：脱敏态零 HUD + 留痕；解除脱敏后恢复放行；老板键激活时主动关闭
  let bossKeyToggledOn = false;
  closePortfolioHud();
  try {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    const refusedPortfolio = await withCapturedConsole(async () => {
      await vscode.commands.executeCommand("marketlens.showPortfolioSummary");
    });
    assert.strictEqual(isPortfolioHudVisible(), false, "脱敏态下不得打开持仓总账浮窗");
    assert.ok(
      refusedPortfolio.join("\n").includes("拒绝打开持仓总账浮窗"),
      "脱敏态拒绝打开总账浮窗必须留下脱敏守卫日志"
    );

    // 对照组：解除脱敏后同一命令必须恢复放行，守卫不能把功能封死
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.commands.executeCommand("marketlens.showPortfolioSummary");
    assert.strictEqual(isPortfolioHudVisible(), true, "常态下总账浮窗必须正常打开");

    // 关键回归：HUD 已打开时激活老板键，浮窗必须同帧关闭（旧 showQuickPick 无句柄做不到）
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    bossKeyToggledOn = true;
    assert.strictEqual(
      isPortfolioHudVisible(),
      false,
      "老板键激活后已打开的总账 HUD 必须立即关闭，不得残留真实财务数据"
    );
  } finally {
    // 复位老板键与 HUD，避免污染后续命令测试
    if (bossKeyToggledOn) {
      await vscode.commands.executeCommand("marketlens.toggleBossKey");
    }
    closePortfolioHud();
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }

  // 4. 测试复制标的代码 / 合约地址命令
  await vscode.commands.executeCommand("marketlens.copyCode", "600519");
  await vscode.commands.executeCommand("marketlens.copyCode", "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c");

  // 5. 测试生命周期注销
  //    R2026-12-P2-4 回归：三个静态注入位都要复位。遗留引用会让 deactivate 之后仍存活的 webview
  //    回调继续持有上一轮的 scheduler / globalState（内存泄漏 + 跨轮脏写）。
  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  assert.ok(typeof SettingsWebviewPanel.onDidUpdateSetting === "function", "激活期间必须注入内存更新回调");
  assert.ok(typeof SettingsWebviewPanel.getQuoteCache === "function", "激活期间必须注入行情缓存取值器");
  assert.ok(SettingsWebviewPanel.globalState, "激活期间必须注入 globalState 句柄");

  deactivate();
  resetIpoCache();
  setFxRateFetcherForTesting(undefined);

  assert.strictEqual(SettingsWebviewPanel.onDidUpdateSetting, undefined, "deactivate 必须复位配置回调注入");
  assert.strictEqual(SettingsWebviewPanel.getQuoteCache, undefined, "deactivate 必须复位行情缓存注入");
  assert.strictEqual(SettingsWebviewPanel.globalState, undefined, "deactivate 必须复位 globalState 注入");
});

void test("toggleColorNeutral - 外部入口改过 colorNeutral 后快捷键必须以磁盘现值为准（回归：陈旧缓存导致按了没反应）", async () => {
  (vscode as any).__resetMock();
  const { activate, deactivate } = await import("../src/extension.ts");
  const subscriptions: any[] = [];
  const mockContext: any = {
    subscriptions,
    extensionUri: vscode.Uri.file("/mock/extension"),
    globalState: { get: () => undefined, update: async () => {} },
  };
  setCachedIpoForTesting([]);
  setFxRateFetcherForTesting(async () => undefined);
  await activate(mockContext);
  const cfg = vscode.workspace.getConfiguration("marketlens");
  try {
    // 1. 快捷键首次切换：false -> true
    await vscode.commands.executeCommand("marketlens.toggleColorNeutral");
    assert.strictEqual(cfg.get("colorNeutral"), true, "首次按键必须开启颜色脱敏");

    // 2. 模拟外部入口（设置面板 / 导入备份 / 恢复默认）把 colorNeutral 改回 false
    await cfg.update("colorNeutral", false, vscode.ConfigurationTarget.Global);

    // 3. 再次按键：必须基于磁盘现值 false 翻到 true；沿用旧缓存会把 false 再写一遍导致静默失效
    await vscode.commands.executeCommand("marketlens.toggleColorNeutral");
    assert.strictEqual(
      cfg.get("colorNeutral"),
      true,
      "外部改动后快捷键必须按磁盘现值翻转，不得沿用上一次快捷键写入值"
    );
  } finally {
    deactivate();
    resetIpoCache();
    setFxRateFetcherForTesting(undefined);
  }
});

// ── AGENTS.md §5.2 / §5.4 / §5.5 回归 ─────────────────────────

/** 构造一个带完整上下文的树节点（confSymbol 与 item.symbol 可分列，用于验证符号身份匹配） */
function makeStockNode(symbol: string, groupName: string, name: string): StockItem {
  const item: MarketItem = {
    id: symbol,
    symbol,
    name,
    type: groupName === "港股" ? "HK_STOCK" : "A_SHARE",
    price: 100,
    changePercent: 1.2,
  };
  return new StockItem(item, groupName, symbol, false, false, undefined, name, "greenUpRedDown");
}

async function seedWatchlist(watchlist: Record<string, unknown>): Promise<void> {
  await vscode.workspace
    .getConfiguration("marketlens")
    .update("watchlist", watchlist, vscode.ConfigurationTarget.Global);
}

void test("R2026-12-P1-6 回归 - 板块开关与条目过滤同源：基金分组不得被 aShare 开关误过滤", async () => {
  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  const quoteMap = new Map<string, MarketItem>();
  for (const q of [
    { id: "sh510300", symbol: "sh510300", name: "沪深300ETF", type: "A_SHARE", price: 4.1, changePercent: 0.5 },
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1800, changePercent: 1.2 },
  ]) {
    quoteMap.set(q.symbol, q as MarketItem);
  }

  // 关闭 A股板块、保持基金板块启用
  provider.buildTree(
    {
      "基金": [{ symbol: "sh510300", type: "A_SHARE", name: "沪深300ETF" }],
      "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }],
    },
    quoteMap,
    { fund: true, aShare: false, hkStock: true, usStock: true, binance: true, alpha: true }
  );

  const groups = await provider.getChildren();
  assert.strictEqual(groups?.length, 1, "A股分组关闭、基金分组启用时只应剩基金分组");
  const fundGroup = groups![0] as GroupItem;
  assert.strictEqual(fundGroup.groupName, "基金");

  const children = await provider.getChildren(fundGroup);
  assert.strictEqual(children?.length, 1, "基金条目被 aShare 开关过滤 = §5.3 两套判定源漂移");

  // 反向：关闭基金板块时分组与条目一起收起，不得出现「组在、条目空」
  provider.buildTree(
    { "基金": [{ symbol: "sh510300", type: "A_SHARE", name: "沪深300ETF" }] },
    quoteMap,
    { fund: false, aShare: true, hkStock: true, usStock: true, binance: true, alpha: true }
  );
  assert.strictEqual((await provider.getChildren())?.length, 0, "关闭基金板块后分组不得残留");
});

void test("R2026-12-P1-7 回归 - 今日盈亏公式单一出口，Tooltip 关闭 HTML 渲染并转义外部报文名称", async () => {
  const { deriveTodayProfit } = await import("../src/utils/todayProfit.ts");

  // 1. 反推优先级：真实涨跌额 > 昨收价差（含跳空）> 涨跌幅反推 > 今开价差兜底
  assert.strictEqual(deriveTodayProfit({ price: 12, change: 1.5, open: 11, prevClose: 10, changePercent: 20 }, 100), 150);
  assert.strictEqual(deriveTodayProfit({ price: 12, change: NaN, open: 11, prevClose: 10 }, 100), 200, "昨收优先于今开：跳空部分也是今日盈亏");
  assert.strictEqual(deriveTodayProfit({ price: 12, open: 11 }, 100), 100, "只有今开时才走今开兜底");
  assert.strictEqual(deriveTodayProfit({ price: 12, open: 0, prevClose: 10 }, 100), 200);
  assert.strictEqual(deriveTodayProfit({ price: 12, changePercent: 20 }, 100), 200, "由涨跌幅反推昨收：12 / 1.2 = 10");
  assert.strictEqual(deriveTodayProfit({ price: 12, changePercent: -100 }, 100), 0, "changePercent=-100 时锁定 prevPrice 防除零");
  assert.strictEqual(deriveTodayProfit({ price: 12, changePercent: -150 }, 100), 0, "changePercent<-100 时同样锁定 prevPrice");
  assert.strictEqual(deriveTodayProfit({ price: 12 }, 100), 0, "无任何基准字段时不得凭空生成盈亏");

  // 2. 单一实现：侧边栏卡片与状态栏持仓条必须给出同一个今日盈亏数字
  const hostile = "<img src=x onerror=alert(1)>茅台";
  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  const quoteMap = new Map<string, MarketItem>();
  const quote: MarketItem = {
    id: "sh600519", symbol: "sh600519", name: hostile, type: "A_SHARE",
    price: 12, change: 1.5, changePercent: 14.29,
  };
  quoteMap.set("sh600519", quote);
  provider.buildTree(
    { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: hostile, cost: 10, shares: 100 }] },
    quoteMap,
    { fund: true, aShare: true, hkStock: true, usStock: true, binance: true, alpha: true }
  );
  const groups = await provider.getChildren();
  const stockNode = (await provider.getChildren(groups![0]))![0] as StockItem;
  const tip = stockNode.tooltip as vscode.MarkdownString;
  assert.strictEqual(tip.supportHtml, false, "§5.4：树节点 Tooltip 必须关闭 HTML 渲染");
  assert.strictEqual(tip.value.includes("<img src=x"), false, "外部报文的标的名不得原样进入富文本");
  assert.ok(tip.value.includes("&lt;img"), "特殊 HTML 字符必须转义");
  assert.deepStrictEqual((tip as any).isTrusted?.enabledCommands, ["marketlens.copyCode"], "命令授权仍须收敛到白名单");
  // 今日盈亏 = change × shares = 1.5 × 100
  assert.ok(tip.value.includes("+¥150.00"), "卡片今日盈亏必须出自 deriveTodayProfit");

  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const bar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    bar.setHoldings([
      { name: "贵州茅台", symbol: "sh600519", currency: "CNY", cost: 10, shares: 100, price: 12, changePercent: 14.29, change: 1.5 },
    ]);
    const holdingTip = (bar as any).holdingBarItem.tooltip as vscode.MarkdownString;
    assert.ok(holdingTip.value.includes("150"), "状态栏持仓条与侧边栏卡片必须同一套今日盈亏口径");
  } finally {
    bar.dispose();
  }
});

void test("P0-1 回归 - 删除自选只按符号身份匹配，同名跨市场标的不得被连带误删", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  await seedWatchlist({
    "A股": [
      { symbol: "sh600519", type: "A_SHARE", name: "同名标的" },
      { symbol: "sh601398", type: "A_SHARE", name: "工商银行" },
    ],
    "港股": [{ symbol: "hk00700", type: "HK_STOCK", name: "同名标的" }],
  });

  const ops = new WatchlistOps({ quoteCache: new Map<string, MarketItem>(), rebuildTree: () => {} });

  // 删除港股「同名标的」：A股里同名但代码不同的无辜标的必须原地保留
  await ops.removeItem(makeStockNode("hk00700", "港股", "同名标的"));

  const cfg = readConfig();
  assert.strictEqual(cfg.watchlist["港股"]?.length, 0, "目标分组内的标的应被删除");
  assert.strictEqual(cfg.watchlist["A股"]?.length, 2, "同名不同代码的标的被连带删除 = §5.5 P0 红线破坏");
  assert.ok(cfg.watchlist["A股"]?.some((it) => it.symbol === "sh600519"));
  assert.ok(cfg.watchlist["A股"]?.some((it) => it.symbol === "sh601398"));
});

void test("P0-1 回归 - 删除操作限定目标分组，找不到目标只提示不扩大匹配范围", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  await seedWatchlist({
    "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }],
    "港股": [{ symbol: "hk00700", type: "HK_STOCK", name: "腾讯控股" }],
  });

  const ops = new WatchlistOps({ quoteCache: new Map<string, MarketItem>(), rebuildTree: () => {} });

  // 节点声明分组为「港股」但代码实际只存在于「A股」：不得越过分组兜底清扫
  const bogus = makeStockNode("sh600519", "港股", "贵州茅台");
  await ops.removeItem(bogus);

  const cfg = readConfig();
  assert.strictEqual(cfg.watchlist["A股"]?.length, 1, "分组不匹配时不得跨组删除");
  assert.strictEqual(cfg.watchlist["港股"]?.length, 1);
});

void test("P0-2 回归 - 守卫下沉：老板键与简洁展示态下自选操作一律拒绝", async () => {
  (vscode as any).__resetMock();

  await seedWatchlist({
    "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }],
  });

  const ops = new WatchlistOps({ quoteCache: new Map<string, MarketItem>(), rebuildTree: () => {} });
  const node = makeStockNode("sh600519", "A股", "贵州茅台");

  try {
    // 分支一：命令面板（无 node）+ 简洁展示 —— QuickPick 会铺满真实名称，必须拦截
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    await ops.removeItem();
    await ops.pinToTop();
    assert.strictEqual(readConfig().watchlist["A股"]?.length, 1, "简洁展示态无 node 分支必须被拦截");

    // 分支二：右键菜单（带 node）+ 老板键 —— 一票否决
    setMaskSnapshotSource(() => ({ bossKeyActive: true, maskMode: false }));
    await ops.removeItem(node);
    await ops.pinToTop(node);
    assert.strictEqual(readConfig().watchlist["A股"]?.length, 1, "老板键态带 node 分支必须被拦截");

    // 解除脱敏后同一操作必须正常生效（证明拦截来自守卫而非逻辑失效）
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await ops.removeItem(node);
    assert.strictEqual(readConfig().watchlist["A股"]?.length, 0, "解除脱敏后删除操作应正常执行");
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("P0-3 回归 - 伪装态状态栏 tooltip 不得自曝插件名与模式名", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const created: any[] = [];
  const original = vscode.window.createStatusBarItem;
  (vscode.window as any).createStatusBarItem = (...args: any[]) => {
    const item = (original as any).apply(vscode.window, args);
    created.push(item);
    return item;
  };

  const { StatusBar } = await import("../src/ui/statusBar.ts");
  let bar: any;
  try {
    bar = new StatusBar({ maskMode: true, colorNeutral: false, colorScheme: "greenUpRedDown" });
    bar.setQuotes([
      { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1800, changePercent: 2.1 },
    ]);
    bar.show();

    assert.ok(created.length > 0, "状态栏必须通过 createStatusBarItem 创建条目");
    const item = created[0];
    assert.strictEqual(item.tooltip, undefined, "伪装态 tooltip 必须收敛，悬停即自曝");
    assert.ok(!String(item.text).includes("MarketLens"), "伪装文本不得含插件名");
    assert.ok(!String(item.text).includes("贵州茅台"), "伪装文本不得含真实标的名");
    assert.ok(!String(item.text).includes("1800"), "伪装文本不得含真实价格");
  } finally {
    (vscode.window as any).createStatusBarItem = original;
    bar?.dispose();
  }

  // 共享遮罩文案本身也不得含插件名/模式名（§5.4）
  assert.ok(!/MarketLens|简洁展示|专注|老板键|Alt\+/i.test(MASKED_TOOLTIP_TEXT));
});

void test("P1 回归 - 预警冷却以绝对到期时刻计量，到期自动回收", async (t) => {
  // 预警只在对应市场开市时评估：固定在 2026-12-16（周三）10:00 北京时间，避免测试随真实时段漂移。
  const mockTimers = t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
    tick(ms: number): void;
  };
  mockTimers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 2, 0, 0) });
  (vscode as any).__resetMock();
  const { AlertManager } = await import("../src/services/alertManager.ts");

  const manager = new AlertManager();
  const quote: MarketItem = {
    id: "sh600519", symbol: "sh600519", name: "贵州茅台",
    type: "A_SHARE", price: 200, changePercent: 3,
  };
  const config = {
    alerts: { "sh600519": { symbol: "sh600519", above: 100, enabled: true } },
    alertCooldownMinutes: 15,
    maskMode: false,
  } as any;

  try {
    const events1 = manager.checkQuotes([quote], config);
    assert.strictEqual(events1.length, 1, "首次突破阈值必须触发");
    assert.strictEqual(manager.isMuted("sh600519", "above"), true, "触发后进入冷却");

    // 冷却期内重复评估：不得二次触发（旧实现把绝对到期时刻当触发时刻用，实际时长会变成 2 倍）
    const events2 = manager.checkQuotes([quote], config);
    assert.strictEqual(events2.length, 0, "冷却期内不得轰炸");

    // 前进到超过冷却窗口（10:16 仍在 A 股交易时段内）：冷却键应被到期回收，并可重新触发
    mockTimers.tick(16 * 60 * 1000);
    assert.strictEqual(manager.isMuted("sh600519", "above"), false, "超期后静音状态必须自动失效");
    const events3 = manager.checkQuotes([quote], config);
    assert.strictEqual(events3.length, 1, "冷却到期后应重新允许触发");

    // 手动静音同样按配置时长写入绝对到期时刻
    manager.resetCooldown();
    manager.mute("SH600519", 15);
    assert.strictEqual(manager.isMuted("sh600519", "above"), true, "静音键必须经 normalizeSymbolKey 归一");
    assert.strictEqual(manager.isMuted("sh600519", "below"), true, "静音覆盖该标的全部三类阈值键");
  } finally {
    manager.resetCooldown();
  }
});

void test("R2026-12-P2-8 回归 - 预警规则消毒与增量回写（拒绝原型污染键、别名键回收）", () => {
  // 1. 消毒：危险键名与非法阈值一律丢弃（JSON.parse 才会产出真正拥有 __proto__ 自有键的对象）
  const dirty = JSON.parse(`{
    "__proto__": { "symbol": "x", "above": 1 },
    "constructor": { "symbol": "x", "above": 1 },
    "prototype": { "symbol": "x", "above": 1 },
    "sh600519": { "symbol": "sh600519", "above": -5, "enabled": true },
    "hk00700": { "symbol": "hk00700", "above": 300, "enabled": true },
    "btcusdt": { "symbol": "btcusdt" }
  }`);
  const cleaned = sanitizeAlerts(dirty);
  assert.deepStrictEqual(Object.keys(cleaned), ["hk700"], "只保留合法标的与合法阈值，且键归一为规范形态 hk700");
  assert.strictEqual(Object.prototype.hasOwnProperty.call(cleaned, "__proto__"), false);
  assert.strictEqual(({} as any).above, undefined, "消毒结果不得污染 Object.prototype");

  // 2. 增量回写：以磁盘现值为基准，只改目标标的，并回收同一标的的历史别名键
  const disk = {
    "SH600519": { symbol: "SH600519", above: 100, enabled: true },
    "600519": { symbol: "600519", below: 50, enabled: true },
    "hk00700": { symbol: "hk00700", above: 300, enabled: true },
  };
  const next = applyAlertRuleDelta(disk as any, "sh600519", { symbol: "sh600519", above: 999, enabled: true });
  assert.ok(next, "合法增量必须被接受");
  assert.deepStrictEqual(
    Object.keys(next!).sort(),
    ["hk700", "sh600519"],
    "同一标的的历史别名键必须被规范键取代，不得永久并存"
  );
  assert.strictEqual((next! as any)["sh600519"].above, 999);
  assert.strictEqual((next! as any)["hk700"].above, 300, "未触碰的标的必须原样保留（键归一为 hk700）");

  // 3. 删除语义：rule 传 null 时剔除该标的全部键
  const removed = applyAlertRuleDelta(next as any, "sh600519", null);
  assert.deepStrictEqual(Object.keys(removed!), ["hk700"]);

  // 4. 非法输入拒绝：非字符串键 / 危险键 / 空键
  assert.strictEqual(applyAlertRuleDelta(disk as any, "__proto__", { symbol: "x", above: 1 }), null);
  assert.strictEqual(applyAlertRuleDelta(disk as any, "   ", { symbol: "x", above: 1 }), null);
  assert.strictEqual(applyAlertRuleDelta(disk as any, 123 as any, { symbol: "x", above: 1 }), null);
});

void test("R2026-12-P2-8 回归 - 设置面板消息分发全量分支：alerts 只接受按标的增量回写", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const { SettingsWebviewPanel, ALLOWED_CONFIG_KEYS, SECTION_STATUS_BAR_KEYS } = await import("../src/ui/settingsWebview.ts");

  // alerts 必须留在 updateSetting 白名单之外（整幅镜像覆写会覆盖用户未落盘编辑）
  assert.strictEqual(ALLOWED_CONFIG_KEYS.has("alerts"), false, "alerts 不得回到 updateSetting 白名单");
  assert.strictEqual(SECTION_STATUS_BAR_KEYS.size, 6, "板块级状态栏键集合必须由 MARKET_SECTIONS 派生");

  const listeners: Array<(msg: any) => any> = [];
  const originalPanel = vscode.window.createWebviewPanel;
  (vscode.window as any).createWebviewPanel = (...args: any[]) => {
    const panel = (originalPanel as any).apply(vscode.window, args);
    const origOn = panel.webview.onDidReceiveMessage.bind(panel.webview);
    panel.webview.onDidReceiveMessage = (listener: any) => {
      listeners.push(listener);
      return origOn(listener);
    };
    return panel;
  };

  const notified: Array<{ key: string; value: unknown }> = [];
  SettingsWebviewPanel.onDidUpdateSetting = (key: string, value: unknown) => {
    notified.push({ key, value });
  };

  const fire = async (msg: any) => {
    for (const listener of listeners) {
      await listener(msg);
    }
    // guardMessageHandler 返回 void；alerts 增量现经串行写入链异步落盘，断言前先冲刷任务队列
    await new Promise((resolve) => setImmediate(resolve));
  };

  try {
    SettingsWebviewPanel.createOrShow(vscode.Uri.file("/mock/extension"));
    assert.ok(listeners.length > 0, "面板必须注册消息接收器");

    // 1. 整幅镜像回写：被白名单拒绝，磁盘不得出现任何 alerts
    await fire({ command: "updateSetting", key: "alerts", value: { "sh600519": { symbol: "sh600519", above: 1 } } });
    assert.strictEqual(readConfig().alerts["sh600519"], undefined, "updateSetting 不得写入 alerts");

    // 2. 按标的增量：写入规范键（大小写形态被归一）
    await fire({ command: "updateAlertRule", key: "SH600519", rule: { symbol: "SH600519", above: 1900, enabled: true } });
    assert.deepStrictEqual(Object.keys(readConfig().alerts), ["sh600519"]);
    assert.strictEqual(readConfig().alerts["sh600519"]?.above, 1900);

    // 3. 第二个标的增量不得覆盖第一个（这正是整幅镜像回写的失效模式）
    await fire({ command: "updateAlertRule", key: "hk00700", rule: { symbol: "hk00700", below: 280, enabled: true } });
    const both = readConfig().alerts;
    assert.strictEqual(both["sh600519"]?.above, 1900, "增量回写不得丢失其他标的的既有规则");
    // 港股键经 normalizeSymbolKey 归一（hk00700 → hk700），与轮询端取数键同源
    assert.strictEqual(both["hk700"]?.below, 280);
    assert.strictEqual(both["hk00700"], undefined, "同一标的不得留下前导零别名键");

    // 4. rule 传 null = 只删该标的，其余保留
    await fire({ command: "updateAlertRule", key: "hk00700", rule: null });
    const afterDelete = readConfig().alerts;
    assert.strictEqual(afterDelete["hk700"], undefined);
    assert.strictEqual(afterDelete["sh600519"]?.above, 1900);

    // 5. 危险键名被拒绝，不产生任何写入
    await fire({ command: "updateAlertRule", key: "__proto__", rule: { symbol: "__proto__", above: 1 } });
    assert.strictEqual(Object.prototype.hasOwnProperty.call(readConfig().alerts, "__proto__"), false);
    assert.strictEqual(({} as any).above, undefined);

    // 6. 内存先行：每次增量都会向后端广播同一份合并结果
    assert.ok(notified.some((n) => n.key === "alerts"));
  } finally {
    (vscode.window as any).createWebviewPanel = originalPanel;
    SettingsWebviewPanel.onDidUpdateSetting = undefined;
    SettingsWebviewPanel.currentPanel?.dispose();
  }
});

void test("P0-4 回归 - 老板键激活时导出/导入/恢复默认/清空自选一律静默拒绝", async () => {
  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  (vscode as any).__resetMock();

  await vscode.workspace.getConfiguration("marketlens").update(
    "watchlist",
    { "自选": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }] },
    vscode.ConfigurationTarget.Global
  );
  const config = readConfig();

  // 记录宿主交互面：老板键态下必须一次都不发生
  const calls: string[] = [];
  const originalSave = vscode.window.showSaveDialog;
  const originalOpen = vscode.window.showOpenDialog;
  const originalInfo = vscode.window.showInformationMessage;
  const originalWarning = vscode.window.showWarningMessage;
  (vscode.window as any).showSaveDialog = async () => {
    calls.push("saveDialog");
    return vscode.Uri.file("/mock/backup.json");
  };
  (vscode.window as any).showOpenDialog = async () => {
    calls.push("openDialog");
    return [vscode.Uri.file("/mock/backup.json")];
  };
  (vscode.window as any).showInformationMessage = async (message: string) => {
    calls.push(`info:${message}`);
    return undefined;
  };
  (vscode.window as any).showWarningMessage = async (message: string) => {
    calls.push(`warning:${message}`);
    return undefined;
  };

  try {
    setMaskSnapshotSource(() => ({ bossKeyActive: true, maskMode: false }));
    assert.strictEqual(await exportSettingsToFile(config), false);
    assert.strictEqual(await importSettingsFromFile({}), false);
    // 破坏性命令同样必须静默：命令面板可直达这两个静态方法，此前无任何前置守卫
    assert.strictEqual(await SettingsWebviewPanel.restoreDefaults(), false);
    assert.strictEqual(await SettingsWebviewPanel.clearWatchlist(), false);
    // 注意：不要用 `assert.deepStrictEqual(calls, [])` 断言空数组——Node 的 assert 类型把
    // deepStrictEqual 声明成 `asserts actual is T`，空字面量推导为 `never[]` 会让后续
    // 对同一变量的元素访问全部塌成 never。用 length 断言即可。
    assert.strictEqual(calls.length, 0, "老板键激活期间不得弹出任何系统对话框，也不得有任何回显");
    assert.strictEqual(
      readConfig().watchlist["自选"]?.[0]?.symbol,
      "sh600519",
      "被拒绝的破坏性命令不得改动自选配置"
    );

    // 解除老板键后必须恢复原流程——守卫不能把功能整个封死
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    assert.strictEqual(await exportSettingsToFile(config), true);
    assert.strictEqual(calls.filter((c) => c === "saveDialog").length, 1);
    assert.ok(
      calls.some((c) => c.startsWith("info:✅")),
      "导出成功回执必须经 feedback.ts 的统一出口到达用户"
    );
  } finally {
    (vscode.window as any).showSaveDialog = originalSave;
    (vscode.window as any).showOpenDialog = originalOpen;
    (vscode.window as any).showInformationMessage = originalInfo;
    (vscode.window as any).showWarningMessage = originalWarning;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("R2026-12-P1-1 回归 - 设置面板 showLogs 入口与命令面板共用同一脱敏谓词", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  const harness = installWebviewMessageHarness();
  let showCalls = 0;
  const originalLoggerShow = logger.show;
  (logger as any).show = () => {
    showCalls++;
  };

  try {
    SettingsWebviewPanel.createOrShow(vscode.Uri.file("/mock/extension"));
    assert.ok(harness.listenerCount() > 0, "面板必须注册消息接收器");

    // 1. 对照组：常态下 webview 入口必须放行，守卫不能把功能整个封死
    await harness.fire({ command: "showLogs" });
    assert.strictEqual(showCalls, 1, "常态下设置面板必须能打开运行日志");

    // 2. 仅 maskMode（无老板键）：旧实现只看老板键，这里就是漏网入口
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    const refused = await withCapturedConsole(async () => {
      await harness.fire({ command: "showLogs" });
    });
    assert.strictEqual(showCalls, 1, "简洁展示模式下 webview 入口不得打开运行日志");
    assert.ok(refused.join("\n").includes("拒绝打开运行日志"), refused.join("\n"));

    // 3. 仅老板键：与命令面板入口同为一票否决
    setMaskSnapshotSource(() => ({ bossKeyActive: true, maskMode: false }));
    await harness.fire({ command: "showLogs" });
    assert.strictEqual(showCalls, 1, "老板键激活期间 webview 入口不得打开运行日志");

    // 4. 两个脱敏来源同时解除后必须恢复可用
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await harness.fire({ command: "showLogs" });
    assert.strictEqual(showCalls, 2, "解除脱敏后必须恢复放行");
  } finally {
    (logger as any).show = originalLoggerShow;
    harness.uninstall();
    SettingsWebviewPanel.currentPanel?.dispose();
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("R2026-12-P1-2 回归 - 设置面板拦截分支的日志只落不可逆标签，处理器 reject 一律收敛", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  const harness = installWebviewMessageHarness();

  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onRejection);

  try {
    SettingsWebviewPanel.createOrShow(vscode.Uri.file("/mock/extension"));
    assert.ok(harness.listenerCount() > 0, "面板必须注册消息接收器");

    // 1. 被拒的预警键即标的身份，属于「自选内容不得写入日志」范围：只留 sha1 短标签
    const alertKeyLines = await withCapturedConsole(async () => {
      await harness.fire({ command: "updateAlertRule", key: "__proto__", rule: { symbol: "sh600519", above: 1900 } });
    });
    const alertKeyLog = alertKeyLines.join("\n");
    assert.ok(alertKeyLog.includes("拒绝非法预警标的键"), alertKeyLog);
    assert.ok(
      !alertKeyLog.includes("__proto__") && !alertKeyLog.includes("sh600519"),
      `拦截日志不得回显键名与标的代码: ${alertKeyLog}`
    );
    assert.match(alertKeyLog, /拒绝非法预警标的键: #[0-9a-f]{6}/, alertKeyLog);

    // 2. 非 HTTP(S) 外链：URL 本体同样只留标签
    const urlLines = await withCapturedConsole(async () => {
      await harness.fire({ command: "openExternal", url: "vscode://file/C:/Users/me/settings.json" });
    });
    const urlLog = urlLines.join("\n");
    assert.ok(urlLog.includes("拦截到非白名单外部链接请求"), urlLog);
    assert.match(urlLog, /拦截到非白名单外部链接请求: #[0-9a-f]{6}/, urlLog);
    assert.ok(!urlLog.includes("settings.json") && !urlLog.includes("vscode://"), `日志不得回显原始 URL: ${urlLog}`);

    // 3. 处理器内部抛错必须被 guardMessageHandler 接住：既不冒未处理拒绝，也不炸掉面板
    const thrownLines = await withCapturedConsole(async () => {
      await harness.fire({
        get command() {
          throw new Error("宿主报文解析异常");
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    assert.ok(
      thrownLines.join("\n").includes("设置面板消息处理异常"),
      `异常必须收敛为日志: ${thrownLines.join("\n")}`
    );
  } finally {
    process.off("unhandledRejection", onRejection);
    harness.uninstall();
    SettingsWebviewPanel.currentPanel?.dispose();
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }

  assert.deepStrictEqual(rejections, [], `存在未被接住的 Promise 拒绝（AGENTS.md §5.6）: ${String(rejections[0])}`);
});

void test("R2026-12-P1-3 回归 - 设置面板与备份导入的代理地址全部走同一规范化出口", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  const harness = installWebviewMessageHarness();

  try {
    SettingsWebviewPanel.createOrShow(vscode.Uri.file("/mock/extension"));

    // 1. 全局代理：socks5:// 形态必须在落盘前被纠偏，否则内存段与磁盘段是两种形态
    await harness.fire({ command: "updateSetting", key: "proxyUrl", value: " socks5://127.0.0.1:10808/ " });
    const afterGlobal = readConfig();
    assert.strictEqual(afterGlobal.proxyUrl, "http://127.0.0.1:10808", afterGlobal.proxyUrl);
    assert.strictEqual(
      afterGlobal.fund.proxyUrl,
      "http://127.0.0.1:10808",
      "批量下发到各板块的值同样必须是规范形态"
    );

    // 2. 板块级代理：留空 = 继承全局，必须原样保留；非空必须规范化
    await harness.fire({ command: "updateSetting", key: "binance.proxyUrl", value: "http://proxy.corp.example:3128/" });
    assert.strictEqual(readConfig().binance.proxyUrl, "http://proxy.corp.example:3128", readConfig().binance.proxyUrl);
    await harness.fire({ command: "updateSetting", key: "alpha.proxyUrl", value: "   " });
    // readConfig 会把空白派生为继承的全局代理，故须查原始落盘值：
    // 空白必须原样保留，不得被写成规范化后的默认地址（否则继承语义丢失）。
    assert.strictEqual(
      vscode.workspace.getConfiguration("marketlens").get<string>("alpha.proxyUrl"),
      "   ",
      "空白输入表示继承，不得被写成规范化后的默认地址"
    );
    assert.strictEqual(readConfig().alpha.proxyUrl, "http://127.0.0.1:10808", "空白板块代理读取时继承全局");

    // 2b. 远程不安全协议与远程认证代理必须被拒绝且不落盘（S-3 / P-1）
    const binanceBeforeReject = readConfig().binance.proxyUrl;
    await harness.fire({ command: "updateSetting", key: "binance.proxyUrl", value: "https://proxy.corp.example:3128/" });
    assert.strictEqual(readConfig().binance.proxyUrl, binanceBeforeReject, "远程 https 代理必须被拒绝，保持原值");
    await harness.fire({ command: "updateSetting", key: "binance.proxyUrl", value: "socks5://proxy.corp.example:1080" });
    assert.strictEqual(readConfig().binance.proxyUrl, binanceBeforeReject, "远程 socks 代理必须被拒绝，保持原值");
    await harness.fire({ command: "updateSetting", key: "binance.proxyUrl", value: "http://user:pass@proxy.corp.example:8080" });
    assert.strictEqual(readConfig().binance.proxyUrl, binanceBeforeReject, "远程认证代理必须被拒绝，保持原值");

    // 3. 备份链路：异形代理经导出→导入这一整条外部 JSON 往返后，必须被规范化落盘
    const vcfg = vscode.workspace.getConfiguration("marketlens");
    await vcfg.update("proxyUrl", "socks5://127.0.0.1:7890", vscode.ConfigurationTarget.Global);
    await vcfg.update("aShare.proxyUrl", "https://proxy.corp.example:3128/", vscode.ConfigurationTarget.Global);
    await vcfg.update("usStock.proxyUrl", "8888", vscode.ConfigurationTarget.Global);
    assert.strictEqual(await exportSettingsToFile(readConfig()), true, "对照组：导出必须成功");

    await vcfg.update("proxyUrl", "http://127.0.0.1:10808", vscode.ConfigurationTarget.Global);
    await vcfg.update("aShare.proxyUrl", "http://127.0.0.1:10808", vscode.ConfigurationTarget.Global);
    await vcfg.update("usStock.proxyUrl", "http://127.0.0.1:10808", vscode.ConfigurationTarget.Global);
    const imported = await importSettingsFromFile({});
    assert.strictEqual(imported, true, "导入必须成功（测试宿主默认返回备份文件）");
    const cfg = readConfig();
    assert.strictEqual(cfg.proxyUrl, "http://127.0.0.1:7890", cfg.proxyUrl);
    assert.strictEqual(cfg.aShare.proxyUrl, "http://proxy.corp.example:3128", cfg.aShare.proxyUrl);
    assert.strictEqual(cfg.usStock.proxyUrl, "http://127.0.0.1:8888", cfg.usStock.proxyUrl);
  } finally {
    harness.uninstall();
    SettingsWebviewPanel.onDidUpdateSetting = undefined;
    SettingsWebviewPanel.currentPanel?.dispose();
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("R2026-12-P2-6 回归 - WatchlistOps 向导 happy path：输入校验 → 选组 → 命名 → 落盘", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  await vscode.workspace.getConfiguration("marketlens").update(
    "watchlist",
    { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }] },
    vscode.ConfigurationTarget.Global
  );

  const quoteCache = new Map<string, MarketItem>();
  quoteCache.set("sh600519", {
    id: "sh600519",
    symbol: "sh600519",
    name: "贵州茅台",
    type: "A_SHARE",
    price: 1800,
    changePercent: 1.5,
  });

  let lastRebuilt: any = null;
  const ops = new WatchlistOps({
    quoteCache,
    rebuildTree: (customWatchlist) => {
      lastRebuilt = customWatchlist;
    },
  });

  const originalInput = vscode.window.showInputBox;
  const originalPick = vscode.window.showQuickPick;
  const originalWarn = vscode.window.showWarningMessage;
  const warnings: string[] = [];
  (vscode.window as any).showWarningMessage = async (message: string) => {
    warnings.push(message);
    return undefined;
  };

  try {
    // 1. addItem：代码 → 自动识别分组 → 显示名 → 落盘
    (vscode.window as any).showInputBox = async (options: any) => {
      if (options?.prompt === "输入股票代码 / 币对 / 合约地址") {
        assert.strictEqual(options.validateInput?.("601318"), undefined, "合法 A 股代码不得被即时校验拦下");
        assert.ok(options.validateInput?.("not-a-code"), "非法输入必须被即时校验拦下");
        return "601318";
      }
      return "中国平安";
    };
    (vscode.window as any).showQuickPick = async (items: any[]) => {
      assert.ok(Array.isArray(items) && items.length > 0, "选组 QuickPick 必须带候选分组");
      return items[0]; // 自动识别出的默认分组
    };

    await ops.addItem();

    const added = readConfig().watchlist["A股"] ?? [];
    assert.strictEqual(added.length, 2, "向导必须把新标的落到自动识别的分组");
    const newItem = added[1];
    assert.ok(newItem && /601318$/.test(newItem.symbol), `标的代码需带交易所前缀: ${newItem?.symbol}`);
    assert.strictEqual(newItem?.name, "中国平安", "显示名必须采纳用户输入而非裸代码");
    assert.strictEqual(newItem?.type, "A_SHARE");
    assert.ok(lastRebuilt, "写入配置后必须主动重建树视图，与 pinToTop/removeItem 行为一致");

    // 2. 重复添加：只提示不重复写入
    await ops.addItem();
    assert.strictEqual(warnings.length, 1, `重复添加必须给出提示: ${warnings.join(" / ")}`);
    assert.strictEqual((readConfig().watchlist["A股"] ?? []).length, 2, "重复添加不得写入第二条");

    // 3. 取消第一步输入：向导必须整条退出，不留任何副作用
    (vscode.window as any).showInputBox = async () => undefined;
    await ops.addItem();
    assert.strictEqual((readConfig().watchlist["A股"] ?? []).length, 2, "取消添加不得改动配置");

    // 4. setHolding 无 node 入口：从全量自选 QuickPick 里选中后写成本/数量
    (vscode.window as any).showInputBox = async (options: any) => {
      if (String(options?.prompt ?? "").startsWith("请输入买入成本单价")) return "1600";
      if (String(options?.prompt ?? "").startsWith("请输入持仓数量")) return "100";
      return undefined;
    };
    (vscode.window as any).showQuickPick = async (items: any[]) => items[0];
    await ops.setHolding();

    const held = readConfig().watchlist["A股"]?.[0];
    assert.strictEqual(held?.symbol, "sh600519");
    assert.strictEqual(held?.cost, 1600, "无 node 入口的持仓向导必须把成本落盘");
    assert.strictEqual(held?.shares, 100, "无 node 入口的持仓向导必须把数量落盘");
  } finally {
    (vscode.window as any).showInputBox = originalInput;
    (vscode.window as any).showQuickPick = originalPick;
    (vscode.window as any).showWarningMessage = originalWarn;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("StatusBar 轮播平滑性：序号前置、超长名截断、数量变动保持标的连续索引", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const createdItems: Array<{ text: string; tooltip?: unknown; command?: string | undefined; show(): void; hide(): void; dispose(): void }> = [];
  const origCreate = vscode.window.createStatusBarItem;
  (vscode.window as any).createStatusBarItem = () => {
    const item = { text: "", tooltip: undefined as unknown, command: undefined as string | undefined, show() {}, hide() {}, dispose() {} };
    createdItems.push(item);
    return item;
  };

  try {
    const bar = new StatusBar({
      maskMode: false,
      colorNeutral: false,
      colorScheme: "redUpGreenDown",
    });
    const quoteBarItem = createdItems[0];
    bar.setCarouselConfig(3, 2);

    const ts = Date.now();
    const listA: MarketItem[] = [
      { id: "BTCUSDT", symbol: "BTCUSDT", name: "比特币超长名称测试展示", type: "CRYPTO", price: 65000, changePercent: 1.2, updateTime: ts },
      { id: "ETHUSDT", symbol: "ETHUSDT", name: "ETH", type: "CRYPTO", price: 3200, changePercent: 0.5, updateTime: ts },
      { id: "SOLUSDT", symbol: "SOLUSDT", name: "SOL", type: "CRYPTO", price: 150, changePercent: -0.3, updateTime: ts },
      { id: "BNBUSDT", symbol: "BNBUSDT", name: "BNB", type: "CRYPTO", price: 600, changePercent: 0.8, updateTime: ts },
      { id: "XRPUSDT", symbol: "XRPUSDT", name: "XRP", type: "CRYPTO", price: 0.6, changePercent: 0.2, updateTime: ts },
    ];
    bar.setQuotes(listA);

    // 1. 序号前置 & 超长名截断
    assert.ok(quoteBarItem.text.startsWith("$(graph-line) (1/5) "), `轮播序号应前置: ${quoteBarItem.text}`);
    assert.ok(quoteBarItem.text.includes("…"), `轮播模式下超长名称应截断: ${quoteBarItem.text}`);

    // 2. 模拟轮播推进到第 3 条 (SOLUSDT, index=2)
    (bar as any).carouselIndex = 2;
    (bar as any).render();
    assert.ok(quoteBarItem.text.startsWith("$(graph-line) (3/5) SOL "), `应展示第 3 条 SOL: ${quoteBarItem.text}`);

    // 3. 数量减少（例如开头的 BTCUSDT 因休市被过滤），SOLUSDT 仍在新列表第 2 条 (index=1)，不得跳回 (1/4)
    const listB = listA.slice(1);
    bar.setQuotes(listB);
    assert.strictEqual((bar as any).carouselIndex, 1, "数量变化时应保持指向原标的 SOLUSDT 的新索引");
    // 此时列表长度变化且索引重定位后，当前标的仍是 SOLUSDT，下一次渲染应显示 (2/4)
    (bar as any).render();
    assert.ok(quoteBarItem.text.startsWith("$(graph-line) (2/4) SOL "), `重定位后应继续展示 SOL: ${quoteBarItem.text}`);

    // 4. 若当前正在展示的标的被移除（仍保持 > inlineMax 的轮播状态），索引应钳制到有效范围并立即刷新
    const listC = listB.filter((q) => q.symbol !== "SOLUSDT");
    bar.setQuotes(listC);
    assert.strictEqual((bar as any).carouselIndex, 1, "当前标的被移除后索引应安全钳制在有效范围");
    assert.ok(quoteBarItem.text.startsWith("$(graph-line) (2/3) BNB "), `当前标的被移除后应立即渲染相邻标的: ${quoteBarItem.text}`);

    // 5. 手动刷新强制立即渲染：即使处于短间隔轮播中，forceRender=true 也应立即刷新当前标的报价
    const listCUpdated = listC.map((q) => (q.symbol === "BNBUSDT" ? { ...q, price: 688.88 } : q));
    bar.setQuotes(listCUpdated, true);
    assert.ok(quoteBarItem.text.includes("688.88"), `forceRender=true 必须立即更新当前展示标的报价: ${quoteBarItem.text}`);

    bar.dispose();
  } finally {
    (vscode.window as any).createStatusBarItem = origCreate;
  }
});

void test("WatchlistOps - 交互向导边界：持仓取消、无持仓清仓提示与脱敏拦截", async () => {
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const { readConfig } = await import("../src/utils/config.ts");

  const originalInput = vscode.window.showInputBox;
  const originalPick = vscode.window.showQuickPick;

  try {
    await vscode.workspace.getConfiguration("marketlens").update(
      "watchlist",
      { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }] },
      vscode.ConfigurationTarget.Global
    );
    const ops = new WatchlistOps({
      quoteCache: new Map(),
      rebuildTree: () => {},
    });

    // 1. setHolding 第一步选标的后在成本输入按 ESC 取消，不得写入成本
    (vscode.window as any).showQuickPick = async (items: any[]) => items[0];
    (vscode.window as any).showInputBox = async () => undefined;
    await ops.setHolding();
    const afterCancel = readConfig().watchlist["A股"]?.[0];
    assert.strictEqual(afterCancel?.cost, undefined, "取消成本输入后不得写入 cost");

    // 2. removeItem 无 node 入口在 QuickPick 取消，不得删掉标的
    (vscode.window as any).showQuickPick = async () => undefined;
    await ops.removeItem();
    assert.strictEqual(readConfig().watchlist["A股"]?.length, 1, "取消删除选择不得删掉标的");

    // 3. 脱敏状态下调用 setHolding / setAlert / removeItem 必须静默拒绝
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    let pickCalled = false;
    (vscode.window as any).showQuickPick = async () => {
      pickCalled = true;
      return undefined;
    };
    await ops.setHolding();
    await ops.setAlert();
    await ops.removeItem();
    assert.strictEqual(pickCalled, false, "脱敏状态下不得弹出任何操作选择框");
  } finally {
    (vscode.window as any).showInputBox = originalInput;
    (vscode.window as any).showQuickPick = originalPick;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("WatchlistOps.pinToTop - 无 node 入口必须从全自选 QuickPick 选择标的后置顶", async () => {
  (vscode as any).__resetMock();
  const { WatchlistOps } = await import("../src/watchlistOps.ts");

  // 写入初始自选（A股 2 个，按字母序 sh600519 → sh601398）
  await vscode.workspace.getConfiguration("marketlens").update(
    "watchlist",
    {
      "A股": [
        { symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" },
        { symbol: "sh601398", type: "A_SHARE", name: "工商银行" },
      ],
    },
    vscode.ConfigurationTarget.Global
  );

  const dummyCache = new Map<string, MarketItem>();
  const ops = new WatchlistOps({ quoteCache: dummyCache, rebuildTree: () => {} });

  // mock QuickPick 返回选中 sh600519（label=贵州茅台）
  const origQuickPick = vscode.window.showQuickPick;
  const pickedLabel = "贵州茅台";
  try {
    (vscode.window as any).showQuickPick = async (items: any[] | undefined, _opts: any) => {
      if (!items) return undefined;
      // 验证 QuickPick 构造的 allItems 包含两个自选标的
      assert.strictEqual(items.length, 2, "QuickPick 候选数必须等于自选数");
      const found = items.find((it) => it.label === pickedLabel);
      assert.ok(found, "QuickPick 必须包含自选标的");
      return found;
    };

    // 调用 pinToTop() 无参数——应走 QuickPick 选择分支，不是 node 分支
    await ops.pinToTop();

    // 验证 sh600519 被置顶到首位
    const cfg = readConfig().watchlist;
    assert.strictEqual(cfg["A股"]?.[0]?.symbol, "sh600519", "选中的标的必须置顶到首位");
    assert.strictEqual(cfg["A股"]?.length, 2, "置顶不能改变自选总数");
  } finally {
    (vscode.window as any).showQuickPick = origQuickPick;
  }
});

void test("WatchlistOps.pinToTop - 无 node 入口且自选为空时必须静默提示并不崩溃", async () => {
  (vscode as any).__resetMock();
  const { WatchlistOps } = await import("../src/watchlistOps.ts");

  // 写入空自选
  await vscode.workspace.getConfiguration("marketlens").update(
    "watchlist",
    {},
    vscode.ConfigurationTarget.Global
  );

  const dummyCache = new Map<string, MarketItem>();
  const ops = new WatchlistOps({ quoteCache: dummyCache, rebuildTree: () => {} });

  let infoMsgShown = false;
  const origShowInfo = vscode.window.showInformationMessage;
  try {
    vscode.window.showInformationMessage = async (msg: string) => {
      infoMsgShown = true;
      assert.ok(msg.includes("自选列表为空"), "空自选提示必须明确告知用户");
      return undefined;
    };

    // 不抛异常 + 不弹 QuickPick + 不改动配置
    await ops.pinToTop();

    assert.ok(infoMsgShown, "空自选 pinToTop 必须弹 info 提示");
    assert.strictEqual(
      Object.keys(readConfig().watchlist).length,
      0,
      "空自选 pinToTop 不得改动配置"
    );
  } finally {
    (vscode.window as any).showInformationMessage = origShowInfo;
  }
});

void test("WatchlistOps.setAlias - 无 node 入口、别名长度校验与落盘失败回显", async () => {
  (vscode as any).__resetMock();
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const { readConfig } = await import("../src/utils/config.ts");
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const originalPick = vscode.window.showQuickPick;
  const originalInput = vscode.window.showInputBox;
  const originalError = vscode.window.showErrorMessage;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const errors: string[] = [];
  let rebuilt: unknown;

  try {
    await vscode.workspace.getConfiguration("marketlens").update(
      "watchlist",
      {
        "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台", alias: "旧别名" }],
        "美股": [{ symbol: "usAAPL", type: "US_STOCK", name: "苹果" }],
      },
      vscode.ConfigurationTarget.Global
    );
    const ops = new WatchlistOps({
      quoteCache: new Map(),
      rebuildTree: (customWatchlist) => {
        rebuilt = customWatchlist;
      },
    });
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errors.push(msg);
      return undefined;
    };

    // 1. 无 node 入口：QuickPick 列出全部标的，选中后写入别名
    let picked: Array<{ symbol: string; description?: string }> = [];
    (vscode.window as any).showQuickPick = async (items: Array<{ symbol: string; description?: string }>) => {
      picked = items;
      return items.find((i) => i.symbol === "usAAPL");
    };
    (vscode.window as any).showInputBox = async (options: any) => {
      assert.strictEqual(options.value, "", "无别名标的不得预填");
      assert.strictEqual(options.validateInput("x".repeat(25)), "别名过长（最多 24 个字符）");
      assert.strictEqual(options.validateInput("x".repeat(24)), null);
      return "苹果别名";
    };
    await ops.setAlias();
    assert.strictEqual(picked.length, 2, "选择框必须覆盖全部分组的标的");
    assert.ok(String(picked[0]?.description).includes("别名: 旧别名"), "选择框必须标注已有别名");
    assert.strictEqual(readConfig().watchlist["美股"]?.[0]?.alias, "苹果别名");
    assert.ok(rebuilt, "写入配置后必须重建树视图");

    // 2. 落盘失败必须回显错误，不得静默
    (vscode.workspace as any).getConfiguration = (section?: string) => {
      const cfg = originalGetConfiguration(section);
      return {
        get: (key: string, defaultValue?: unknown) => cfg.get(key, defaultValue),
        inspect: (key: string) => cfg.inspect(key),
        update: async () => {
          throw new Error("模拟写入失败");
        },
      };
    };
    (vscode.window as any).showQuickPick = async (items: any[]) => items[0];
    (vscode.window as any).showInputBox = async () => "失败别名";
    await ops.setAlias();
    assert.ok(
      errors.some((e) => e.includes("设置别名失败") && e.includes("模拟写入失败")),
      `落盘失败必须回显: ${errors.join(" / ")}`
    );
  } finally {
    (vscode.workspace as any).getConfiguration = originalGetConfiguration;
    (vscode.window as any).showQuickPick = originalPick;
    (vscode.window as any).showInputBox = originalInput;
    (vscode.window as any).showErrorMessage = originalError;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("watchlist", undefined, vscode.ConfigurationTarget.Global);
    (vscode as any).__resetMock();
  }
});

void test("WatchlistOps.setHolding - 成本输入校验、输入 0 清仓与落盘失败回显", async () => {
  (vscode as any).__resetMock();
  const { readConfig } = await import("../src/utils/config.ts");
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const originalInput = vscode.window.showInputBox;
  const originalError = vscode.window.showErrorMessage;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const errors: string[] = [];

  try {
    await vscode.workspace.getConfiguration("marketlens").update(
      "watchlist",
      { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台", cost: 1500, shares: 200 }] },
      vscode.ConfigurationTarget.Global
    );

    const item: MarketItem = {
      id: "sh600519",
      symbol: "sh600519",
      name: "贵州茅台",
      type: "A_SHARE",
      price: 1800,
      changePercent: 1.5,
    };
    const ops = new WatchlistOps({
      quoteCache: new Map<string, MarketItem>([["sh600519", item]]),
      rebuildTree: () => {},
    });
    const node = new StockItem(
      item, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown", 1500, 200
    );
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errors.push(msg);
      return undefined;
    };

    // 1. 成本输入校验 + 输入 0 清除持仓
    (vscode.window as any).showInputBox = async (options: any) => {
      assert.strictEqual(options.validateInput(""), null, "留空必须放行");
      assert.strictEqual(options.validateInput("0"), null, "0 表示清除持仓，必须放行");
      assert.strictEqual(options.validateInput("-5"), "请输入合法的非负有效数字");
      assert.strictEqual(options.validateInput("abc"), "请输入合法的非负有效数字");
      return "0";
    };
    await ops.setHolding(node);
    const cleared = readConfig().watchlist["A股"]?.[0];
    assert.strictEqual(cleared?.cost, undefined, "输入 0 必须清除成本");
    assert.strictEqual(cleared?.shares, undefined, "输入 0 必须清除数量");

    // 2. 落盘失败必须回显错误，不得静默
    (vscode.workspace as any).getConfiguration = (section?: string) => {
      const cfg = originalGetConfiguration(section);
      return {
        get: (key: string, defaultValue?: unknown) => cfg.get(key, defaultValue),
        inspect: (key: string) => cfg.inspect(key),
        update: async () => {
          throw new Error("模拟写入失败");
        },
      };
    };
    (vscode.window as any).showInputBox = async () => "0";
    await ops.setHolding(node);
    assert.ok(
      errors.some((e) => e.includes("清除持仓失败") && e.includes("模拟写入失败")),
      `清仓落盘失败必须回显: ${errors.join(" / ")}`
    );
  } finally {
    (vscode.workspace as any).getConfiguration = originalGetConfiguration;
    (vscode.window as any).showInputBox = originalInput;
    (vscode.window as any).showErrorMessage = originalError;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("watchlist", undefined, vscode.ConfigurationTarget.Global);
    (vscode as any).__resetMock();
  }
});

void test("WatchlistOps.setAlert - 清除与保存预警的落盘失败必须回显", async () => {
  (vscode as any).__resetMock();
  const { readConfig } = await import("../src/utils/config.ts");
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const originalPick = vscode.window.showQuickPick;
  const originalInput = vscode.window.showInputBox;
  const originalError = vscode.window.showErrorMessage;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const errors: string[] = [];

  try {
    await vscode.workspace.getConfiguration("marketlens").update(
      "watchlist",
      { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }] },
      vscode.ConfigurationTarget.Global
    );
    await vscode.workspace.getConfiguration("marketlens").update(
      "alerts",
      { sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1900, enabled: true } },
      vscode.ConfigurationTarget.Global
    );

    const item: MarketItem = {
      id: "sh600519",
      symbol: "sh600519",
      name: "贵州茅台",
      type: "A_SHARE",
      price: 1800,
      changePercent: 1.5,
    };
    const ops = new WatchlistOps({
      quoteCache: new Map<string, MarketItem>([["sh600519", item]]),
      rebuildTree: () => {},
    });
    const node = new StockItem(item, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown");
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errors.push(msg);
      return undefined;
    };

    // 1. 选择「清除此标的预警」必须走增量契约删掉该标的规则
    (vscode.window as any).showQuickPick = async (items: Array<{ action: string }>) =>
      items.find((i) => i.action === "clear");
    await ops.setAlert(node);
    assert.strictEqual(
      readConfig().alerts["sh600519"],
      undefined,
      "清除预警必须删除该标的规则"
    );

    // 2. 落盘失败：清除与保存两条链路都必须回显
    await originalGetConfiguration("marketlens").update(
      "alerts",
      { sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1900, enabled: true } },
      vscode.ConfigurationTarget.Global
    );
    (vscode.workspace as any).getConfiguration = (section?: string) => {
      const cfg = originalGetConfiguration(section);
      return {
        get: (key: string, defaultValue?: unknown) => cfg.get(key, defaultValue),
        inspect: (key: string) => cfg.inspect(key),
        update: async () => {
          throw new Error("模拟写入失败");
        },
      };
    };

    (vscode.window as any).showQuickPick = async (items: Array<{ action: string }>) =>
      items.find((i) => i.action === "clear");
    await ops.setAlert(node);

    (vscode.window as any).showQuickPick = async (items: Array<{ action: string }>) =>
      items.find((i) => i.action === "above");
    (vscode.window as any).showInputBox = async (options: any) => {
      assert.strictEqual(options.validateInput("0"), "请输入大于 0 的有效正数");
      assert.strictEqual(options.validateInput("abc"), "请输入大于 0 的有效正数");
      assert.strictEqual(options.validateInput("1900"), null);
      return "1900";
    };
    await ops.setAlert(node);

    assert.ok(
      errors.some((e) => e.includes("清除预警失败")),
      `清除落盘失败必须回显: ${errors.join(" / ")}`
    );
    assert.ok(
      errors.some((e) => e.includes("保存预警失败")),
      `保存落盘失败必须回显: ${errors.join(" / ")}`
    );
  } finally {
    (vscode.workspace as any).getConfiguration = originalGetConfiguration;
    (vscode.window as any).showQuickPick = originalPick;
    (vscode.window as any).showInputBox = originalInput;
    (vscode.window as any).showErrorMessage = originalError;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("watchlist", undefined, vscode.ConfigurationTarget.Global);
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("alerts", undefined, vscode.ConfigurationTarget.Global);
    (vscode as any).__resetMock();
  }
});

void test("I-1 回归 - importSettingsFromFile 写盘中途失败时必须回滚已写入的配置键", async () => {
  (vscode as any).__resetMock();
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

  const cfg = vscode.workspace.getConfiguration("marketlens");
  const initialWatchlist = { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }] };
  await cfg.update("watchlist", initialWatchlist, vscode.ConfigurationTarget.Global);
  await cfg.update("refreshInterval", 5000, vscode.ConfigurationTarget.Global);

  const backupJson = JSON.stringify({
    version: "1.4.5",
    exportedAt: "2026-12-09T00:00:00.000Z",
    schemaVersion: 1,
    settings: {
      watchlist: { "美股": [{ symbol: "usAAPL", type: "US_STOCK", name: "苹果" }] },
      refreshInterval: 10000,
      maskMode: true,
    },
  });
  (vscode as any).__setMockFile("/mock/backup.json", backupJson);

  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const originalShowError = vscode.window.showErrorMessage;
  const originalShowWarning = vscode.window.showWarningMessage;
  const errors: string[] = [];
  (vscode.window as any).showWarningMessage = async () => "确认导入";
  (vscode.window as any).showErrorMessage = async (msg: string) => {
    errors.push(msg);
    return undefined;
  };

  let updateCalls = 0;
  (vscode.workspace as any).getConfiguration = (section?: string) => {
    const real = originalGetConfiguration(section);
    return {
      get: (k: string, d?: unknown) => real.get(k, d),
      inspect: (k: string) => real.inspect(k),
      update: async (k: string, v: unknown, target?: vscode.ConfigurationTarget) => {
        updateCalls++;
        // 第 3 次写入（maskMode）模拟磁盘异常，前两次（watchlist、refreshInterval）已落盘
        if (updateCalls === 3) {
          throw new Error("模拟 settings.json 写入失败");
        }
        return real.update(k, v, target);
      },
    };
  };

  try {
    const ok = await importSettingsFromFile({});
    assert.strictEqual(ok, false, "写盘失败时导入必须返回 false");
    assert.strictEqual(errors.length, 1, "必须向用户弹出失败提示");

    const afterCfg = originalGetConfiguration("marketlens");
    assert.deepStrictEqual(
      afterCfg.get("watchlist"),
      initialWatchlist,
      "失败回滚后 watchlist 必须恢复导入前快照"
    );
    assert.strictEqual(
      afterCfg.get("refreshInterval"),
      5000,
      "失败回滚后 refreshInterval 必须恢复导入前快照"
    );
  } finally {
    (vscode.workspace as any).getConfiguration = originalGetConfiguration;
    (vscode.window as any).showErrorMessage = originalShowError;
    (vscode.window as any).showWarningMessage = originalShowWarning;
  }
});
