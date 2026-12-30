// test/unit-alert-manager.test.ts
// 预警中心（AlertManager）的阈值触发、冷却防轰炸、脱敏守卫、异动提醒与历史记录契约测试。
import assert from "node:assert";
import test from "node:test";
import * as vscode from "vscode";

import { AlertManager, DEFAULT_ALERT_COOLDOWN_MINUTES, resolveAlertCooldownMinutes } from "../src/services/alertManager.ts";
import { sanitizeAlerts, applyAlertRuleDelta } from "../src/utils/configSanitize.ts";
import { getSettingsWebviewHtml } from "../src/ui/settingsHtml.ts";

// 本文件不激活扩展，但预警通知的按钮会派发这两个已声明命令。
// mock 对「package.json 已声明却未注册」的命令会抛错（防止命令丢失被静默吞掉），这里注册桩命令承接。
vscode.commands.registerCommand("marketlens.showTodayAlerts", () => undefined);
vscode.commands.registerCommand("marketlens.openSettings", () => undefined);

// 预警只在对应市场开市时评估：把时钟固定在 2026-12-16（周三）盘中，避免测试随真实日期/时段漂移。
// A 股：10:00 北京时间；美股：10:00 美东时间（冬令时 EST）。
const A_SHARE_OPEN_TS = Date.UTC(2026, 11, 16, 2, 0, 0);
const US_OPEN_TS = Date.UTC(2026, 11, 16, 15, 0, 0);

function mockClock(t: { mock: { timers: unknown } }, now: number): { tick(ms: number): void; setTime(ms: number): void } {
  // Node 20.4+ 的 MockTimers.enable 才支持对象形式 { apis }；@types/node 18 只声明了数组形式 enable(timers?)。
  const mockTimers = t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
    tick(ms: number): void;
    setTime(ms: number): void;
  };
  mockTimers.enable({ apis: ["Date"], now });
  return mockTimers;
}

void test("AlertManager - 价格上限突破预警 (above > threshold)", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };

  const quotes: any[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1850, changePercent: 2.5 },
    { id: "sz000001", symbol: "sz000001", name: "平安银行", price: 12, changePercent: 0.5 },
  ];

  const events = manager.checkQuotes(quotes, config);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].symbolKey, "sh600519");
  assert.strictEqual(events[0].type, "above");
  assert.strictEqual(events[0].currentValue, 1850);
  assert.strictEqual(events[0].thresholdValue, 1800);

  // 未突破上限不触发
  manager.resetCooldown();
  const belowThresholdQuotes: any[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1799, changePercent: -0.5 },
  ];
  const noEvents = manager.checkQuotes(belowThresholdQuotes, config);
  assert.strictEqual(noEvents.length, 0);
});

void test("AlertManager - 价格下限跌破预警 (below < threshold)", () => {
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      btcusdt: { symbol: "BTCUSDT", name: "比特币", below: 60000, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };

  const breachedQuotes: any[] = [
    { id: "BTCUSDT", symbol: "BTCUSDT", name: "比特币", price: 59500, changePercent: -3.2 },
  ];
  const events = manager.checkQuotes(breachedQuotes, config);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, "below");
  assert.strictEqual(events[0].currentValue, 59500);
  assert.strictEqual(events[0].thresholdValue, 60000);

  // 未跌破下限不触发
  manager.resetCooldown();
  const safeQuotes: any[] = [
    { id: "BTCUSDT", symbol: "BTCUSDT", name: "比特币", price: 60001, changePercent: 0.1 },
  ];
  const noEvents = manager.checkQuotes(safeQuotes, config);
  assert.strictEqual(noEvents.length, 0);
});

