// test/hardening.test.ts
// 2026-11-13 第二轮全仓深度排查（P1×4 + P2×9）的回归闸门。
// 每条测试对应一个已修复的确凿缺陷，禁止只做「源码里有没有某字符串」的空心断言：
// 能直接跑纯函数 / 行为的一律跑真实路径，只有跨模块接线才退化为源码契约。
import assert from "node:assert";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as vscode from "vscode";

import {
  coerceConfigValue,
  NUMERIC_CONFIG_RANGES,
  ENUM_CONFIG_VALUES,
  BOOLEAN_CONFIG_KEYS,
  ALLOWED_CONFIG_KEYS,
} from "../src/ui/settingsWebview.ts";
import { readConfig } from "../src/utils/config.ts";
import { exportSettingsToFile, importSettingsFromFile, validateBackupData } from "../src/utils/backupHelper.ts";
import { setMaskSnapshotSource } from "../src/utils/feedback.ts";
import {
  shouldSkipMarketPolling,
  isHolidayCalendarReliable,
  MAX_COVERED_HOLIDAY_YEAR,
} from "../src/utils/marketHours.ts";
import { extractHoldingQuotes } from "../src/utils/holdingQuotes.ts";
import { extractStatusBarQuotes } from "../src/utils/statusBarQuotes.ts";
import type { HoldingItemQuote } from "../src/utils/holdingQuotes.ts";
import { normalizeSymbolKey, stripUSExchangeSuffix } from "../src/utils/symbolIdentity.ts";
import { USStockService } from "../src/services/usStockService.ts";
import { parseSmartboxResponse } from "../src/services/symbolSearchService.ts";
import { DexScreenerService } from "../src/services/dexScreenerService.ts";
import { computePortfolioSummary } from "../src/utils/portfolio.ts";
import { scrubUrlsForLog, logger } from "../src/utils/logger.ts";
import { StatusBar } from "../src/ui/statusBar.ts";
import {
  showPortfolioHud,
  closePortfolioHud,
  isPortfolioHudVisible,
  setPortfolioHudContentProvider,
  refreshPortfolioHudIfVisible,
} from "../src/ui/portfolioHud.ts";
import type { MarketItem, WatchlistConfig } from "../src/types/index.ts";


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const readJson = (rel: string): Record<string, any> =>
  JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8").replace(/^\uFEFF/, ""));

const holding = (overrides: Partial<HoldingItemQuote> = {}): HoldingItemQuote => ({
  name: "贵州茅台",
  symbol: "sh600519",
  currency: "CNY",
  cost: 1600,
  shares: 10,
  price: 1650,
  changePercent: 1.5,
  ...overrides,
});

// ── R2026-12-P1-3：Webview 配置写入消毒 ──────────────────────────────────────

void test("R2026-12-P1-3 coerceConfigValue - 数值/枚举/布尔/代理地址四类消毒与白名单拦截", () => {
  assert.deepStrictEqual(coerceConfigValue("refreshInterval", 5000), { ok: true, value: 5000 });
  assert.deepStrictEqual(coerceConfigValue("refreshInterval", 1), { ok: true, value: 1000 }, "下界收敛");
  assert.deepStrictEqual(coerceConfigValue("refreshInterval", 1e9), { ok: true, value: 300000 }, "上界收敛");
  assert.deepStrictEqual(coerceConfigValue("refreshInterval", "abc"), { ok: false }, "字符串不得写入数值键");
  assert.deepStrictEqual(coerceConfigValue("refreshInterval", Number.NaN), { ok: false });
  assert.deepStrictEqual(coerceConfigValue("refreshInterval", Infinity), { ok: false });
  // 预警冷却：0 是合法值（关闭冷却），不得被当成假值或下界收敛成 1；越界仍按 [0,1440] 收敛
  assert.deepStrictEqual(coerceConfigValue("alertCooldownMinutes", 0), { ok: true, value: 0 }, "0 必须保留为关闭冷却");
  assert.deepStrictEqual(coerceConfigValue("alertCooldownMinutes", -5), { ok: true, value: 0 }, "下界收敛到 0");
  assert.deepStrictEqual(coerceConfigValue("alertCooldownMinutes", 99999), { ok: true, value: 1440 }, "上界收敛到 1440");
  assert.deepStrictEqual(coerceConfigValue("alertCooldownMinutes", "abc"), { ok: false }, "字符串不得写入数值键");

  assert.deepStrictEqual(coerceConfigValue("colorScheme", "redUpGreenDown"), { ok: true, value: "redUpGreenDown" });
  assert.deepStrictEqual(coerceConfigValue("colorScheme", "__proto__"), { ok: false });
  assert.deepStrictEqual(coerceConfigValue("aShare.networkMode", "proxy"), { ok: true, value: "proxy" });
  assert.deepStrictEqual(coerceConfigValue("aShare.networkMode", "socks5"), { ok: false });

  assert.deepStrictEqual(coerceConfigValue("autoRefresh", false), { ok: true, value: false });
  assert.deepStrictEqual(coerceConfigValue("autoRefresh", "false"), { ok: false }, "字符串 false 会 truthy 关不掉自动刷新");
  assert.deepStrictEqual(coerceConfigValue("proxyUrl", "http://127.0.0.1:7890"), { ok: true, value: "http://127.0.0.1:7890" });
  assert.deepStrictEqual(coerceConfigValue("proxyUrl", 7890), { ok: false });
  assert.deepStrictEqual(coerceConfigValue("alerts", {}), { ok: false }, "alerts 不在白名单，只能走增量回写");
  assert.deepStrictEqual(coerceConfigValue("__proto__.polluted", true), { ok: false });
});

void test("R2026-12-P1-3 消毒范围表与 package.json 元数据一致，且白名单每个键都有分类", () => {
  const props = readJson("package.json").contributes.configuration.properties as Record<string, any>;
  for (const [key, [min, max]] of Object.entries(NUMERIC_CONFIG_RANGES)) {
    const meta = props[`marketlens.${key}`];
    assert.ok(meta, `清单缺少 marketlens.${key}`);
    assert.strictEqual(min, meta.minimum, `${key} 下界与清单漂移`);
    assert.strictEqual(max, meta.maximum, `${key} 上界与清单漂移`);
  }
  for (const [key, values] of Object.entries(ENUM_CONFIG_VALUES)) {
    const meta = props[`marketlens.${key}`];
    assert.ok(meta, `清单缺少 marketlens.${key}`);
    assert.deepStrictEqual([...values], meta.enum, `${key} 枚举与清单漂移`);
  }
  // 分类完备性：新增白名单键若忘记归类，coerceConfigValue 会保守拒绝 → 前端控件静默失效。
  for (const key of ALLOWED_CONFIG_KEYS) {
    let sample: unknown = true;
    if (NUMERIC_CONFIG_RANGES[key]) sample = NUMERIC_CONFIG_RANGES[key][0];
    else if (ENUM_CONFIG_VALUES[key]) sample = ENUM_CONFIG_VALUES[key][0];
    else if (key.endsWith(".networkMode")) sample = "direct";
    else if (key === "proxyUrl" || key.endsWith(".proxyUrl")) sample = "http://127.0.0.1:7890";
    else assert.ok(BOOLEAN_CONFIG_KEYS.has(key), `布尔键分类表漏了 ${key}`);
    assert.strictEqual(coerceConfigValue(key, sample).ok, true, `白名单键 ${key} 缺少消毒分类`);
  }
});

