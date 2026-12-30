// test/glue-coverage.test.ts
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { activate, deactivate } from "../src/extension.ts";
import { SettingsWebviewPanel } from "../src/ui/settingsWebview.ts";
import { MarketPanoramaWebviewPanel } from "../src/ui/panoramaWebview.ts";
import { resetIpoCache, setCachedIpoForTesting } from "../src/services/ipoService.ts";
import { setFxRateFetcherForTesting } from "../src/services/fxRateService.ts";
import { setCustomHttpExecutor } from "../src/services/network.ts";
import { getMaskSnapshot, setMaskSnapshotSource } from "../src/utils/feedback.ts";
import { GroupItem, StockItem } from "../src/ui/watchlistProvider.ts";

void test("extension.ts - onDidUpdateSetting 全分支、配置防抖刷新、可见性退出老板键与 deactivate 清理", async () => {
  (vscode as any).__resetMock();
  setCachedIpoForTesting([]);
  setFxRateFetcherForTesting(async () => undefined);
  setCustomHttpExecutor(async () => ({ status: 200, statusText: "OK", headers: {}, data: "" }));

  const origOnDidChangeConfig = vscode.workspace.onDidChangeConfiguration;
  const origCreateTreeView = vscode.window.createTreeView;
  let configListener: ((e: vscode.ConfigurationChangeEvent) => void) | undefined;
  let visibilityListener: ((e: vscode.TreeViewVisibilityChangeEvent) => void) | undefined;

  (vscode.workspace as any).onDidChangeConfiguration = (
    listener: (e: vscode.ConfigurationChangeEvent) => void
  ) => {
    configListener = listener;
    return { dispose: () => {} };
  };
  (vscode.window as any).createTreeView = (viewId: string, options: any) => {
    const tv = origCreateTreeView.call(vscode.window, viewId, options);
    if (viewId === "marketlens.watchlist") {
      (tv as any).onDidChangeVisibility = (listener: (e: vscode.TreeViewVisibilityChangeEvent) => void) => {
        visibilityListener = listener;
        return { dispose: () => {} };
      };
    }
    return tv;
  };

  const subscriptions: vscode.Disposable[] = [];
  const stateMap = new Map<string, unknown>();
  const mockContext: any = {
    subscriptions,
    extensionUri: vscode.Uri.file("/mock/extension"),
    globalState: {
      get: (k: string, def?: unknown) => (stateMap.has(k) ? stateMap.get(k) : def),
      update: async (k: string, v: unknown) => {
        stateMap.set(k, v);
      },
    },
  };

  try {
    await activate(mockContext);
    assert.ok(SettingsWebviewPanel.onDidUpdateSetting, "激活后必须注入 SettingsWebviewPanel.onDidUpdateSetting");
    assert.ok(configListener, "激活后必须注册 onDidChangeConfiguration 监听器");
    assert.ok(visibilityListener, "激活后必须注册 onDidChangeVisibility 监听器");

    const update = SettingsWebviewPanel.onDidUpdateSetting!;

    // 1. 覆盖全局设置即时同步分支
    update("statusBar.enabled", false);
    update("statusBar.compact", true);
    update("statusBar.carouselInterval", 5);
    update("statusBar.inlineMax", 2);
    update("autoCollapseClosedGroups", false);
    update("autoVolatilityAlert", false);
    update("colorNeutral", true);
    update("colorScheme", "greenUpRedDown");
    update("autoRefresh", false);
    update("refreshInterval", 10000);
    update("proxyPort", 7890);
    update("proxyUrl", "http://127.0.0.1:7891");
    update("proxyUrl", "socks5://evil.example.com:1080"); // 不安全代理应被拦截保持旧值
    update("alertNotificationMode", "both");
    update("alertCooldownMinutes", 30);
    update("ipoReminder.enabled", false);
    update("ipoReminder.includeAShare", false);
    update("ipoReminder.includeConvertibleBond", false);
    update("ipoReminder.includeHkShare", false);
    update("portfolio.baseCurrency", "USD");
    update("portfolio.sidebarSummaryEnabled", false);

    // 2. 覆盖板块级设置分支
    update("aShare.enabled", false);
    update("aShare.statusBar", true);
    update("aShare.statusBar", false);
    update("binance.proxyUrl", "http://127.0.0.1:10809");
    update("binance.proxyUrl", "https://remote.example.com:443"); // 不安全板块代理应被拦截

    // 3. 覆盖 watchlist / alerts / importSettings / restoreDefaults 分支
    update("watchlist", { "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }] });
    update("alerts", { sh600519: { symbol: "sh600519", enabled: true, above: 2000 } });
    update("importSettings", { groupSortModes: { "A股": "changeDesc" } });
    update("restoreDefaults", true);

    // 4. 老板键激活期间，修改 maskMode 应自动退出老板键；重开看板可见性也应自动退出老板键
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    assert.strictEqual(getMaskSnapshot().bossKeyActive, true);
    update("maskMode", true);
    assert.strictEqual(getMaskSnapshot().bossKeyActive, false, "设置面板修改 maskMode 必须退出老板键");
    assert.strictEqual(getMaskSnapshot().maskMode, true);

    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    assert.strictEqual(getMaskSnapshot().bossKeyActive, true);
    visibilityListener!({ visible: false });
    assert.strictEqual(getMaskSnapshot().bossKeyActive, true, "视图不可见时不得退出老板键");
    visibilityListener!({ visible: true });
    assert.strictEqual(getMaskSnapshot().bossKeyActive, false, "视图重新可见时必须自动退出老板键");

    // 5. 测试 onDidChangeConfiguration：maskMode 即时同步（不进防抖）+ 网络/配色防抖 flushConfigChange
    await vscode.workspace.getConfiguration("marketlens").update("maskMode", false, vscode.ConfigurationTarget.Global);
    await vscode.workspace.getConfiguration("marketlens").update("colorNeutral", true, vscode.ConfigurationTarget.Global);
    configListener!({
      affectsConfiguration: (section: string) =>
        section === "marketlens" ||
        section === "marketlens.maskMode" ||
        section === "marketlens.colorScheme" ||
        section === "marketlens.proxyUrl",
    });
    assert.strictEqual(getMaskSnapshot().maskMode, false, "maskMode 配置变更必须绕过防抖即时同步");

    // 等待 50ms 防抖触发 flushConfigChange
    await new Promise((r) => setTimeout(r, 90));
  } finally {
    deactivate();
    (vscode.workspace as any).onDidChangeConfiguration = origOnDidChangeConfig;
    (vscode.window as any).createTreeView = origCreateTreeView;
    setCustomHttpExecutor(undefined);
    setFxRateFetcherForTesting(undefined);
    resetIpoCache();
    MarketPanoramaWebviewPanel.closeIfVisible();
    SettingsWebviewPanel.currentPanel?.dispose();
  }
});

void test("commands/index.ts - 命令分支全覆盖（行情中心、今日预警、展开、复制、快捷键、分组刷新）", async () => {
  (vscode as any).__resetMock();
  setCachedIpoForTesting([]);
  setFxRateFetcherForTesting(async () => undefined);
  setCustomHttpExecutor(async () => ({ status: 200, statusText: "OK", headers: {}, data: "" }));

  const subscriptions: vscode.Disposable[] = [];
  const mockContext: any = {
    subscriptions,
    extensionUri: vscode.Uri.file("/mock/extension"),
    globalState: {
      get: () => undefined,
      update: async () => {},
    },
  };

  try {
    await activate(mockContext);

    // 行情中心：常态打开 + 脱敏态拒绝
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.commands.executeCommand("marketlens.showMarketPanorama");
    assert.ok(MarketPanoramaWebviewPanel.currentPanel, "常态下应打开行情中心面板");
    MarketPanoramaWebviewPanel.closeIfVisible();

    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    await vscode.commands.executeCommand("marketlens.showMarketPanorama");
    assert.strictEqual(MarketPanoramaWebviewPanel.currentPanel, undefined, "脱敏态下不得打开行情中心面板");

    const getCalls = () =>
      (vscode as any).__getMockCalls() as { api: string; args: unknown[] }[];

    // 今日预警记录：脱敏态拦截 + 常态空记录提示
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    await vscode.commands.executeCommand("marketlens.showTodayAlerts");
    assert.strictEqual(getCalls().length, 0, "脱敏态下查看今日预警不得弹出任何提示或选择框");
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.commands.executeCommand("marketlens.showTodayAlerts");
    assert.ok(
      getCalls().some((c) => c.api === "showInformationMessage" && String(c.args[0]).includes("今日暂无预警")),
      "常态且无触发记录时必须提示「今日暂无预警触发记录」"
    );

    // 打开快捷键、展开全部分组
    await vscode.commands.executeCommand("marketlens.openKeybindings");
    await vscode.commands.executeCommand("marketlens.expandAllGroups");

    // copyCode：老板键激活期必须静默拒绝写入剪贴板，常态必须真实写入
    // 守卫读的是 statusBar 真实状态与磁盘配置，不是脱敏快照源
    const stockNode = new StockItem(
      {
        id: "sh600519",
        symbol: "sh600519",
        name: "贵州茅台",
        price: 1500,
        change: 10,
        changePercent: 0.67,
        type: "A_SHARE",
      },
      "A股",
      "sh600519",
      false
    );
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    await vscode.commands.executeCommand("marketlens.copyCode", stockNode);
    assert.strictEqual(
      getCalls().filter((c) => c.api === "clipboard.writeText").length,
      0,
      "老板键激活期不得把标的代码写入剪贴板"
    );

    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    await vscode.commands.executeCommand("marketlens.copyCode", stockNode);
    assert.ok(
      getCalls().some((c) => c.api === "clipboard.writeText" && c.args[0] === "sh600519"),
      "常态下复制必须把标的代码写入剪贴板"
    );

    // 节点命令在老板键下的拦截守卫（pinToTop / removeItem / setAlert / setHolding）
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    // 本用例上文把脱敏快照源改成了静态桩，覆盖了 activate 注入的真实来源
    // （statusBar 老板键/maskMode）。走 isMasked() 的命令（addCommonIndices /
    // checkTodayIpo）读的是快照源，必须与真实老板键同步，否则测的是桩脱钩
    // 而非守卫本身；生产路径下快照源由 extension.ts 绑定真实状态。
    setMaskSnapshotSource(() => ({ bossKeyActive: true, maskMode: false }));
    const beforeGuard = getCalls().length;
    for (const id of [
      "marketlens.pinToTop",
      "marketlens.removeItem",
      "marketlens.setAlert",
      "marketlens.setHolding",
      "marketlens.toggleStatusBarItem",
      "marketlens.setAlias",
      "marketlens.addItem",
      "marketlens.addCommonIndices",
      "marketlens.checkTodayIpo",
    ]) {
      await vscode.commands.executeCommand(id, stockNode);
    }
    assert.strictEqual(
      getCalls().length,
      beforeGuard,
      "老板键激活期间节点命令与回显类命令必须保持完全静默"
    );
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));

    // refreshGroup 传入真实 GroupItem 节点
    const groupNode = new GroupItem("A股", [stockNode]);
    await vscode.commands.executeCommand("marketlens.refreshGroup", groupNode);

    // 导出/导入/清空/恢复默认命令：对话框必须真实弹出，避免「静默执行 / 静默无响应」回归
    await vscode.commands.executeCommand("marketlens.exportSettings");
    await vscode.commands.executeCommand("marketlens.importSettings");
    await vscode.commands.executeCommand("marketlens.clearWatchlist");
    await vscode.commands.executeCommand("marketlens.restoreDefaults");
    const apis = getCalls().map((c) => c.api);
    assert.ok(apis.includes("showSaveDialog"), "导出配置必须弹出保存对话框");
    assert.ok(apis.includes("showOpenDialog"), "导入配置必须弹出打开对话框");
    assert.ok(
      getCalls().filter((c) => c.api === "showWarningMessage").length >= 2,
      "清空自选与恢复默认必须各自弹出确认框"
    );
  } finally {
    deactivate();
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    setCustomHttpExecutor(undefined);
    setFxRateFetcherForTesting(undefined);
    resetIpoCache();
    MarketPanoramaWebviewPanel.closeIfVisible();
    SettingsWebviewPanel.currentPanel?.dispose();
  }
});