void test("AlertManager - 单日剧烈涨跌幅绝对值预警 (|%| >= threshold)", (t) => {
  mockClock(t, US_OPEN_TS);
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      aapl: { symbol: "AAPL", name: "Apple", changePercent: 5.0, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };

  // 剧烈上涨
  const rallyQuotes: any[] = [
    { id: "AAPL", symbol: "AAPL", name: "Apple", price: 200, changePercent: 6.2 },
  ];
  const rallyEvents = manager.checkQuotes(rallyQuotes, config);
  assert.strictEqual(rallyEvents.length, 1);
  assert.strictEqual(rallyEvents[0].type, "changePercent");
  assert.strictEqual(rallyEvents[0].currentValue, 6.2);

  // 剧烈暴跌 (| -7.5% | >= 5.0%)
  manager.resetCooldown();
  const crashQuotes: any[] = [
    { id: "AAPL", symbol: "AAPL", name: "Apple", price: 170, changePercent: -7.5 },
  ];
  const crashEvents = manager.checkQuotes(crashQuotes, config);
  assert.strictEqual(crashEvents.length, 1);
  assert.strictEqual(crashEvents[0].type, "changePercent");
  assert.strictEqual(crashEvents[0].currentValue, -7.5);

  // 正常波动不触发
  manager.resetCooldown();
  const normalQuotes: any[] = [
    { id: "AAPL", symbol: "AAPL", name: "Apple", price: 185, changePercent: 3.1 },
  ];
  const normalEvents = manager.checkQuotes(normalQuotes, config);
  assert.strictEqual(normalEvents.length, 0);
});

void test("AlertManager - 冷却防轰炸机制与静音拦截", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };

  const quotes: any[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1850, changePercent: 2.5 },
  ];

  // 第一次触发
  const first = manager.checkQuotes(quotes, config);
  assert.strictEqual(first.length, 1);

  // 15分钟冷静期内再次检测同一标的：被内存冷却拦截，返回 0 条
  const second = manager.checkQuotes(quotes, config);
  assert.strictEqual(second.length, 0, "冷却期内应彻底静音拦截");

  // 手动重置冷却后，恢复触发
  manager.resetCooldown();
  const third = manager.checkQuotes(quotes, config);
  assert.strictEqual(third.length, 1, "重置冷却后恢复触发");

  // 手动设置静音
  manager.mute("sh600519", 15);
  const muted = manager.checkQuotes(quotes, config);
  assert.strictEqual(muted.length, 0, "手动静音后不触发");
});

void test("AlertManager - 老板键激活状态一票否决与静音守卫", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  let isBossActive = true;
  const mockStatusBar: any = {
    isBossKeyActive: () => isBossActive,
    flashAlert: () => {},
  };
  const manager = new AlertManager(mockStatusBar);
  const config: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true },
    },
    alertNotificationMode: "both",
    alertCooldownMinutes: 15,
  };

  const quotes: any[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1900, changePercent: 5.0 },
  ];

  // 老板键激活时：一票否决，绝对静音
  const suppressed = manager.checkQuotes(quotes, config);
  assert.strictEqual(suppressed.length, 0, "老板键状态下必须完全禁止触发预警");

  // 老板键退出后：恢复正常监测
  isBossActive = false;
  const resumed = manager.checkQuotes(quotes, config);
  assert.strictEqual(resumed.length, 1, "老板键退出后正常响应");
});

void test("AlertManager - 状态栏与通知通道联动分发", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  let flashedText = "";
  const mockStatusBar: any = {
    isBossKeyActive: () => false,
    flashAlert: (text: string) => { flashedText = text; },
  };
  const manager = new AlertManager(mockStatusBar);

  // 1. 仅通知通道 (notification)：不闪烁状态栏
  const configNotification: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };
  manager.checkQuotes([{ id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1850, changePercent: 1.0 }], configNotification);
  assert.strictEqual(flashedText, "", "notification 模式下不应触发状态栏闪烁");

  // 2. 状态栏通道 (statusBarOnly)：触发状态栏闪烁
  manager.resetCooldown();
  const configStatusBarOnly: any = {
    ...configNotification,
    alertNotificationMode: "statusBarOnly",
  };
  manager.checkQuotes([{ id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1850, changePercent: 1.0 }], configStatusBarOnly);
  assert.ok(flashedText.includes("突破预警") && flashedText.includes("贵州茅台"), "statusBarOnly 模式下必须调用 flashAlert");

  // 3. 简洁展示模式 (maskMode)：状态栏闪光必须被静默拦截，避免顶掉伪装文本
  manager.resetCooldown();
  flashedText = "";
  const configMasked: any = {
    ...configNotification,
    alertNotificationMode: "both",
    maskMode: true,
  };
  manager.checkQuotes([{ id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1850, changePercent: 1.0 }], configMasked);
  assert.strictEqual(flashedText, "", "简洁展示模式下状态栏闪光必须完全静默，避免顶掉伪装文本");
});

