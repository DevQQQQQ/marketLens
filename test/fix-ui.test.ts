// test/fix-ui.test.ts
// UI/Webview/脱敏展示/设置写入审计修复回归测试。
import assert from "node:assert";
import test from "node:test";
import { createHash } from "node:crypto";

import { getSettingsWebviewHtml } from "../src/ui/settingsHtml.ts";
import { GroupItem, StockItem, WatchlistProvider } from "../src/ui/watchlistProvider.ts";
import { StatusBar } from "../src/ui/statusBar.ts";
import { escapeMarkdownInline } from "../src/utils/format.ts";
import { describeForLog, scrubMessageForLog } from "../src/utils/logger.ts";
import type { MarketItem } from "../src/types/index.ts";
import fs from "node:fs";

const item: MarketItem = {
  id: "sh600519",
  symbol: "sh600519",
  name: "贵州茅台",
  type: "A_SHARE",
  price: 1800,
  changePercent: 1.5,
};

void test("fix-ui P1 - 设置面板阈值输入不再引用未定义 key，防抖保存按行触发", () => {
  const html = getSettingsWebviewHtml("nonce-fix", "1.4.6", "vscode-resource://", {
    watchlist: { "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }] },
    alerts: { sh600519: { symbol: "sh600519", above: 1900, enabled: true } },
  } as any);

  const start = html.indexOf("function bindAlertTableEvents(");
  assert.ok(start >= 0, "生成脚本必须包含 bindAlertTableEvents");
  let depth = 0;
  let end = -1;
  for (let i = html.indexOf("{", start); i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > start, "bindAlertTableEvents 函数体必须可提取");
  const fnText = html.slice(start, end);

  const listeners: Array<() => void> = [];
  const fakeInput = {
    addEventListener: (_evt: string, fn: () => void) => listeners.push(fn),
  };
  const fakeTr = {
    getAttribute: (name: string) => (name === "data-key" ? "sh600519" : null),
    querySelectorAll: () => [fakeInput],
    querySelector: () => null,
  };
  const fakeTbody = { querySelectorAll: () => [fakeTr] };
  const timers: Record<string, unknown> = {};
  let updated = 0;
  let sent = 0;
  const factory = new Function(
    "alertSaveTimers",
    "updateAlertRuleFromRow",
    "sendAlertRuleForRow",
    "showToast",
    "setTimeout",
    "clearTimeout",
    `${fnText}; return bindAlertTableEvents;`
  );
  const bind = factory(
    timers,
    () => updated++,
    () => sent++,
    () => undefined,
    (fn: () => void) => {
      fn();
      return 1;
    },
    () => undefined
  );
  bind(fakeTbody);
  assert.strictEqual(listeners.length, 1);
  listeners[0]!();
  assert.strictEqual(updated, 1, "input 必须先更新本行规则");
  assert.strictEqual(sent, 1, "防抖到期必须发送本行增量（旧实现在此抛 ReferenceError）");
  assert.ok("sh600519" in timers, "防抖定时器必须以本行 data-key 为键");
});

void test("fix-ui P2 - 脱敏态设置面板 HTML 不含真实标的/分组/代理", () => {
  const html = getSettingsWebviewHtml("nonce-mask2", "1.4.6", "vscode-resource://", {
    maskMode: true,
    proxyUrl: "http://alice:s3cr3t@127.0.0.1:7890",
    proxyPort: 7890,
    watchlist: { "我的持仓组": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", cost: 1500, shares: 100 }] },
    alerts: { sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1900, enabled: true } },
  } as any);
  for (const secret of ["贵州茅台", "sh600519", "我的持仓组", "alice", "s3cr3t", "1900"]) {
    assert.ok(!html.includes(secret), `脱敏态 HTML 不得包含 ${secret}`);
  }
  assert.ok(html.includes("dirtyControlIds"), "快照覆盖保护必须存在");
  assert.ok(html.includes("activeValue"), "表格正在编辑值保护必须存在");
});

void test("fix-ui P2/P3 - Markdown 转义覆盖反斜杠/竖线/强调字符", () => {
  const out = escapeMarkdownInline("a\\|b *c* _d_ ~e~ #f [g](command:x)");
  assert.ok(out.includes("\\\\"), out);
  assert.ok(out.includes("\\|"), out);
  assert.ok(out.includes("\\*c\\*"), out);
  assert.ok(out.includes("\\_d\\_"), out);
  assert.ok(out.includes("\\~e\\~"), out);
  assert.ok(out.includes("\\[g\\]"), out);
});

void test("fix-ui P2 - 日志标签带进程盐不可字典复现，message 清洗短代码与引号名", () => {
  const unsalted = "#" + createHash("sha1").update("sh600519").digest("hex").slice(0, 6);
  assert.notStrictEqual(describeForLog("sh600519"), unsalted, "不得是无盐 sha1，字典可枚举");
  assert.strictEqual(describeForLog("sh600519"), describeForLog("sh600519"), "进程内必须稳定");
  const cleaned = scrubMessageForLog("标的 sh600519 与「贵州茅台」及 BTCUSDT 失败 showPortfolioSummary");
  assert.ok(!cleaned.includes("sh600519"), cleaned);
  assert.ok(!cleaned.includes("贵州茅台"), cleaned);
  assert.ok(!cleaned.includes("BTCUSDT"), cleaned);
  assert.ok(cleaned.includes("showPortfolioSummary"), "普通方法名保留可读性");
});

void test("fix-ui P2 - 分组脱敏收敛且代理 Tooltip 剥离查询 token", () => {
  const masked = new GroupItem("我的持仓组", [], "changeDesc", false, false, "", false, true,
    "http://alice:s3cr3t@127.0.0.1:7890?token=abc123", true);
  assert.strictEqual(masked.label, "****");
  assert.strictEqual(masked.description, "(****)");
  const maskedTip = String((masked.tooltip as any)?.value ?? masked.tooltip ?? "");
  assert.ok(!maskedTip.includes("我的持仓组") && !maskedTip.includes("abc123"), maskedTip);
  const plain = new GroupItem("Binance", [], "default", false, false, "", false, true,
    "http://alice:s3cr3t@127.0.0.1:7890?token=abc123");
  const tip = String((plain.tooltip as any)?.value ?? "");
  assert.ok(!tip.includes("alice") && !tip.includes("s3cr3t") && !tip.includes("abc123"), tip);
  assert.ok(tip.includes("127.0.0.1:7890"), tip);
  plain.setMasked(true);
  assert.strictEqual(plain.label, "****");
  plain.setMasked(false);
  assert.strictEqual(plain.label, "Binance");
});

void test("fix-ui P2 - StockItem.refresh 区分未提供与已删除", () => {
  const node = new StockItem(item, "A股", "sh600519", false, false,
    { symbol: "sh600519", above: 1900, enabled: true }, "贵州茅台", "redUpGreenDown", 1500, 100, true, "茅台");
  node.refresh(item, false, false, undefined, undefined, "redUpGreenDown");
  assert.ok(node.alertRule, "undefined 表示未提供，必须保留");
  assert.strictEqual(node.cost, 1500);
  node.refresh(item, false, false, null, null, "redUpGreenDown", null, null, null, null);
  assert.strictEqual(node.alertRule, undefined, "null 表示已删除，必须清除旧预警");
  assert.strictEqual(node.cost, undefined);
  assert.strictEqual(node.shares, undefined);
  assert.strictEqual(node.alias, undefined);
  assert.ok(!String(node.description).includes("🔔"), "删除预警后铃铛必须消失");
});

void test("fix-ui P3 - 重复标的 TreeItem ID 唯一，禁用板块排序模式保留", () => {
  const provider = new WatchlistProvider(false);
  provider.buildTree(
    { "A股": [
      { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" },
      { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" },
    ] } as any,
    new Map()
  );
  const children = provider.getGroups()[0]!.children;
  assert.strictEqual(children.length, 2);
  assert.notStrictEqual(children[0]!.id, children[1]!.id, "同组重复标的 ID 不得相同");
  provider.setAllGroupSortModes({ "基金": "changeDesc" });
  provider.buildTree(
    { "基金": [{ symbol: "sh510300", name: "沪深300ETF", type: "A_SHARE" }] } as any,
    new Map(),
    { fund: false, aShare: true, hkStock: true, usStock: true, binance: true, alpha: true }
  );
  assert.strictEqual(provider.getGroupSortMode("基金"), "changeDesc", "禁用板块的排序模式不得被清理");
});

void test("fix-ui P3 - 拖拽 payload 最小化且 drop 校验伪造条目", async () => {
  const provider = new WatchlistProvider(false);
  provider.buildTree(
    { "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }] } as any,
    new Map()
  );
  const group = provider.getGroups()[0]!;
  // mock 无 DataTransferItem 构造器且 ESM 命名空间不可补桩，payload 最小化走源码契约断言
  const providerSrc = fs.readFileSync(new URL("../src/ui/watchlistProvider.ts", import.meta.url), "utf8");
  const dragBlock = providerSrc.slice(providerSrc.indexOf("handleDrag("), providerSrc.indexOf("async handleDrop("));
  assert.ok(dragBlock.includes("groupName: it.groupName"), dragBlock);
  assert.ok(dragBlock.includes("confSymbol: it.confSymbol"), dragBlock);
  assert.ok(!dragBlock.includes("name:"), "payload 不得带名称");
  assert.ok(!dragBlock.includes("id:"), "payload 不得带 id");
  const moved: any[] = [];
  provider.onBatchReorderCallback = (items) => { moved.push(...items); };
  const drop = (value: unknown) => provider.handleDrop(group as any, {
    get: () => ({ value, asString: async () => JSON.stringify(value) }),
  } as any, {} as any);
  await drop([{ groupName: "A股", confSymbol: "sz000001" }]);
  assert.strictEqual(moved.length, 0, "不存在于目标分组的伪造标的必须拒绝");
  await drop([{ groupName: "__proto__", confSymbol: "sh600519" }]);
  assert.strictEqual(moved.length, 0, "危险分组名必须拒绝");
  await drop([{ groupName: "A股", confSymbol: "sh600519" }]);
  assert.strictEqual(moved.length, 1, "合法拖拽必须放行");
});

void test("fix-ui P2/P3 - 状态栏初始脱敏不暴露插件名，hide 后闪光不重现", async () => {
  const maskedBar = new StatusBar({ maskMode: true, colorNeutral: false });
  assert.ok(!String((maskedBar as any).barItem.text).includes("MarketLens"));
  maskedBar.dispose();
  const bar = new StatusBar({ maskMode: false, colorNeutral: false });
  bar.setQuotes([item]);
  bar.flashAlert("预警闪光", 20);
  bar.hide();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual((bar as any).flashAlertTimer, undefined, "hide 必须取消闪光定时器");
  assert.strictEqual((bar as any).barHidden, true);
  bar.dispose();
});