void test("commands/index.ts - 激活后实际注册的命令集合必须与 package.json contributes.commands 完全一致", async () => {
  (vscode as any).__resetMock();
  setCachedIpoForTesting([]);
  setFxRateFetcherForTesting(async () => undefined);
  setCustomHttpExecutor(async () => ({ status: 200, statusText: "OK", headers: {}, data: "" }));

  const subscriptions: vscode.Disposable[] = [];
  const mockContext: any = {
    subscriptions,
    extensionUri: vscode.Uri.file("/mock/extension"),
    globalState: {
      get: () => undefined,
      update: async () => {},
    },
  };

  try {
    await activate(mockContext);

    const registered = new Set<string>((vscode as any).__getRegisteredCommands());
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
      contributes: { commands: { command: string }[] };
    };
    const contributed = new Set<string>(pkg.contributes.commands.map((c) => c.command));

    assert.ok(registered.size > 0, "激活后必须注册到命令");
    for (const id of contributed) {
      assert.ok(registered.has(id), `package.json 声明了 ${id}，但激活后未注册（菜单/快捷键点击将静默无响应）`);
    }
    for (const id of registered) {
      assert.ok(contributed.has(id), `激活后注册了未在 package.json 声明的命令 ${id}`);
    }
  } finally {
    deactivate();
    setCustomHttpExecutor(undefined);
    setFxRateFetcherForTesting(undefined);
    resetIpoCache();
    MarketPanoramaWebviewPanel.closeIfVisible();
    SettingsWebviewPanel.currentPanel?.dispose();
  }
});