void test("AlertManager - 禁用开关与空配置容错保护", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const manager = new AlertManager();

  // 规则被禁用 enabled: false
  const configDisabled: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: false },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };
  const disabledEvents = manager.checkQuotes([{ id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1900, changePercent: 2.0 }], configDisabled);
  assert.strictEqual(disabledEvents.length, 0, "enabled: false 规则不应被触发");

  // 空预警字典或空行情
  assert.strictEqual(manager.checkQuotes([], configDisabled).length, 0);
  assert.strictEqual(manager.checkQuotes([{ symbol: "sh600519" } as any], { alerts: {} } as any).length, 0);
});

void test("AlertManager - 币对斜杠 (SOL/USDT vs SOLUSDT) 跨格式匹配预警", () => {
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      solusdt: { symbol: "SOL/USDT", name: "SOL", below: 110, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
  };

  const quotes: any[] = [
    { id: "SOLUSDT", symbol: "SOLUSDT", name: "SOL", price: 100, changePercent: -3.63 },
  ];

  const events = manager.checkQuotes(quotes, config);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, "below");
  assert.strictEqual(events[0].currentValue, 100);
});

void test("AlertManager 异动提醒 - 封板、炸板与滑动窗口短时急拉/跳水契约测试", async (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const { AlertManager } = await import("../src/services/alertManager.ts");
  const am = new AlertManager();

  const mockConfig = {
    alerts: {
      "sh600519": { symbol: "sh600519", enabled: true, above: 2000 },
      "sz000001": { symbol: "sz000001", enabled: true, rapidMove: 2.5 },
    },
    alertNotificationMode: "notification" as const,
    alertCooldownMinutes: 15,
  };

  // 1. 测试 A 股封板异动提醒 (limitUp)
  const quoteLimitUp = {
    id: "sh600519",
    name: "贵州茅台",
    symbol: "sh600519",
    type: "A_SHARE" as const,
    price: 1980.0,
    limitUp: 1980.0,
    changePercent: 10.0,
  };

  const events1 = am.checkQuotes([quoteLimitUp], mockConfig);
  const limitUpEvt = events1.find((e) => e.type === "limitUp");
  assert.ok(limitUpEvt, "首次达到涨停价必须触发 limitUp 封板提醒");
  assert.strictEqual(limitUpEvt.symbolKey, "sh600519");

  // 2. 再次同一价格刷新处于封板态，受冷却期保护不应重复触发
  const events2 = am.checkQuotes([quoteLimitUp], mockConfig);
  assert.strictEqual(events2.filter((e) => e.type === "limitUp").length, 0, "冷却期内不得重复触发封板提醒");

  // 3. 测试 A 股炸板（涨停打开）提醒 (limitUpBroken)
  const quoteLimitBroken = {
    ...quoteLimitUp,
    price: 1975.0, // 回落低于涨停价
  };
  const events3 = am.checkQuotes([quoteLimitBroken], mockConfig);
  const brokenEvt = events3.find((e) => e.type === "limitUpBroken");
  assert.ok(brokenEvt, "涨停打开回落时必须触发 limitUpBroken 炸板提醒");

  // 4. 测试 DEX 链上代币 5m 突变异动
  const quoteDex = {
    id: "0x123",
    name: "DEX_MEME",
    symbol: "0x123",
    type: "BSC_TOKEN" as const,
    price: 1.5,
    changePercent: 35.0,
    priceChangeMulti: {
      m5: 12.5, // 5 分钟暴涨 12.5%
    },
  };
  const mockConfigDex = {
    alerts: {
      "0x123": { symbol: "0x123", enabled: true },
    },
    alertNotificationMode: "notification" as const,
    alertCooldownMinutes: 15,
  };
  const eventsDex = am.checkQuotes([quoteDex], mockConfigDex);
  const dexRapid = eventsDex.find((e) => e.type === "rapidMove");
  assert.ok(dexRapid, "链上 5m 突变超过 10% 必须触发 rapidMove 异动提醒");
  assert.strictEqual(dexRapid.currentValue, 12.5);
});