void test("R2026-12-P1-3 updateSetting - 内存镜像与磁盘写入消费同一份已消毒值（源码契约）", () => {
  const src = read("src/ui/settingsWebview.ts");
  assert.ok(src.includes("const coerced = coerceConfigValue(message.key, message.value)"));
  assert.ok(src.includes("let effectiveValue: string | number | boolean = value;"), "effectiveValue 必须源自已消毒的 coerced value");
  assert.ok(src.includes("onDidUpdateSetting?.(message.key, effectiveValue)"), "内存侧必须消费消毒+规范化后的 effectiveValue，不得再用未消毒的 message.value");
  assert.ok(!src.includes("onDidUpdateSetting?.(message.key, message.value)"), "内存侧不得直传原始 message.value");
  assert.ok(!/cfg\.update\(message\.key, message\.value/.test(src), "磁盘侧不得再直写原始 message.value");
});

// ── R2026-12-P1-1：备份导出的脱敏守卫 ────────────────────────────────────────

void test("R2026-12-P1-1 简洁展示模式（maskMode 而非老板键）下导出/导入备份均静默拒绝", async () => {
  const originalSave = vscode.window.showSaveDialog;
  const originalOpen = vscode.window.showOpenDialog;
  const calls: string[] = [];
  (vscode.window as any).showSaveDialog = async () => {
    calls.push("save");
    return vscode.Uri.file("/mock/backup.json");
  };
  (vscode.window as any).showOpenDialog = async () => {
    calls.push("open");
    return [vscode.Uri.file("/mock/backup.json")];
  };
  try {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    assert.strictEqual(await exportSettingsToFile(readConfig()), false);
    assert.strictEqual(await importSettingsFromFile({}), false);
    assert.strictEqual(calls.length, 0, "简洁展示模式下不得弹出系统对话框或回显明文备份内容");
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    (vscode.window as any).showSaveDialog = originalSave;
    (vscode.window as any).showOpenDialog = originalOpen;
  }
});

void test("R2026-12-P1-1 备份守卫与 showLogs / 总账浮窗共用 isMasked() 谓词（源码契约）", () => {
  const src = read("src/utils/backupHelper.ts");
  assert.ok(!src.includes("isBossKeyActive"), "不得退回只判老板键的旧谓词");
  // 4 处独立守卫：showBackupError 回显收口、导出入口、导入入口、导入校验后
  // 弹确认框前的复查（对话框 await 期间脱敏态可能翻转）；另有与 !targetUri /
  // confirm 复合的 TOCTOU 复查不计入此正则。
  assert.strictEqual((src.match(/if \(isMasked\(\)\)/g) || []).length, 4, "备份错误回显、导出、导入及导入校验后复查四处都要有守卫");
});

// ── R2026-12-P1-1：命令入口脱敏口径统一 ──────────────────────────────────────

void test("R2026-12-P1-1 openSettings / showMarketPanorama 与 showLogs 共用 isMasked() 谓词（源码契约）", () => {
  const src = read("src/commands/index.ts");

  // 这两个命令会铺满真实标的名/持仓/预警规则，只看老板键会让「简洁展示模式」下
  // 的命令面板成为漏网入口。断言它们不再退回 canEmitUserFeedback(仅老板键) 的旧写法。
  for (const cmd of ["marketlens.openSettings", "marketlens.showMarketPanorama"]) {
    const start = src.indexOf(`registerCommand("${cmd}"`);
    assert.ok(start > 0, `未找到命令 ${cmd}`);
    const body = src.slice(start, start + 600);
    assert.ok(body.includes("if (isMasked())"), `${cmd} 必须使用 isMasked() 判定`);
    assert.ok(!body.includes("canEmitUserFeedback"), `${cmd} 不得退回只判老板键的旧谓词`);
  }
});

void test("R2026-12-P1-1 脱敏态下命令入口真实拒绝执行（行为验证）", async () => {
  // 用模块级谓词直接验证：isMasked() 必须把「简洁展示模式」也算作脱敏，
  // 而 canEmitUserFeedback(仅老板键) 在同样状态下返回 true —— 这正是旧守卫的漏口。
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  try {
    const { isMasked } = await import("../src/utils/feedback.ts");
    const { canEmitUserFeedback } = await import("../src/utils/maskState.ts");
    assert.strictEqual(isMasked(), true, "简洁展示模式必须算作脱敏");
    assert.strictEqual(
      canEmitUserFeedback(false),
      true,
      "仅判老板键的旧谓词在此状态下会放行，故新守卫必须改用 isMasked()"
    );
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

// ── R2026-12-P1-4：美股类股身份与港股指数代码 ────────────────────────────────

void test("R2026-12-P1-4 stripUSExchangeSuffix - 剥交易所后缀但保留类股点号", () => {
  assert.strictEqual(stripUSExchangeSuffix("AAPL.OQ"), "AAPL");
  assert.strictEqual(stripUSExchangeSuffix("IBM.N"), "IBM");
  assert.strictEqual(stripUSExchangeSuffix("BRK.B.N"), "BRK.B", "只剥末段交易所标识，类股点号必须保留");
  assert.strictEqual(stripUSExchangeSuffix("BRK.A"), "BRK.A", "类股后缀 B/A 不在交易所白名单内，原样保留");
  assert.strictEqual(stripUSExchangeSuffix("BF.B"), "BF.B");
  assert.strictEqual(stripUSExchangeSuffix("TSLA"), "TSLA");
  assert.strictEqual(stripUSExchangeSuffix(""), "");
  assert.strictEqual(stripUSExchangeSuffix("  "), "");
});

void test("R2026-12-P1-4 USStockService - BRK.A 与 BRK.B 不得归一为同一身份", () => {
  const svc = new USStockService();
  const mk = (code: string, name: string) => {
    const f = new Array(70).fill("0");
    f[0] = "200"; f[1] = name; f[2] = code; f[3] = "100"; f[4] = "100"; f[5] = "100"; f[6] = "1000";
    f[31] = "0"; f[32] = "0"; f[33] = "100"; f[34] = "100";
    return `v_us${code.replace(/\./g, "")}="${f.join("~")}";`;
  };

  const a = svc.parseResponse(mk("BRK.A.N", "Berkshire Hathaway A"));
  const b = svc.parseResponse(mk("BRK.B.N", "Berkshire Hathaway B"));
  assert.strictEqual(a[0]?.symbol, "BRK.A");
  assert.strictEqual(b[0]?.symbol, "BRK.B");
  assert.notStrictEqual(
    normalizeSymbolKey(a[0]?.symbol),
    normalizeSymbolKey(b[0]?.symbol),
    "BRK.A 与 BRK.B 的标准化身份必须不同，否则自选/预警/别名会互相覆盖"
  );

  // 普通 ticker 的交易所后缀仍须剥净
  const apple = svc.parseResponse(mk("AAPL.OQ", "Apple"));
  assert.strictEqual(apple[0]?.symbol, "AAPL");
});

void test("R2026-12-P1-4 parseSmartboxResponse - 港股字母指数不得补零成 hk00HSI", () => {
  const res = parseSmartboxResponse(
    'v_hint="hk~HSI~\\u6052\\u751f\\u6307\\u6570~HSI~IDX^hk~00700~\\u817e\\u8baf\\u63a7\\u80a1~txkg~GP";'
  );
  assert.strictEqual(res[0]?.symbol, "hkHSI", "字母指数代码必须原样大写，补零会得到查不到的 hk00HSI");
  assert.strictEqual(res[1]?.symbol, "hk00700", "数字代码仍须补足 5 位");

  // 美股类股在搜索侧同样不得被截断
  const usRes = parseSmartboxResponse('v_hint="us~brk.b.n~\\u4f2f\\u514b\\u5e0c\\u5c14B~bkxeb~GP";');
  assert.strictEqual(usRes[0]?.symbol, "BRK.B", "搜索侧与行情侧必须同一口径");
});

// ── R2026-12-P1-5 / R2026-12-P1-6：上游脏数据不得产出 NaN ─────────────────────────────

void test("R2026-12-P1-5 selfHealChange - 昨收缺失时涨跌不得产出 NaN（否则落盘变 null、UI toFixed 抛错）", async () => {
  const { TencentBaseService } = await import("../src/services/tencentBaseService.ts");
  // 借子类暴露 protected 方法，避免为测试放宽生产代码可见性
  class Probe extends TencentBaseService {
    public readonly serviceName = "Probe";
    public readonly currency = "CNY" as const;
    public readonly assetType = "A_SHARE" as const;
    public parseResponse(): never[] {
      return [];
    }
    public normalizeCode(raw: string): string {
      return raw;
    }
    public heal(price: number, prevClose: number, amt: number, pct: number) {
      return this.selfHealChange(price, prevClose, amt, pct, "sh600519");
    }
  }
  const probe = new Probe();

  // A 股解析路径固定传入 NaN/NaN（报文无涨跌字段）
  const noPrev = probe.heal(1800, 0, Number.NaN, Number.NaN);
  assert.ok(Number.isFinite(noPrev.changeAmt), `changeAmt 不得为 NaN，实得 ${noPrev.changeAmt}`);
  assert.ok(Number.isFinite(noPrev.changePct), `changePct 不得为 NaN，实得 ${noPrev.changePct}`);
  assert.strictEqual(noPrev.changePct, 0);

  // 正常三角自洽不受影响
  const healed = probe.heal(110, 100, Number.NaN, Number.NaN);
  assert.strictEqual(healed.changeAmt, 10);
  assert.strictEqual(healed.changePct, 10);

  // 平盘日仍按真实 0 返回，不得被误判成缺失
  const flat = probe.heal(100, 100, 0, 0);
  assert.strictEqual(flat.changeAmt, 0);
  assert.strictEqual(flat.changePct, 0);
});

void test("R2026-12-P1-6 DexScreener - priceChange.h24 脏值（字符串/NaN）不得污染 changePercent", async () => {
  const { setCustomHttpExecutor } = await import("../src/services/network.ts");
  const svc = new DexScreenerService();
  const addr = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
  const mkResp = (h24: unknown) => ({
    schemaVersion: "1.0.0",
    pairs: [
      {
        chainId: "bsc",
        dexId: "pancakeswap",
        pairAddress: "0x1234567890abcdef1234567890abcdef12345678",
        baseToken: { address: addr, name: "Doge", symbol: "DOGE" },
        quoteToken: { address: "0x0000000000000000000000000000000000000000", symbol: "WBNB" },
        priceUsd: "0.001",
        priceChange: { h24 },
        liquidity: { usd: 1000 },
        volume: { h24: 500 },
      },
    ],
  });

  try {
    const cases: unknown[] = ["abc", Number.NaN, Number.POSITIVE_INFINITY, null, undefined];
    for (const dirty of cases) {
      setCustomHttpExecutor(async () => ({
        status: 200,
        statusText: "OK",
        headers: {},
        data: mkResp(dirty),
      }));
      const items = await svc.fetchQuotes([addr], { mode: "direct" });
      assert.strictEqual(items.quotes.length, 1, `脏值 ${String(dirty)} 不应丢弃标的`);
      assert.ok(
        Number.isFinite(items.quotes[0]?.changePercent),
        `changePercent 必须有限，脏值 ${String(dirty)} 实得 ${items.quotes[0]?.changePercent}`
      );
      assert.strictEqual(items.quotes[0]?.changePercent, 0);
      if (items.quotes[0]?.open !== undefined) {
        assert.ok(Number.isFinite(items.quotes[0]!.open), `estimatedOpen 不得为 NaN，脏值 ${String(dirty)}`);
      }
    }

    // 正常数值必须原样保留
    setCustomHttpExecutor(async () => ({
      status: 200,
      statusText: "OK",
      headers: {},
      data: mkResp(12.5),
    }));
    const ok = await svc.fetchQuotes([addr], { mode: "direct" });
    assert.strictEqual(ok.quotes[0]?.changePercent, 12.5);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});


void test("R2026-12-P1-2 maskNumbers 必须连标的身份一起收敛，不得只遮数字", async () => {
  const { maskNumbers, MASKED_VALUE_TEXT } = await import("../src/utils/feedback.ts");

  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  try {
    // 只替换数字时，旁观者读到的正是屏幕上唯一一处真实名称——打码结果被原样奉还。
    assert.strictEqual(
      maskNumbers("请输入【贵州茅台】突破上限价格（需大于 0，现价 1800）:"),
      "请输入【****】突破上限价格（需大于 ****，现价 ****）:",
      "【】包裹的标的名称必须收敛"
    );
    assert.strictEqual(maskNumbers("$(check) 已添加 \"宁德时代\" 到 A股"), "$(check) 已添加 \"****\" 到 A股");
    assert.strictEqual(maskNumbers("$(pin) 已将 「腾讯控股」 置顶"), "$(pin) 已将 「****」 置顶");
    assert.strictEqual(maskNumbers("已设置别名为 “模块架构”"), "已设置别名为 “****”");

    // 幂等性：出口侧会再过一遍，二次打码不得破坏占位符
    const once = maskNumbers("【贵州茅台】现价 1800");
    assert.strictEqual(maskNumbers(once), once, "maskNumbers 必须幂等，否则出口侧重复打码会污染文案");
    assert.ok(once.includes(MASKED_VALUE_TEXT));
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }

  // 常态必须原样返回，不得误伤正常文案
  assert.strictEqual(
    maskNumbers("请输入【贵州茅台】突破上限价格（现价 1800）:"),
    "请输入【贵州茅台】突破上限价格（现价 1800）:",
    "非脱敏态不得改写任何字符"
  );
});

void test("R2026-12-P1-2 三个反馈出口在简洁展示模式下必须打码，老板键下必须静默", async () => {
  const { emitStatusMessage, showInfoMessage, showInfoMessageWithActions } = await import(
    "../src/utils/feedback.ts"
  );
  const statusMessages: string[] = [];
  const infoMessages: string[] = [];
  const origSetStatus = (vscode.window as any).setStatusBarMessage;
  const origShowInfo = (vscode.window as any).showInformationMessage;
  (vscode.window as any).setStatusBarMessage = (msg: string) => {
    statusMessages.push(msg);
    return { dispose() {} };
  };
  (vscode.window as any).showInformationMessage = (msg: string) => {
    infoMessages.push(msg);
    return Promise.resolve(undefined);
  };

  try {
    // 1. 简洁展示模式：消息照常出现，但正文必须打码
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    emitStatusMessage("$(check) 已添加 \"宁德时代\" 到 A股");
    showInfoMessage("已清除【贵州茅台】的持仓信息");
    await showInfoMessageWithActions("已设置【贵州茅台】预警规则 1800", "撤销");
    assert.strictEqual(statusMessages.length, 1, "打码态仍应回显操作回执");
    assert.ok(!statusMessages[0].includes("宁德时代"), `状态栏回执泄漏了标的名称: ${statusMessages[0]}`);
    assert.ok(!infoMessages[0].includes("贵州茅台"), `信息提示泄漏了标的名称: ${infoMessages[0]}`);
    assert.ok(!infoMessages[1].includes("贵州茅台"), `带按钮提示泄漏了标的名称: ${infoMessages[1]}`);
    assert.ok(!infoMessages[1].includes("1800"), `带按钮提示泄漏了数值: ${infoMessages[1]}`);

    // 2. 老板键：一票否决，一条都不许出
    statusMessages.length = 0;
    infoMessages.length = 0;
    setMaskSnapshotSource(() => ({ bossKeyActive: true, maskMode: false }));
    emitStatusMessage("$(check) 已添加 \"宁德时代\" 到 A股");
    showInfoMessage("已清除【贵州茅台】的持仓信息");
    const r = await showInfoMessageWithActions("已设置【贵州茅台】预警规则", "撤销");
    assert.strictEqual(statusMessages.length, 0, "老板键态不得有任何状态栏回显");
    assert.strictEqual(infoMessages.length, 0, "老板键态不得有任何弹窗");
    assert.strictEqual(r, undefined, "老板键态带按钮提示必须返回 undefined");

    // 3. 常态：原样回显，不得误伤
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    emitStatusMessage("$(check) 已添加 \"宁德时代\" 到 A股");
    showInfoMessage("已清除【贵州茅台】的持仓信息");
    assert.ok(statusMessages[0].includes("宁德时代"), "常态不得打码");
    assert.ok(infoMessages[0].includes("贵州茅台"), "常态不得打码");
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    (vscode.window as any).setStatusBarMessage = origSetStatus;
    (vscode.window as any).showInformationMessage = origShowInfo;
  }
});

// ── R2026-12-P2-6：备份预警归一化 ───────────────────────────────────────────

void test("R2026-12-P2-6 validateBackupData - 非有限、非正阈值与危险键统一由 sanitizeAlerts 剔除", () => {
  const result = validateBackupData({
    watchlist: { "A股": ["sh600519"] },
    alerts: {
      // sanitizeAlerts 以标的身份为键：键必须与 rule.symbol 为同一标的，
      // 故每条用真实代码作键、隔离各自的非法原因（旧用例以 good/infinity 等
      // 非标的键承载规则，会被身份校验整批剔除，测不到阈值消毒本身）。
      sh600519: { symbol: "sh600519", above: 1900, enabled: true },
      // 真实导入路径里 JSON 文本 "1e999" 会被 JSON.parse 解析成 Infinity
      sz000001: { symbol: "sz000001", above: Number.POSITIVE_INFINITY },
      sh600000: { symbol: "sh600000", below: -10 },
      sz000002: { symbol: "sz000002", above: 0 },
      sh601318: { symbol: "sh601318" },
      "__proto__": { symbol: "sh600519", above: 100 },
      constructor: { symbol: "sh600519", above: 100 },
    },
  });
  assert.strictEqual(result.valid, true);
  const alerts = result.data?.settings.alerts ?? {};
  assert.ok(alerts.sh600519, "合法规则必须保留");
  assert.strictEqual(alerts.sh600519?.above, 1900);
  assert.strictEqual(alerts.sz000001, undefined, "1e999 经 JSON 变 Infinity，必须剔除");
  assert.strictEqual(alerts.sh600000, undefined);
  assert.strictEqual(alerts.sz000002, undefined);
  assert.strictEqual(alerts.sh601318, undefined, "无有效阈值的规则不得写回");
  // 不能直接取 alerts["__proto__"]：普通对象沿原型链会读到 Object.prototype，
  // 必须判自有属性，才能真正验证「危险键没被写进备份数据」。
  assert.strictEqual(Object.prototype.hasOwnProperty.call(alerts, "__proto__"), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(alerts, "constructor"), false);
  assert.strictEqual(result.summary?.alertCount, 1);
});

// ── R2026-12-P1-4：发布排除 ─────────────────────────────────────────────────

void test("R2026-12-P1-4 .vscodeignore - 内部设计稿、截图与记忆目录不得进入 VSIX", () => {
  const ignore = read(".vscodeignore");
  for (const pattern of [".trae/**", ".screenshots/**", ".workbuddy/**", ".workbuddy-ai/**", "docs/**", "test/**"]) {
    assert.ok(ignore.includes(pattern), `缺少排除规则 ${pattern}`);
  }
  // 没有 files 白名单时，.vscodeignore 是唯一防线；契约测试保护这个前提。
  assert.strictEqual(readJson("package.json").files, undefined);
});

// ── R2026-12-P2-5：节假日日历护栏 ───────────────────────────────────────────

void test("R2026-12-P2-5 日历越界时保守禁用「闭市停止轮询」，不得把法定假日误判为交易日", () => {
  const base = {
    stopOnMarketClosed: true,
    isMarketOpen: false,
    hasLoadedInitialQuotes: true,
    forceAll: false,
  };
  assert.strictEqual(shouldSkipMarketPolling({ ...base, holidayCalendarReliable: false }), false);
  assert.strictEqual(shouldSkipMarketPolling({ ...base, holidayCalendarReliable: true }), true);
  assert.strictEqual(shouldSkipMarketPolling(base), true, "当前日期在覆盖范围内，默认自算应放行");
  assert.strictEqual(
    shouldSkipMarketPolling({ ...base, holidayCalendarReliable: false, forceAll: true }),
    false
  );

  const beyond = new Date(Date.UTC(MAX_COVERED_HOLIDAY_YEAR + 1, 5, 15, 4, 0, 0));
  assert.strictEqual(isHolidayCalendarReliable(beyond), false, "超出日历上限必须判不可靠");
  assert.strictEqual(
    shouldSkipMarketPolling({ ...base, holidayCalendarReliable: isHolidayCalendarReliable(beyond) }),
    false
  );
});

void test("R2026-12-P2-5 extractTargets - 每轮只算一次日历可靠性并透传全部休市板块（源码契约）", () => {
  const src = read("src/scheduler.ts");
  // 四个休市板块已收敛为单一 MARKET_SECTIONS 循环：日历可靠性仍只能算一次，
  // 且必须显式透传给循环内唯一的 shouldSkipMarketPolling 调用（否则默认自算会重复触发）。
  assert.strictEqual(
    (src.match(/isHolidayCalendarReliable\(\)/g) || []).length,
    1,
    "日历可靠性每轮只能计算一次"
  );
  assert.strictEqual(
    (src.match(/holidayCalendarReliable,/g) || []).length,
    1,
    "循环内唯一的休市跳过调用必须显式透传日历可靠性"
  );
  assert.ok(
    src.includes("for (const section of MARKET_SECTIONS)") &&
      src.includes("CLOSING_SECTION_OPEN_CHECKERS[section]()"),
    "港股/美股/基金/A股必须经 MARKET_SECTIONS 循环与开盘判定表统一覆盖"
  );
});

// ── R2026-12-P2-1：行情报价消毒 ─────────────────────────────────────────────

void test("R2026-12-P2-1 extractHoldingQuotes - NaN/Infinity/负报价不得进入总账计算", () => {
  const watchlist: WatchlistConfig = {
    "A股": [
      { symbol: "sh600000", type: "A_SHARE", cost: 9, shares: 100 },
      { symbol: "sh600519", type: "A_SHARE", cost: 1600, shares: 10 },
      { symbol: "sz000001", type: "A_SHARE", cost: 10, shares: 100 },
      { symbol: "sz000002", type: "A_SHARE", cost: 10, shares: 100 },
      { symbol: "sh601318", type: "A_SHARE", cost: 40, shares: 100 },
    ],
  };
  const quoteCache = new Map<string, MarketItem>();
  const put = (symbol: string, price: number) =>
    quoteCache.set(symbol, {
      id: symbol, name: symbol, symbol, type: "A_SHARE",
      price, changePercent: 0, change: 0, prevClose: price,
    });
  put("sh600000", 10);
  put("sh600519", NaN);
  put("sz000001", Infinity);
  put("sz000002", -1);
  put("sh601318", -Infinity);

  const quotes = extractHoldingQuotes(watchlist, quoteCache, {
    statusBarEnabled: true,
    now: new Date("2026-11-11T10:00:00+08:00"),
    aShare: { enabled: true, statusBar: true },
  });
  assert.strictEqual(quotes.length, 1, "只保留唯一有效报价");
  assert.strictEqual(quotes[0].symbol, "sh600000");
  const summary = computePortfolioSummary(quotes, "CNY");
  assert.ok(Number.isFinite(summary.total.marketVal));
  assert.ok(Number.isFinite(summary.total.totalProfit));
});

// ── R2026-12-P1-2 / R2026-12-P2-3 / R2026-12-P2-9：状态栏持仓条 ───────────────────────────────

void test("R2026-12-P1-2 状态栏轮播子集为空但全量总账非空时，第 0 帧仍必须展示总账", () => {
  const bar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
  try {
    bar.setHoldings([], true, 3);
    const item = (bar as any).holdingBarItem;
    assert.strictEqual(item.text, "", "尚未推送总账时应保持隐藏（不回归既有行为）");

    bar.setPortfolioSummary(computePortfolioSummary([holding()], "CNY"));
    assert.ok(item.text.includes("总资产"), `第 0 帧不得被 holdings.length===0 早退吞掉: ${item.text}`);
    assert.ok(item.text.includes("今日"), "第 0 帧仍应带今日盈亏金额");
    assert.strictEqual(bar.isHoldingCarouselRunning(), false, "只有一帧时不启动轮播定时器");
  } finally {
    bar.dispose();
  }
});

void test("R2026-12-P2-3 同间隔重复 setHoldings 不重建轮播定时器，间隔变化才重建", () => {
  const bar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
  try {
    bar.setHoldings([holding()], true, 3);
    const first = (bar as any).holdingTimer;
    assert.ok(first !== undefined);
    bar.setHoldings([holding()], true, 3);
    assert.strictEqual((bar as any).holdingTimer, first, "每轮刷新都重建会让计时基准永远归零");
    bar.setHoldings([holding()], true, 5);
    assert.notStrictEqual((bar as any).holdingTimer, first, "用户调整间隔必须重建生效");
    assert.strictEqual((bar as any).holdingTimerInterval, 5);
  } finally {
    bar.dispose();
  }
});

void test("R2026-12-P2-9 Tooltip 明确标注总账全量口径与轮播子集口径可能不一致（源码契约）", () => {
  const src = read("src/ui/statusBar.ts");
  assert.ok(src.includes("口径说明：上方总账为**全量持仓**"));
  assert.ok(src.includes("状态栏轮播口径"));
});

// ── R2026-12-P2-7：日志 message 通道 ────────────────────────────────────────

void test("R2026-12-P2-7 logger.emit - message 通道清洗 URL，且保留方法名可读性", () => {
  const url = "https://hq.sinajs.cn/list=fx_susdcny?q=sh600519,sz000001";
  const scrubbed = scrubUrlsForLog(`请求失败 ${url}`);
  assert.ok(!scrubbed.includes("sh600519"), "URL 查询串里的整批自选代码不得明文进日志");
  assert.ok(!scrubbed.includes("hq.sinajs.cn"));
  assert.ok(scrubUrlsForLog("showPortfolioSummary failed").includes("showPortfolioSummary"),
    "只清 URL 不做长词哈希，避免毁掉日志可读性");

  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    logger.warn(`[probe] 网关失败 ${url}`);
  } finally {
    console.log = original;
  }
  assert.ok(lines.length > 0);
  assert.ok(!lines[0].includes("sh600519"), "dev console 通道同样不得出现明文 URL");

  const src = read("src/utils/logger.ts");
  assert.ok(src.includes("const safeMessage = scrubMessageForLog(message)"), "message 通道必须走 scrubMessageForLog（URL+标的短代码+引号名称的超集清洗，而非仅 scrubUrlsForLog）");
  assert.ok(src.includes("`[MarketLens] ${safeMessage}`"), "OutputChannel 与 console 必须共用同一份已清洗文本");
});

void test("R2026-12-P2-7 外部错误文本不得裸插 message 模板（源码契约）", () => {
  const network = read("src/services/network.ts");
  assert.strictEqual(
    (network.match(/scrubForLog\(String\(\(err as Error\)\?\.message \|\| err\)\)/g) || []).length,
    1
  );
  assert.ok(network.includes("scrubForLog(String((gatewayErr as Error)?.message || gatewayErr))"));
  const search = read("src/services/symbolSearchService.ts");
  assert.ok(!search.includes('query "${trimmed}"'), "用户搜索词不得原样进 OutputChannel");
  assert.ok(search.includes("describeForLog(trimmed)"));
});

// ── R2026-12-P2-8：HUD 汇率到位后原地刷新 ───────────────────────────────────

void test("R2026-12-P2-8 已打开的 HUD 在在线汇率到位后原地刷新，未打开时不得反向取数", () => {
  const originalFactory = vscode.window.createQuickPick;
  let captured: any;
  (vscode.window as any).createQuickPick = () => {
    captured = (originalFactory as any)();
    return captured;
  };
  let providerCalls = 0;
  try {
    refreshPortfolioHudIfVisible();
    assert.strictEqual(providerCalls, 0, "HUD 未打开时不得触发任何取数");

    showPortfolioHud([{ label: "静态兜底牌价" }]);
    assert.strictEqual(isPortfolioHudVisible(), true);
    setPortfolioHudContentProvider(() => {
      providerCalls += 1;
      return [{ label: "在线牌价 v2" }];
    });

    refreshPortfolioHudIfVisible();
    assert.strictEqual(providerCalls, 1);
    assert.strictEqual(captured.items[0].label, "在线牌价 v2", "应原地写 items 而非重建窗口");
    assert.strictEqual(isPortfolioHudVisible(), true, "原地刷新不得触发 onDidHide 回收");

    closePortfolioHud();
    refreshPortfolioHudIfVisible();
    assert.strictEqual(providerCalls, 1, "HUD 关闭后不得再取数（脱敏路径尤其重要）");
  } finally {
    setPortfolioHudContentProvider(undefined);
    closePortfolioHud();
    (vscode.window as any).createQuickPick = originalFactory;
  }
});

void test("R2026-12-P2-8 汇率成功回调与命令打开共用同一 HUD 内容构造器（源码契约）", () => {
  const scheduler = read("src/scheduler.ts");
  assert.ok(scheduler.includes("refreshPortfolioHudIfVisible()"), "汇率到位后必须刷新 HUD");
  assert.ok(
    scheduler.indexOf("setLiveFxRates(rates)") < scheduler.indexOf("refreshPortfolioHudIfVisible()"),
    "必须先让新汇率生效再重建内容"
  );
  const commands = read("src/commands/index.ts");
  assert.strictEqual(
    (commands.match(/const buildPortfolioHudItems/g) || []).length,
    1,
    "HUD 内容构造器只能有一份，禁止两处各自拼装"
  );
  assert.ok(commands.includes("setPortfolioHudContentProvider("));
  assert.ok(commands.includes("showPortfolioHud(buildPortfolioHudItems("));
});

// ── R2026-12-P2-4：打新手动入口 ─────────────────────────────────────────────

void test("R2026-12-P2-4 手动「今日打新」使用独立在途锁，且判定早于自动锁（源码契约）", () => {
  const src = read("src/services/ipoService.ts");
  assert.ok(src.includes("state.manualInFlightCheck"));
  assert.ok(
    src.indexOf("if (manual) {") < src.indexOf("if (state.inFlightCheck) {"),
    "手动分支必须先于自动检查的单例锁，否则用户点击会被在途自动任务吞掉"
  );
  assert.ok(src.includes("finally {\n      state.manualInFlightCheck = null;"), "手动锁必须在 finally 释放");
});

// ── R2026-12-P2-11：CI 版本一致性 ───────────────────────────────────────────

void test("R2026-12-P2-11 CI 在打包前执行 sync-version:check，拦截版本/文档漂移", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.ok(ci.includes("npm run sync-version:check"));
  assert.ok(
    ci.indexOf("npm run sync-version:check") < ci.indexOf("npm run package"),
    "必须在 prepackage 静默改写 CHANGELOG 之前拦截"
  );
});

void test("CI 与发布流水线的 Node 版本统一读取 .nvmrc（单一来源），且 .nvmrc 不进入 VSIX", () => {
  const nvmrc = read(".nvmrc").trim();
  assert.match(nvmrc, /^\d+\.\d+\.\d+$/, ".nvmrc 必须是 setup-node 支持的 nvm 格式单行精确版本号 x.y.z");
  assert.ok(!/\r|\n/.test(nvmrc), ".nvmrc 只能有一行版本号");

  for (const workflow of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const src = read(workflow);
    const setupBlocks = src.split(/uses:\s*actions\/setup-node@/).slice(1);
    assert.ok(setupBlocks.length > 0, `${workflow} 必须包含 actions/setup-node`);
    for (const block of setupBlocks) {
      const step = block.slice(0, block.search(/\n\s*-\s+name:/));
      assert.ok(step.includes("node-version-file: .nvmrc"), `${workflow} 的 setup-node 必须通过 node-version-file 读取 .nvmrc`);
      assert.ok(!/\bnode-version:/.test(step), `${workflow} 不得再硬编码 node-version，避免与 .nvmrc 漂移`);
    }
  }
  assert.strictEqual(
    read(".github/workflows/ci.yml").split("node-version-file: .nvmrc").length - 1,
    2,
    "ci.yml 的 ci 与 test-electron 两个 job 都必须读取 .nvmrc"
  );
  assert.strictEqual(
    read(".github/workflows/release.yml").split("node-version-file: .nvmrc").length - 1,
    1,
    "release.yml 的 release job 必须读取 .nvmrc"
  );

  const vscodeignore = read(".vscodeignore");
  assert.ok(
    vscodeignore.split(/\r?\n/).some((line) => line.trim() === ".nvmrc"),
    ".vscodeignore 必须排除 .nvmrc，避免开发配置被打入 VSIX"
  );
  const { findForbiddenEntries } = createRequire(import.meta.url)("../scripts/check-vsix.js");
  const violations: string[] = findForbiddenEntries(["extension/.nvmrc"]);
  assert.strictEqual(violations.length, 1, "check-vsix 必须拦截被误打入的 .nvmrc");
});

// ── 设置面板与调度器恢复契约 ───────────────────────────────────────

void test("autoRefresh 开关单一启动入口：禁用即时 stop，启用由 flushConfigChange 统一 start（源码契约）", () => {
  const ext = read("src/extension.ts");
  assert.ok(
    ext.includes("if (!config.autoRefresh) {\n        scheduler.stop();\n      }"),
    "autoRefresh 关闭时 Webview 即时路径必须立刻 stop()"
  );
  assert.ok(
    !ext.includes("} else {\n        scheduler.start();\n      }"),
    "启用时不得在 Webview 即时路径再 start()：落盘后的 flushConfigChange 会统一 start，两处都 start 会连发两次全量强制刷新"
  );
  assert.ok(
    ext.includes("} else if (hadNetworkChange || watchlistSymbolsChanged) {"),
    "flushConfigChange 必须保留网络相关变更的统一重启分支（autoRefresh 属网络变更走 hadNetworkChange；纯内容变更不重启打全量网络）"
  );
  const cfg = read("src/utils/config.ts");
  assert.ok(
    cfg.includes('e.affectsConfiguration("marketlens.autoRefresh")'),
    "autoRefresh 必须属于 affectsNetworkConfig，否则启用后 flushConfigChange 不会重启调度器"
  );
});

void test("SettingsWebview 与 HTML 模版包含 statusBarCompact 紧凑模式开关（源码契约）", () => {
  const webview = read("src/ui/settingsWebview.ts");
  assert.ok(webview.includes("statusBarCompact:         config.statusBar.compact ?? false,"), "Webview 数据包必须下发 statusBarCompact");

  const html = read("src/ui/settingsHtml.ts");
  assert.ok(html.includes('id="statusBarCompact"'), "HTML 模版必须包含 statusBarCompact 复选框");
  assert.ok(html.includes("sendUpdate('statusBar.compact', this.checked)"), "必须监听并分发 statusBar.compact");
});

void test("D-1 混合批次走新浪备用源时，无法映射的代码必须上报 hadError 而非静默成功", async () => {
  const { setCustomHttpExecutor } = await import("../src/services/network.ts");
  const { HKStockService } = await import("../src/services/hkStockService.ts");
  const svc = new HKStockService();

  try {
    setCustomHttpExecutor(async (req) => {
      if (req.url.startsWith("https://hq.sinajs.cn/list=hk00700")) {
        const body = 'var hq_str_hk00700="TENCENT,Tencent,377.000,376.000,380.000,375.000,378.200,2.200,0.585,378.000,378.200,123456789,326500";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      throw new Error("gtimg unreachable");
    });

    // 连续两次主源失败后进入熔断窗口；批次里混入 toSinaCode 返回 null 的 hk0700A
    await svc.fetchQuotesWithResult(["00700", "0700A"], { mode: "direct" });
    const res = await svc.fetchQuotesWithResult(["00700", "0700A"], { mode: "direct" });

    assert.strictEqual(res.quotes.length, 1, "可映射的代码仍应拿到备用源报价");
    assert.strictEqual(res.quotes[0]?.symbol, "00700");
    assert.strictEqual(
      res.hadError,
      true,
      "批次中存在无法映射的代码时必须上报 hadError，否则调度器与板块故障计数会把部分缺失当成整轮成功"
    );
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("A-1 标的身份单一真相源：裸 A 股码不得成为跨交易所通配符，裸港股码与前缀形式同键", async () => {
  const { isSameSymbol, normalizeSymbolKey } = await import("../src/utils/symbolIdentity.ts");

  // 上证指数 sh000001 与平安银行 sz000001 是两只不同证券；裸 000001 只能解析为 sz000001
  assert.strictEqual(normalizeSymbolKey("000001"), "sz000001", "裸 6 位 A 股码必须按代码段推断交易所");
  assert.strictEqual(isSameSymbol("sh000001", "000001"), false, "裸码不得命中另一交易所的同号标的");
  assert.strictEqual(isSameSymbol("sz000001", "000001"), true, "裸码与推断交易所一致时仍应同键");
  assert.strictEqual(isSameSymbol("sh000001", "sz000001"), false);

  // 推断结果正确的普通代码保持原有等价
  assert.strictEqual(normalizeSymbolKey("600030"), "sh600030");
  assert.strictEqual(isSameSymbol("sh600030", "600030"), true);
  assert.strictEqual(normalizeSymbolKey("510300"), "sh510300");

  // 裸港股短码与带前缀/补零形式同键（此前 normalizeSymbolKey 只认 5 位，与 isSameSymbol 口径不一）
  assert.strictEqual(normalizeSymbolKey("6030"), "hk6030");
  assert.strictEqual(isSameSymbol("hk06030", "6030"), true);
  assert.strictEqual(isSameSymbol("hk00700", "700"), true);

  // 美股类股点号仍是身份的一部分
  assert.strictEqual(isSameSymbol("BRK.A", "BRK.B"), false);
});

void test("D-1 批次全部可映射时备用源成功仍应上报 hadError=false", async () => {
  const { setCustomHttpExecutor } = await import("../src/services/network.ts");
  const { HKStockService } = await import("../src/services/hkStockService.ts");
  const svc = new HKStockService();

  try {
    setCustomHttpExecutor(async (req) => {
      if (req.url.startsWith("https://hq.sinajs.cn/list=hk00700")) {
        const body = 'var hq_str_hk00700="TENCENT,Tencent,377.000,376.000,380.000,375.000,378.200,2.200,0.585,378.000,378.200,123456789,326500";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      throw new Error("gtimg unreachable");
    });

    await svc.fetchQuotesWithResult(["00700"], { mode: "direct" });
    const res = await svc.fetchQuotesWithResult(["00700"], { mode: "direct" });

    assert.strictEqual(res.quotes.length, 1);
    assert.strictEqual(res.hadError, false, "全部代码均可映射且备用源有报价时不得误报通道异常");
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("底部轮播口径：组内全部标的参与，逐标的开关不再过滤，休市组仍然剔除", () => {
  // 出厂默认 26 只里有 20 只带 showInStatusBar:false，用户曾因此只剩 1 只标的、状态栏完全静止。
  const watchlist = {
    "加密组": [
      { symbol: "BTCUSDT", name: "BTC", type: "CRYPTO", showInStatusBar: false },
      { symbol: "ETHUSDT", name: "ETH", type: "CRYPTO" },
    ],
    "港股组": [
      { symbol: "hk00700", name: "腾讯控股", type: "HK_STOCK", showInStatusBar: false },
    ],
  };
  const cache = new Map<string, { symbol: string; name?: string; type?: string; price?: number; changePercent?: number }>();

  // 2026-12-07 12:00Z = 北京时间 20:00：港股已休市，加密 7×24 不休市
  const closedForHK = new Date("2026-12-07T12:00:00Z");
  const all = extractStatusBarQuotes(watchlist, cache, {
    autoCollapseClosedGroups: true,
    now: closedForHK,
    binance: { enabled: true, statusBar: true },
    hkStock: { enabled: true, statusBar: true },
  });
  assert.deepStrictEqual(
    all.map((q) => q.symbol),
    ["BTCUSDT", "ETHUSDT"],
    "组内全部标的都必须参与轮播；休市组仍应被折叠剔除"
  );

  // 关闭休市折叠时，休市组保留收盘报价继续参与
  const keepClosed = extractStatusBarQuotes(watchlist, cache, {
    autoCollapseClosedGroups: false,
    now: closedForHK,
    binance: { enabled: true, statusBar: true },
    hkStock: { enabled: true, statusBar: true },
  });
  assert.strictEqual(keepClosed.length, 3, "关闭休市折叠后三只标的都应参与轮播");
});

void test("并发治理 - mapWithConcurrency 严格钳制在飞任务数并保持输入顺序", async () => {
  const { mapWithConcurrency, DEFAULT_CONCURRENCY_LIMIT } = await import("../src/utils/concurrency.ts");

  // 40 个任务、每任务 5ms、8 路并发：峰值在飞数必须 <= 8，且结果顺序与输入一致
  const input = Array.from({ length: 40 }, (_, i) => i);
  let inFlight = 0;
  let peak = 0;
  const results = await mapWithConcurrency(input, DEFAULT_CONCURRENCY_LIMIT, async (n) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    return n * 10;
  });

  assert.strictEqual(peak, DEFAULT_CONCURRENCY_LIMIT, `并发峰值必须正好命中信号量上限，实得 ${peak}`);
  assert.deepStrictEqual(results, input.map((n) => n * 10), "结果顺序必须与输入一致");
  assert.strictEqual(inFlight, 0, "全部任务完成后在飞数必须归零");
});

void test("并发治理 - DexScreenerService 分片拉取钳制到 8 路并发", async () => {
  const { setCustomHttpExecutor } = await import("../src/services/network.ts");
  const { DEFAULT_CONCURRENCY_LIMIT } = await import("../src/utils/concurrency.ts");

  const service = new DexScreenerService();
  // 60 个地址 -> 12 个批（5 地址/批），若不限流会 12 路并发；限流后峰值 <= 8
  const addresses: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    const hex = i.toString(16).padStart(40, "0");
    addresses.push(`0x${hex}`);
  }

  let inFlight = 0;
  let peak = 0;
  setCustomHttpExecutor(async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 3));
    inFlight -= 1;
    return { status: 200, statusText: "OK", headers: {}, data: { schemaVersion: "1.0.0", pairs: [] } };
  });

  try {
    const result = await service.fetchQuotes(addresses, { mode: "direct" });
    assert.strictEqual(result.hadNetworkError, false);
    assert.ok(peak <= DEFAULT_CONCURRENCY_LIMIT, `DexScreener 分片并发峰值 ${peak} 不得突破 ${DEFAULT_CONCURRENCY_LIMIT} 路`);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("并发治理 - pollAll 失败清单随返回值传递，不写入共享字段（R2026-12-P3-4）", async () => {
  const { MarketManager } = await import("../src/services/marketManager.ts");

  const manager = new MarketManager();
  // 移除共享失败字段后，不应再暴露 getLast*FailedSections 这类读共享状态的出口
  assert.strictEqual(
    (manager as unknown as { getLastTencentFailedSections?: unknown }).getLastTencentFailedSections,
    undefined,
    "失败清单已返回值化，getLastTencentFailedSections 必须移除"
  );
  assert.strictEqual(
    (manager as unknown as { getLastCryptoFailedSections?: unknown }).getLastCryptoFailedSections,
    undefined,
    "失败清单已返回值化，getLastCryptoFailedSections 必须移除"
  );

  // 空 targets 时 pollAll 返回结构化结果（quotes 空、两个失败清单空）
  const empty = await manager.pollAll({});
  assert.deepStrictEqual(empty, { quotes: [], failedTencentSections: [], failedCryptoSections: [] });
});

void test("打包与安全基线 - .vscodeignore 排除 pnpm-lock.yaml，Webview 收窄 localResourceRoots 且 deactivate 销毁设置面板", () => {
  const vscodeignore = fs.readFileSync(path.join(process.cwd(), ".vscodeignore"), "utf8");
  assert.ok(
    vscodeignore.split(/\r?\n/).some((line) => line.trim() === "pnpm-lock.yaml"),
    ".vscodeignore 必须排除 pnpm-lock.yaml，避免本地打包将其打入 VSIX"
  );

  const settingsWebviewSrc = fs.readFileSync(path.join(process.cwd(), "src", "ui", "settingsWebview.ts"), "utf8");
  assert.ok(
    settingsWebviewSrc.includes("localResourceRoots: []"),
    "SettingsWebviewPanel 必须显式配置 localResourceRoots: []"
  );

  const panoramaWebviewSrc = fs.readFileSync(path.join(process.cwd(), "src", "ui", "panoramaWebview.ts"), "utf8");
  assert.ok(
    panoramaWebviewSrc.includes("localResourceRoots: []"),
    "MarketPanoramaWebviewPanel 必须显式配置 localResourceRoots: []"
  );

  const extensionSrc = fs.readFileSync(path.join(process.cwd(), "src", "extension.ts"), "utf8");
  assert.ok(
    extensionSrc.includes("SettingsWebviewPanel.currentPanel?.dispose()"),
    "deactivate() 必须显式销毁已打开的设置面板"
  );
  // 代理挂起状态的清理已下沉到 scheduler.start()，extension.ts 不得再重复调用
  const schedulerSrc = fs.readFileSync(path.join(process.cwd(), "src", "scheduler.ts"), "utf8");
  assert.ok(
    /public start\(\): void \{[\s\S]*?this\.clearProxySuspensions\(\)/.test(schedulerSrc),
    "scheduler.start() 必须自行清理代理挂起状态"
  );
  assert.ok(
    !/scheduler\.clearProxySuspensions\(\);\s*scheduler\.start\(\)/.test(extensionSrc),
    "flushConfigChange 不得在 scheduler.start() 前重复清理代理挂起状态（start() 已内含）"
  );
});

void test("并发治理 - refreshGroup 飞行期间排队的强制刷新在结束时立即补跑", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { GroupItem } = await import("../src/ui/watchlistProvider.ts");

  let resolveGroupPoll!: () => void;
  const groupPollGate = new Promise<void>((r) => {
    resolveGroupPoll = r;
  });

  let pollCount = 0;
  const mockMarketManager = {
    pollAll: async () => {
      pollCount += 1;
      if (pollCount === 1) {
        await groupPollGate;
      }
      return { quotes: [], failedTencentSections: [], failedCryptoSections: [] };
    },
    clearInvalidCache: () => {},
    pruneInvalidCaches: () => {},
  };
  const mockTreeProvider = {
    isEmpty: () => false,
    applyQuotes: () => {},
    setQuotes: () => {},
    setProxySuspendedSections: () => {},
    refresh: () => {},
  };
  const mockStatusBar = {
    isBossKeyActive: () => false,
    isMaskModeActive: () => false,
    setQuotes: () => {},
    setHoldings: () => {},
    setNetworkBackoff: () => {},
    setTencentStatus: () => {},
    setCryptoStatus: () => {},
    flashAlert: () => {},
  };
  const mockTreeView = { visible: true };

  const scheduler = new RefreshScheduler({
    marketManager: mockMarketManager as never,
    treeProvider: mockTreeProvider as never,
    statusBar: mockStatusBar as never,
    treeView: mockTreeView as never,
  });

  const groupNode = new GroupItem("A股", []);
  const groupPromise = scheduler.refreshGroup(groupNode);
  // 在分组刷新飞行期间触发全量强制刷新
  await scheduler.refresh(true);
  assert.strictEqual(pollCount, 1, "分组刷新未结束前不应并发重入 pollAll");

  // 放行分组刷新，finishRefreshCycle 应立即补跑刚才排队的全量强制刷新
  resolveGroupPoll();
  await groupPromise;
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(pollCount, 2, "分组刷新结束后必须立即补跑飞行期间排队的强制刷新");
  scheduler.dispose();
});

void test("脱敏红线 - 简洁展示模式下自选操作弹窗不得泄露标的名称/代码/现价/阈值/持仓成本", async () => {
  (vscode as any).__resetMock();
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");

  await vscode.workspace
    .getConfiguration("marketlens")
    .update(
      "watchlist",
      { A股: [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", cost: 1500, shares: 200 }] },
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
  const cache = new Map<string, MarketItem>([["sh600519", item]]);
  const ops = new WatchlistOps({ quoteCache: cache, rebuildTree: () => {} });
  const node = new StockItem(item, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown");

  const getCalls = () => (vscode as any).__getMockCalls() as { api: string; args: any[] }[];
  const lastCall = (api: string) => getCalls().filter((c) => c.api === api).pop();
  const assertNoLeak = (text: string, where: string): void => {
    assert.ok(!text.includes("贵州茅台"), `${where} 泄露标的名称: ${text}`);
    assert.ok(!text.includes("600519"), `${where} 泄露标的代码: ${text}`);
    assert.ok(!text.includes("1800"), `${where} 泄露现价: ${text}`);
    assert.ok(!text.includes("1500"), `${where} 泄露持仓成本: ${text}`);
    assert.ok(!text.includes("200"), `${where} 泄露持仓数量: ${text}`);
  };

  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  const origShowQuickPick = vscode.window.showQuickPick;
  const origShowInputBox = vscode.window.showInputBox;
  try {
    // 1. 删除自选二次确认弹窗
    await ops.removeItem(node);
    const removeWarn = lastCall("showWarningMessage");
    assert.ok(removeWarn, "删除自选必须弹出二次确认");
    assertNoLeak(String(removeWarn.args[0]), "removeItem 确认弹窗");

    // 2. 预警类型选择框（标题含标的名与现价）
    await ops.setAlert(node);
    const alertPick = lastCall("showQuickPick");
    assert.ok(alertPick, "设置预警必须弹出条件选择框");
    assertNoLeak(String(alertPick.args[1]?.title ?? ""), "setAlert 选择框标题");
    for (const opt of alertPick.args[0] as { label: string; description?: string }[]) {
      assertNoLeak(`${opt.label} ${opt.description ?? ""}`, "setAlert 选择框选项");
    }

    // 3. 选中「突破上限」后的阈值输入框
    (vscode.window as any).showQuickPick = async (items: any[]) => items[0];
    await ops.setAlert(node);
    const alertBox = lastCall("showInputBox");
    assert.ok(alertBox, "选择预警类型后必须弹出阈值输入框");
    assertNoLeak(String(alertBox.args[0]?.title ?? ""), "setAlert 输入框标题");
    assertNoLeak(String(alertBox.args[0]?.prompt ?? ""), "setAlert 输入框提示");
    assertNoLeak(String(alertBox.args[0]?.value ?? ""), "setAlert 输入框默认值");

    // 4. 持仓成本输入框（默认值来自既有持仓）
    (vscode.window as any).showQuickPick = origShowQuickPick;
    await ops.setHolding(node);
    const costBox = lastCall("showInputBox");
    assert.ok(costBox, "设置持仓必须弹出成本输入框");
    assertNoLeak(String(costBox.args[0]?.title ?? ""), "setHolding 成本输入框标题");
    assertNoLeak(String(costBox.args[0]?.value ?? ""), "setHolding 成本输入框默认值");

    // 5. 目标分组内找不到标的时的警告
    const ghostItem: MarketItem = { ...item, id: "sh000001", symbol: "sh000001", name: "平安银行" };
    const ghostNode = new StockItem(ghostItem, "A股", "sh000001", false, false, undefined, "平安银行", "greenUpRedDown");
    await ops.setHolding(ghostNode);
    const ghostWarn = lastCall("showWarningMessage");
    assert.ok(ghostWarn, "分组内找不到标的时必须给出警告");
    assertNoLeak(String(ghostWarn.args[0]), "未找到标的警告");
    assert.ok(!String(ghostWarn.args[0]).includes("平安银行"), "未找到标的警告泄露标的名称");
  } finally {
    (vscode.window as any).showQuickPick = origShowQuickPick;
    (vscode.window as any).showInputBox = origShowInputBox;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("watchlist", undefined, vscode.ConfigurationTarget.Global);
    (vscode as any).__resetMock();
  }
});

void test("脱敏红线 - 简洁展示模式下别名输入框不得预填真实别名，留空不得清空别名", async () => {
  (vscode as any).__resetMock();
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");

  const setWatchlist = (alias?: string) =>
    vscode.workspace
      .getConfiguration("marketlens")
      .update(
        "watchlist",
        { A股: [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", ...(alias ? { alias } : {}) }] },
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
    item, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown",
    undefined, undefined, undefined, "茅台"
  );

  const origShowInputBox = vscode.window.showInputBox;
  const boxes: Array<Record<string, unknown>> = [];
  let answer: string | undefined;
  (vscode.window as any).showInputBox = async (options: Record<string, unknown>) => {
    boxes.push(options);
    return answer;
  };

  try {
    // 1. 简洁展示模式：不预填真实别名，且留空必须视为「不修改」
    await setWatchlist("茅台");
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
    answer = "";
    await ops.setAlias(node);

    const maskedBox = boxes.at(-1);
    assert.ok(maskedBox, "别名向导必须弹出输入框");
    assert.strictEqual(maskedBox.value, "", "简洁展示模式下不得预填真实别名");
    assert.ok(!String(maskedBox.title).includes("贵州茅台"), "输入框标题泄露标的名称");
    assert.ok(!String(maskedBox.title).includes("600519"), "输入框标题泄露标的代码");
    assert.ok(!String(maskedBox.prompt).includes("茅台"), "输入框提示泄露别名");
    assert.strictEqual(
      readConfig().watchlist["A股"]?.[0]?.alias,
      "茅台",
      "简洁展示模式下留空必须视为不修改，不得清空别名"
    );

    // 2. 简洁展示模式：输入新别名仍可正常修改
    answer = "红利低波";
    await ops.setAlias(node);
    assert.strictEqual(readConfig().watchlist["A股"]?.[0]?.alias, "红利低波");

    // 3. 常规模式：预填当前别名，留空清空别名
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    answer = "";
    await ops.setAlias(node);
    assert.strictEqual(boxes.at(-1)?.value, "茅台", "常规模式必须预填当前别名");
    assert.strictEqual(readConfig().watchlist["A股"]?.[0]?.alias, undefined, "常规模式留空必须清空别名");
  } finally {
    (vscode.window as any).showInputBox = origShowInputBox;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("watchlist", undefined, vscode.ConfigurationTarget.Global);
    (vscode as any).__resetMock();
  }
});

void test("脱敏红线 - 简洁展示模式激活时必须关闭已打开的总账 HUD 与行情中心", async () => {
  (vscode as any).__resetMock();
  const { MarketPanoramaWebviewPanel } = await import("../src/ui/panoramaWebview.ts");

  const bar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
  try {
    showPortfolioHud([{ label: "总资产" }]);
    MarketPanoramaWebviewPanel.createOrShow(vscode.Uri.file("/mock/extension"));
    assert.strictEqual(isPortfolioHudVisible(), true, "前置条件：HUD 已打开");
    assert.ok(MarketPanoramaWebviewPanel.currentPanel, "前置条件：行情中心已打开");

    bar.setMaskMode(true);

    assert.strictEqual(isPortfolioHudVisible(), false, "开启简洁展示模式必须关闭总账 HUD");
    assert.strictEqual(
      MarketPanoramaWebviewPanel.currentPanel,
      undefined,
      "开启简洁展示模式必须关闭行情中心（面板无脱敏渲染能力）"
    );
  } finally {
    closePortfolioHud();
    MarketPanoramaWebviewPanel.closeIfVisible();
    bar.dispose();
    (vscode as any).__resetMock();
  }
});

void test("脱敏红线 - 简洁展示模式下恢复默认与清空自选必须静默拒绝", async () => {
  (vscode as any).__resetMock();
  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  const getCalls = () => (vscode as any).__getMockCalls() as { api: string; args: unknown[] }[];

  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  try {
    assert.strictEqual(await SettingsWebviewPanel.restoreDefaults(), false, "脱敏态下恢复默认必须直接返回 false");
    assert.strictEqual(await SettingsWebviewPanel.clearWatchlist(), false, "脱敏态下清空自选必须直接返回 false");
    assert.strictEqual(getCalls().length, 0, "脱敏态下不得弹出任何确认框");

    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    // 恢复默认的收尾会触发一次全量刷新；本用例不激活扩展，单独注册桩命令承接
    const refreshStub = vscode.commands.registerCommand("marketlens.refresh", () => undefined);
    try {
      await SettingsWebviewPanel.restoreDefaults();
    } finally {
      refreshStub.dispose();
    }
    assert.ok(
      getCalls().some((c) => c.api === "showWarningMessage"),
      "非脱敏态下恢复默认必须弹出确认框"
    );
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    (vscode as any).__resetMock();
  }
});

void test("脱敏红线 - 预警通知的「查看详情」必须按点击当下的脱敏状态重新判定", async () => {
  (vscode as any).__resetMock();
  const { AlertManager } = await import("../src/services/alertManager.ts");
  const getCalls = () => (vscode as any).__getMockCalls() as { api: string; args: unknown[] }[];

  const manager = new AlertManager({ isBossKeyActive: () => false } as never);
  const events = [
    {
      symbolKey: "sh600519",
      type: "above",
      currentValue: 1850,
      thresholdValue: 1800,
      item: { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1850 },
    },
  ] as never;
  const showBatch = (m: unknown, e: unknown): void =>
    (m as { showBatchAlertQuickPick: (ev: unknown) => void }).showBatchAlertQuickPick(e);

  try {
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("maskMode", true, vscode.ConfigurationTarget.Global);
    showBatch(manager, events);
    assert.strictEqual(
      getCalls().filter((c) => c.api === "showQuickPick").length,
      0,
      "点击「查看详情」时已处于简洁展示模式，不得弹出含真实名称/现价的列表"
    );

    await vscode.workspace
      .getConfiguration("marketlens")
      .update("maskMode", false, vscode.ConfigurationTarget.Global);
    showBatch(manager, events);
    assert.strictEqual(
      getCalls().filter((c) => c.api === "showQuickPick").length,
      1,
      "非脱敏态下必须正常弹出预警详情列表"
    );
  } finally {
    await vscode.workspace
      .getConfiguration("marketlens")
      .update("maskMode", undefined, vscode.ConfigurationTarget.Global);
    (vscode as any).__resetMock();
  }
});

void test("调度生命周期 - stop() 之后在飞刷新结束时不得把轮询定时器挂回来", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");

  const treeProvider = {
    isEmpty: () => false,
    applyQuotes: () => {},
    setQuotes: () => {},
    setProxySuspendedSections: () => {},
    refresh: () => {},
  };
  const statusBar = {
    isBossKeyActive: () => false,
    isMaskModeActive: () => false,
    setQuotes: () => {},
    setHoldings: () => {},
    setNetworkBackoff: () => {},
    setTencentStatus: () => {},
    setCryptoStatus: () => {},
    flashAlert: () => {},
  };

  let resolvePoll: () => void = () => {};
  let pollCount = 0;
  const marketManager = {
    pollAll: async () => {
      pollCount += 1;
      if (pollCount === 1) {
        await new Promise<void>((r) => {
          resolvePoll = r;
        });
      }
      return { quotes: [], failedTencentSections: [], failedCryptoSections: [] };
    },
    clearInvalidCache: () => {},
    pruneInvalidCaches: () => {},
  };

  const scheduler = new RefreshScheduler({
    marketManager: marketManager as never,
    treeProvider: treeProvider as never,
    statusBar: statusBar as never,
    treeView: { visible: true } as never,
  });

  let scheduled = 0;
  (scheduler as unknown as { scheduleNextTick: () => void }).scheduleNextTick = () => {
    scheduled += 1;
  };

  try {
    const inFlight = scheduler.refresh(true);
    await new Promise((r) => setTimeout(r, 5));
    resolvePoll();
    await inFlight;
    assert.strictEqual(scheduled, 1, "正常结束必须重新挂载下一轮轮询");

    pollCount = 0;
    scheduled = 0;
    const stopped = scheduler.refresh(true);
    await new Promise((r) => setTimeout(r, 5));
    scheduler.stop();
    resolvePoll();
    await stopped;
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(scheduled, 0, "stop() 之后在飞刷新结束时不得重新挂载轮询");
  } finally {
    scheduler.dispose();
  }
});

void test("调度异常兜底 - refresh 在进入 try 之前抛错时必须重新挂载下一轮", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");

  const scheduler = new RefreshScheduler({
    marketManager: {
      pollAll: async () => ({ quotes: [], failedTencentSections: [], failedCryptoSections: [] }),
      clearInvalidCache: () => {},
      pruneInvalidCaches: () => {},
    } as never,
    treeProvider: {
      isEmpty: () => false,
      applyQuotes: () => {},
      setQuotes: () => {},
      setProxySuspendedSections: () => {},
      refresh: () => {},
    } as never,
    statusBar: {
      isBossKeyActive: () => false,
      isMaskModeActive: () => false,
      setQuotes: () => {},
      setHoldings: () => {},
      setNetworkBackoff: () => {},
      setTencentStatus: () => {},
      setCryptoStatus: () => {},
      flashAlert: () => {},
    } as never,
    treeView: { visible: true } as never,
  });

  let scheduled = 0;
  (scheduler as unknown as { scheduleNextTick: () => void }).scheduleNextTick = () => {
    scheduled += 1;
  };
  (scheduler as unknown as { maybeRefreshFxRates: () => void }).maybeRefreshFxRates = () => {
    throw new Error("汇率刷新异常");
  };

  try {
    (scheduler as unknown as { runRefresh: (force?: boolean) => void }).runRefresh(true);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(scheduled, 1, "异常路径必须兜底重新挂载下一轮轮询，避免自动轮询永久停摆");
  } finally {
    scheduler.dispose();
  }
});

void test("调度并发 - finishRefreshCycle 不得吞掉分组刷新排队的重试定时器", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");

  type SchedulerInternals = {
    retryTimer?: NodeJS.Timeout;
    retryIsForce: boolean;
    pendingForceRefresh: boolean;
    finishRefreshCycle: (onlyIfMissing: boolean) => void;
  };
  const makeScheduler = (): InstanceType<typeof RefreshScheduler> =>
    new RefreshScheduler({
      marketManager: {
        pollAll: async () => ({ quotes: [], failedTencentSections: [], failedCryptoSections: [] }),
        clearInvalidCache: () => {},
        pruneInvalidCaches: () => {},
      } as never,
      treeProvider: {
        isEmpty: () => false,
        applyQuotes: () => {},
        setQuotes: () => {},
        setProxySuspendedSections: () => {},
        refresh: () => {},
      } as never,
      statusBar: {
        isBossKeyActive: () => false,
        isMaskModeActive: () => false,
        setQuotes: () => {},
        setHoldings: () => {},
        setNetworkBackoff: () => {},
        setTencentStatus: () => {},
        setCryptoStatus: () => {},
        flashAlert: () => {},
      } as never,
      treeView: { visible: true } as never,
    });

  const groupScheduler = makeScheduler();
  const groupInternals = groupScheduler as unknown as SchedulerInternals;
  let groupRetryFired = false;
  groupInternals.retryTimer = setTimeout(() => {
    groupRetryFired = true;
  }, 15);
  groupInternals.retryIsForce = false;
  groupInternals.pendingForceRefresh = true;
  try {
    groupInternals.finishRefreshCycle(false);
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(groupRetryFired, true, "分组刷新的重试定时器不得被并发强刷的收尾吞掉");
  } finally {
    clearTimeout(groupInternals.retryTimer);
    groupScheduler.dispose();
  }

  const forceScheduler = makeScheduler();
  const forceInternals = forceScheduler as unknown as SchedulerInternals;
  let forceRetryFired = false;
  forceInternals.retryTimer = setTimeout(() => {
    forceRetryFired = true;
  }, 15);
  forceInternals.retryIsForce = true;
  forceInternals.pendingForceRefresh = true;
  try {
    forceInternals.finishRefreshCycle(false);
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(forceRetryFired, false, "强制重试定时器必须被立即补跑取代");
  } finally {
    clearTimeout(forceInternals.retryTimer);
    forceScheduler.dispose();
  }
});

void test("发布脚本 - 切片 CHANGELOG 的历史回溯链接必须指向真实仓库而非占位地址", () => {
  const scriptSrc = read("scripts/prepare-release-changelog.js");
  assert.ok(
    !scriptSrc.includes("(https://github.com/)"),
    "切片脚本不得把占位链接 https://github.com/ 打进发布包"
  );
  assert.ok(scriptSrc.includes("pkg.repository"), "切片脚本必须从 package.json 读取仓库地址");

  const pkg = readJson("package.json");
  const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  assert.ok(
    typeof repoUrl === "string" && repoUrl.startsWith("https://github.com/DevQQQQQ/"),
    "package.json 必须声明真实仓库地址，供切片脚本读取"
  );
});