void test("P1/P2 回归 - sanitizeAlerts 与 applyAlertRuleDelta 支持 rapidMove 字段并过滤非法值", () => {
  // 键必须是标的身份本身：sanitizeAlerts 会丢弃键与 symbol 不一致的规则（防身份串话）
  const dirty = {
    sh600519: { symbol: "sh600519", above: 2000, rapidMove: 5.5, enabled: true },
    sz000001: { symbol: "sz000001", rapidMove: 4.0, enabled: true },
    hk00700: { symbol: "hk00700", rapidMove: -3.0 },
    usAAPL: { symbol: "usAAPL", rapidMove: 0 },
    btcusdt: { symbol: "btcusdt", rapidMove: Number.POSITIVE_INFINITY },
  };
  const sanitized = sanitizeAlerts(dirty);
  assert.ok(sanitized["sh600519"], "包含 above 与 rapidMove 的规则必须保留");
  assert.strictEqual(sanitized["sh600519"]?.above, 2000);
  assert.strictEqual(sanitized["sh600519"]?.rapidMove, 5.5);

  assert.ok(sanitized["sz000001"], "仅设置 rapidMove 异动阈值的规则必须被正确保留");
  assert.strictEqual(sanitized["sz000001"]?.rapidMove, 4.0);

  assert.strictEqual(sanitized["hk00700"], undefined, "负数 rapidMove 必须剔除");
  assert.strictEqual(sanitized["usAAPL"], undefined, "0 阈值 rapidMove 必须剔除");
  assert.strictEqual(sanitized["btcusdt"], undefined, "Infinity 阈值 rapidMove 必须剔除");

  // 增量合并契约
  const merged = applyAlertRuleDelta(
    sanitized,
    "sz000001",
    { symbol: "sz000001", rapidMove: 6.8, enabled: true }
  );
  assert.ok(merged);
  assert.strictEqual(merged!["sz000001"]?.rapidMove, 6.8, "增量回写必须更新 rapidMove 阈值");
});

void test("P2 回归 - SettingsHtml 预警矩阵包含短时异动列与 alert-rapid 输入框", () => {
  const html = getSettingsWebviewHtml("nonce123", "1.3.9", "vscode-resource:", {
    alerts: {
      "sh600519": { symbol: "sh600519", rapidMove: 4.5, enabled: true },
    },
    watchlist: {
      "A股": [{ symbol: "sh600519", name: "贵州茅台" }],
    },
  } as any);

  assert.ok(html.includes("短时异动 |%|"), "表头必须包含短时异动列");
  assert.ok(html.includes("alert-rapid"), "必须渲染 alert-rapid 输入控件");
  assert.ok(html.includes("默认3.0%"), "必须具有默认3.0%占位符");
  assert.ok(html.includes("colspan=\"8\""), "必须使用 8 列跨列");
});

void test("AlertManager - 开箱异动监控、DEX自定义<5%阈值生效及今日预警记录持久化", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const storage = new Map<string, any>();
  const mockState: any = {
    get: (k: string) => storage.get(k),
    update: async (k: string, v: any) => { storage.set(k, v); },
  };
  const mgr = new AlertManager(undefined, mockState);

  // 1. 零规则开箱即盯：A 股涨停在 alerts 为空且 autoVolatilityAlert=true 时自动触发
  const aShareLimitUp: any = {
    id: "sh600519",
    symbol: "sh600519",
    name: "贵州茅台",
    type: "A_SHARE",
    price: 1980,
    changePercent: 10.0,
    limitUp: 1980,
  };
  const autoEvents = mgr.checkQuotes([aShareLimitUp], {
    alerts: {},
    autoVolatilityAlert: true,
    alertNotificationMode: "statusBarOnly",
  });
  assert.strictEqual(autoEvents.length, 1);
  assert.strictEqual(autoEvents[0]?.type, "limitUp");

  // 2. autoVolatilityAlert=false 且无规则时不触发
  const disabledAuto = mgr.checkQuotes(
    [{ ...aShareLimitUp, id: "sz000001", symbol: "sz000001", name: "平安银行" }],
    { alerts: {}, autoVolatilityAlert: false, alertNotificationMode: "statusBarOnly" }
  );
  assert.strictEqual(disabledAuto.length, 0);

  // 3. DEX 5m 默认阈值为 10%，且显式配置 <5%（如 2%）真实生效不被吞噬
  const dexDefaultLow: any = {
    id: "0xabc",
    symbol: "0xabc",
    name: "TestDex",
    type: "ALPHA_TOKEN",
    price: 1.0,
    changePercent: 6.0,
    priceChangeMulti: { m5: 6.0 },
  };
  assert.strictEqual(
    mgr.checkQuotes([dexDefaultLow], { alerts: {}, autoVolatilityAlert: true, alertNotificationMode: "statusBarOnly" }).length,
    0,
    "DEX 默认 5m 阈值为 10%，6% 不应触发"
  );

  const dexCustomEvents = mgr.checkQuotes([dexDefaultLow], {
    alerts: { "0xabc": { symbol: "0xabc", rapidMove: 2.0, enabled: true } },
    alertNotificationMode: "statusBarOnly",
  });
  assert.strictEqual(dexCustomEvents.length, 1, "DEX 显式设置 rapidMove=2.0 时，6% 必须真实触发");
  assert.strictEqual(dexCustomEvents[0]?.thresholdValue, 2.0);

  // 4. 今日预警记录按时间倒序返回并可从 globalState 恢复
  const history = mgr.getTodayAlertHistory();
  assert.strictEqual(history.length, 2);
  assert.strictEqual(history[0]?.symbol, "0xabc");
  assert.strictEqual(history[1]?.symbol, "sh600519");

  const restoredMgr = new AlertManager(undefined, mockState);
  assert.strictEqual(restoredMgr.getTodayAlertHistory().length, 2, "新实例应从 globalState 恢复今日预警记录");
});

void test("AlertHistoryProvider - 常驻今日预警侧边栏渲染、回调刷新与脱敏守卫", async (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const { AlertHistoryProvider } = await import("../src/ui/alertHistoryProvider.ts");

  let masked = false;
  const mgr = new AlertManager();
  let callbackCount = 0;
  const provider = new AlertHistoryProvider(
    () => mgr.getTodayAlertHistory(),
    () => masked
  );
  provider.onDidChangeTreeData(() => {
    callbackCount++;
  });
  mgr.onHistoryChangeCallback = () => {
    provider.refresh();
  };

  // 1. 初始为空时展示占位提示条目
  const emptyItems = provider.getChildren();
  assert.strictEqual(emptyItems.length, 1);
  assert.strictEqual(emptyItems[0]?.label, "今日暂无预警触发记录");

  // 2. 触发预警后自动回调刷新，且侧边栏渲染正确（含非可信 Tooltip）
  mgr.checkQuotes(
    [
      {
        id: "sh600519",
        symbol: "sh600519",
        name: "贵州[茅台]<script>",
        type: "A_SHARE",
        price: 1980,
        changePercent: 10.0,
        limitUp: 1980,
      },
    ],
    { alerts: {}, autoVolatilityAlert: true, alertNotificationMode: "statusBarOnly" }
  );
  assert.strictEqual(callbackCount, 1, "触发预警后必须自动通知侧边栏视图刷新");
  const populated = provider.getChildren();
  assert.strictEqual(populated.length, 1);
  assert.ok(String(populated[0]?.label).includes("[涨停封板] 贵州[茅台]<script> (sh600519)"));
  const tip = populated[0]?.tooltip as { isTrusted?: boolean; value?: string };
  assert.strictEqual(tip?.isTrusted, false, "Tooltip 必须保持非可信配置");
  assert.ok(tip?.value?.includes("贵州\\[茅台\\]&lt;script&gt;"), "Tooltip 中的外部标的名称必须经过 Markdown 转义");

  // 3. 脱敏/老板键激活时必须清空全部预警历史条目
  masked = true;
  assert.strictEqual(provider.getChildren().length, 0, "脱敏状态下不得暴露任何今日预警记录");

  provider.dispose();
});

void test("AlertManager - 规范化静音键可静音历史无前缀规则", (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      "600519": { symbol: "600519", name: "贵州茅台", above: 1800, enabled: true },
    },
    alertNotificationMode: "statusBarOnly",
    alertCooldownMinutes: 15,
    autoVolatilityAlert: false,
  };
  const quotes: any[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1900, changePercent: 2.0 },
  ];

  // 使用规范化后的完整代码静音，必须能拦住以历史无前缀键 "600519" 命中的规则
  manager.mute("sh600519", 15);
  const triggered = manager.checkQuotes(quotes, config);
  assert.strictEqual(triggered.length, 0, "按规范化代码静音后，历史无前缀规则同样不得触发");
});

// 2026-12-16（周三）17:20 北京时间：A 股已收盘（15:05 后），美股也未开市（04:20 ET，盘前未开始）。
const STOCK_CLOSED_TS = Date.UTC(2026, 11, 16, 9, 20, 0);
// 2026-12-17（周四）10:00 北京时间：A 股盘中，美股仍为 21:00 ET（isUSMarketOpen=false）。
const NEXT_A_SHARE_OPEN_TS = Date.UTC(2026, 11, 17, 2, 0, 0);

void test("AlertManager - 休市/收盘后陈旧收盘价不触发股票预警且不消耗冷却，7×24 加密资产不受影响", (t) => {
  const clock = mockClock(t, STOCK_CLOSED_TS);
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true },
      usAAPL: { symbol: "usAAPL", name: "苹果", above: 200, enabled: true },
      btcusdt: { symbol: "BTCUSDT", name: "比特币", above: 90000, enabled: true },
    },
    alertNotificationMode: "statusBarOnly",
    alertCooldownMinutes: 15,
    autoVolatilityAlert: false,
  };
  const quotes: any[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1900, changePercent: 2.0 },
    { id: "usAAPL", symbol: "usAAPL", name: "苹果", type: "US_STOCK", price: 220, changePercent: 1.0 },
    { id: "BTCUSDT", symbol: "BTCUSDT", name: "比特币", type: "CRYPTO", price: 100000, changePercent: 3.0 },
  ];

  // 收盘后首次评估（等价于关闭 stopOnMarketClosed 的轮询或手动强制刷新）：只允许 7×24 标的触发
  const closedEvents = manager.checkQuotes(quotes, config);
  assert.strictEqual(closedEvents.length, 1, "休市期间仅 7×24 加密资产可触发预警");
  assert.strictEqual(closedEvents[0]!.symbolKey, "btcusdt");
  assert.strictEqual(manager.isMuted("sh600519", "above"), false, "休市评估不得写入 A 股冷却");
  assert.strictEqual(manager.isMuted("usAAPL", "above"), false, "休市评估不得写入美股冷却");

  // 超过冷却周期后再次刷新：陈旧收盘价仍不得按冷却周期重复触发
  clock.tick(20 * 60 * 1000);
  const repeatEvents = manager.checkQuotes(quotes, config);
  assert.strictEqual(repeatEvents.length, 1, "休市期间反复刷新仍只允许 7×24 标的触发");
  assert.strictEqual(repeatEvents[0]!.symbolKey, "btcusdt");
  assert.strictEqual(manager.isMuted("sh600519", "above"), false);
  assert.strictEqual(manager.isMuted("usAAPL", "above"), false);

  // 次日 A 股开盘：同一报价立即触发（证明休市期间没有消耗冷却）
  clock.setTime(NEXT_A_SHARE_OPEN_TS);
  const openEvents = manager.checkQuotes(quotes, config);
  assert.ok(openEvents.some((e) => e.symbolKey === "sh600519" && e.type === "above"), "A 股开盘后应正常触发");
  assert.ok(!openEvents.some((e) => e.symbolKey === "usAAPL"), "同一时刻美股仍休市，不得触发美股预警");
});

void test("AlertManager - 午间休市不触发炸板也不改写封板跟踪状态，午后开盘仍可正常判定", (t) => {
  // 2026-12-16 10:00 / 12:00 / 13:05 北京时间（A 股上午盘 / 午间休市 / 下午盘）
  const clock = mockClock(t, A_SHARE_OPEN_TS);
  const manager = new AlertManager();
  const config: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", enabled: true },
    },
    alertNotificationMode: "statusBarOnly",
    alertCooldownMinutes: 15,
    // 封板/炸板属自动异动监控：关闭 autoVolatilityAlert 时不评估，本用例须开启
    autoVolatilityAlert: true,
  };
  const baseQuote: any = {
    id: "sh600519",
    symbol: "sh600519",
    name: "贵州茅台",
    type: "A_SHARE",
    limitUp: 10,
    changePercent: 1.0,
  };

  // 上午封板：记录封板状态并触发封板提醒
  const limitUpEvents = manager.checkQuotes([{ ...baseQuote, price: 10 }], config);
  assert.strictEqual(limitUpEvents.length, 1);
  assert.strictEqual(limitUpEvents[0]!.type, "limitUp");

  // 午间休市（11:30–13:00）收到陈旧/异常回落报价：不得触发炸板，也不得删除封板状态
  clock.setTime(Date.UTC(2026, 11, 16, 4, 0, 0));
  const lunchEvents = manager.checkQuotes([{ ...baseQuote, price: 9.5 }], config);
  assert.strictEqual(lunchEvents.length, 0, "午间休市不得触发炸板预警");

  // 午后开盘仍低于涨停价：封板状态未被休市评估破坏，应正常触发炸板
  clock.setTime(Date.UTC(2026, 11, 16, 5, 5, 0));
  const brokenEvents = manager.checkQuotes([{ ...baseQuote, price: 9.5 }], config);
  assert.strictEqual(brokenEvents.length, 1);
  assert.strictEqual(brokenEvents[0]!.type, "limitUpBroken");
});

void test("P3 回归 - alertCooldownMinutes=0 表示关闭自动冷却，手动静音按钮回退默认时长", async (t) => {
  mockClock(t, A_SHARE_OPEN_TS);
  // 1. 解析出口：0 保留为 0，非法/缺失回落默认值（禁止用 `|| 15` 吞掉 0）
  assert.strictEqual(resolveAlertCooldownMinutes({ alertCooldownMinutes: 0 }), 0);
  assert.strictEqual(resolveAlertCooldownMinutes({ alertCooldownMinutes: 30 }), 30);
  assert.strictEqual(resolveAlertCooldownMinutes({}), DEFAULT_ALERT_COOLDOWN_MINUTES);
  assert.strictEqual(resolveAlertCooldownMinutes({ alertCooldownMinutes: -1 }), DEFAULT_ALERT_COOLDOWN_MINUTES);
  assert.strictEqual(resolveAlertCooldownMinutes({ alertCooldownMinutes: Number.NaN }), DEFAULT_ALERT_COOLDOWN_MINUTES);
  assert.strictEqual(resolveAlertCooldownMinutes({ alertCooldownMinutes: Number.POSITIVE_INFINITY }), DEFAULT_ALERT_COOLDOWN_MINUTES);

  const manager = new AlertManager();
  const config: any = {
    alerts: { sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true } },
    alertNotificationMode: "statusBarOnly",
    alertCooldownMinutes: 0,
    autoVolatilityAlert: false,
  };
  const quote: any = { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1850, changePercent: 2.0 };

  // 2. 关闭冷却：连续评估均须触发，且不残留有效冷却
  assert.strictEqual(manager.checkQuotes([quote], config).length, 1, "冷却为 0 时首次评估必须触发");
  assert.strictEqual(manager.isMuted("sh600519", "above"), false, "冷却为 0 时不得进入静音态");
  assert.strictEqual(manager.checkQuotes([quote], config).length, 1, "冷却为 0 时连续评估必须每次都触发");

  // 3. 通知按钮文案：冷却为 0 时手动静音回退默认 15 分钟，不能出现「静音 0 分钟」
  const originalInfo = vscode.window.showInformationMessage;
  let capturedActions: string[] = [];
  (vscode.window as any).showInformationMessage = async (_msg: string, ...actions: string[]) => {
    capturedActions = actions;
    return undefined;
  };
  try {
    const notifyManager = new AlertManager();
    notifyManager.checkQuotes([quote], { ...config, alertNotificationMode: "notification" });
    assert.ok(
      capturedActions.includes(`静音 ${DEFAULT_ALERT_COOLDOWN_MINUTES} 分钟`),
      `冷却为 0 时手动静音按钮应回退默认时长，实际：${capturedActions.join(" | ")}`
    );
    assert.ok(!capturedActions.some((a) => /静音 0 分钟/.test(a)), "不得出现无效的「静音 0 分钟」按钮");
  } finally {
    (vscode.window as any).showInformationMessage = originalInfo;
  }
});

void test("RefreshScheduler 集成 - 收盘后强制刷新（即使 stopOnMarketClosed=false）不触发股票预警，7×24 标的仍触发", async (t) => {
  const clock = mockClock(t, STOCK_CLOSED_TS);
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const cfg = vscode.workspace.getConfiguration("marketlens");
  const origWatchlist = cfg.get("watchlist");
  const origAlerts = cfg.get("alerts");
  const origMode = cfg.get("alertNotificationMode");
  const origAuto = cfg.get("autoVolatilityAlert");
  const origAShare = cfg.get("aShare");
  const origBinance = cfg.get("binance");
  const origMask = cfg.get("maskMode");

  const flashed: string[] = [];
  const statusBar: any = {
    isBossKeyActive: () => false,
    isMaskModeActive: () => false,
    setQuotes: () => {},
    setHoldings: () => {},
    setNetworkBackoff: () => {},
    setTencentStatus: () => {},
    setCryptoStatus: () => {},
    setPortfolioSummary: () => {},
    setCarouselConfig: () => {},
    flashAlert: (text: string) => {
      flashed.push(String(text || ""));
    },
    show: () => {},
    hide: () => {},
  };
  const treeProvider: any = {
    isEmpty: () => false,
    applyQuotes: () => {},
    buildTree: () => {},
    setAlerts: () => {},
    setPortfolioSummary: () => {},
  };
  const scheduler = new RefreshScheduler({
    marketManager: {
      clearInvalidCache: () => {},
      pruneInvalidCaches: () => {},
      pollAll: async () => ({
        quotes: [
          { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1900, changePercent: 2.0 },
          { id: "BTCUSDT", symbol: "BTCUSDT", name: "比特币", type: "CRYPTO", price: 100000, changePercent: 3.0 },
        ],
        failedTencentSections: [],
        failedCryptoSections: [],
      }),
    } as never,
    treeProvider: treeProvider as never,
    statusBar: statusBar as never,
    treeView: { visible: true } as never,
  });

  try {
    await cfg.update(
      "watchlist",
      {
        "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
        "Binance": [{ symbol: "BTCUSDT", name: "比特币", type: "CRYPTO" }],
      },
      vscode.ConfigurationTarget.Global
    );
    // 显式关闭「休市停止轮询」：手动强制刷新同样会越过该开关，这正是陈旧收盘价反复触发预警的路径
    await cfg.update("aShare", { enabled: true, networkMode: "direct", stopOnMarketClosed: false }, vscode.ConfigurationTarget.Global);
    await cfg.update("binance", { enabled: true, networkMode: "direct" }, vscode.ConfigurationTarget.Global);
    await cfg.update(
      "alerts",
      {
        sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true },
        btcusdt: { symbol: "BTCUSDT", name: "比特币", above: 90000, enabled: true },
      },
      vscode.ConfigurationTarget.Global
    );
    await cfg.update("alertNotificationMode", "statusBarOnly", vscode.ConfigurationTarget.Global);
    await cfg.update("autoVolatilityAlert", false, vscode.ConfigurationTarget.Global);
    await cfg.update("maskMode", false, vscode.ConfigurationTarget.Global);

    // 1. 收盘后强制刷新：仅 7×24 标的触发，A 股陈旧收盘价被市场门控拦截
    await scheduler.refresh(true);
    assert.strictEqual(flashed.length, 1, `收盘后只允许 7×24 标的触发，实际：${flashed.join(" | ")}`);
    assert.ok(flashed[0]!.includes("比特币"), "7×24 标的应正常触发预警");
    assert.ok(
      !flashed.some((text) => text.includes("贵州茅台") || text.includes("sh600519")),
      "收盘后陈旧 A 股报价不得触发预警"
    );

    // 2. 超过冷却周期后再次强制刷新：仍不得按冷却周期重复触发 A 股预警
    clock.tick(20 * 60 * 1000);
    flashed.length = 0;
    await scheduler.refresh(true);
    assert.strictEqual(flashed.length, 1, `冷却周期后仍只允许 7×24 标的触发，实际：${flashed.join(" | ")}`);
    assert.ok(
      !flashed.some((text) => text.includes("贵州茅台") || text.includes("sh600519")),
      "收盘后反复刷新不得按冷却周期重复触发股票预警"
    );
  } finally {
    scheduler.dispose();
    await cfg.update("watchlist", origWatchlist, vscode.ConfigurationTarget.Global);
    await cfg.update("alerts", origAlerts, vscode.ConfigurationTarget.Global);
    await cfg.update("alertNotificationMode", origMode, vscode.ConfigurationTarget.Global);
    await cfg.update("autoVolatilityAlert", origAuto, vscode.ConfigurationTarget.Global);
    await cfg.update("aShare", origAShare, vscode.ConfigurationTarget.Global);
    await cfg.update("binance", origBinance, vscode.ConfigurationTarget.Global);
    await cfg.update("maskMode", origMask, vscode.ConfigurationTarget.Global);
  }
});
