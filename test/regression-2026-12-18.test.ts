// test/regression-2026-12-18.test.ts
// 2026-12-18 全面复测轮修复（体检报告 M-1/M-2/M-3、L-9）的回归用例。
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { validateAlertThresholdInput } from "../src/watchlistOps.ts";
import { clampNumeric } from "../src/utils/config.ts";
import { InvalidSymbolCache } from "../src/utils/invalidSymbolCache.ts";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

void test("M-1 回归 - 老板键树打码与设置面板关闭必须先于 await closeSidebar（源码契约）", () => {
  const src = read("../src/commands/index.ts");
  const start = src.indexOf("marketlens.toggleBossKey");
  assert.ok(start >= 0, "必须存在 toggleBossKey 命令注册");
  const block = src.slice(start, start + 2500);
  const maskIdx = block.indexOf("setBossKey(true)");
  const closeIdx = block.indexOf("workbench.action.closeSidebar");
  assert.ok(maskIdx >= 0 && closeIdx >= 0, "打码与 closeSidebar 调用必须都在命令体内");
  assert.ok(
    maskIdx < closeIdx,
    "树打码（同步脱敏）必须排在 await closeSidebar 之前，消除真实数据暴露的时序窗口"
  );
});

void test("M-2 回归 - 预警阈值校验必须拒绝 Infinity/1e999 等非有限数", () => {
  assert.ok(validateAlertThresholdInput("1e999"), "1e999 解析为 Infinity，必须拒绝");
  assert.ok(validateAlertThresholdInput("Infinity"), "Infinity 字面量必须拒绝");
  assert.ok(validateAlertThresholdInput("-Infinity"), "负 Infinity 必须拒绝");
  assert.ok(validateAlertThresholdInput("NaN"), "NaN 必须拒绝");
  assert.ok(validateAlertThresholdInput("0"), "0 必须拒绝（需大于 0）");
  assert.ok(validateAlertThresholdInput("-5"), "负数必须拒绝");
  assert.strictEqual(validateAlertThresholdInput("5"), null, "常规正数必须通过");
  assert.strictEqual(validateAlertThresholdInput("0.5"), null, "小数正数必须通过");
});

void test("M-3 回归 - invalidSymbolCache 抑制日志不得含明文标的（行为断言）", () => {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const cache = new InvalidSymbolCache({ serviceTag: "[TestSup]" });
    cache.markInvalid("BTCUSDT");
    cache.markInvalid("0x1234567890abcdef1234567890abcdef12345678");
  } finally {
    console.log = orig;
  }
  const joined = lines.join("\n");
  assert.ok(joined.includes("[TestSup]"), "抑制日志应当产生");
  assert.ok(!joined.includes("BTCUSDT"), "日志不得含短代码明文");
  assert.ok(!joined.includes("0x1234"), "日志不得含合约地址明文片段");
  assert.ok(joined.includes("#"), "日志应使用 describeForLog 的不可逆 #xxxxxx 标签");
});

void test("L-9 回归 - clampNumeric 非有限数回落默认值，合法值四舍五入并夹取区间", () => {
  assert.strictEqual(clampNumeric("abc", 1000, 300000, 5000), 5000, "字符串必须回落默认值");
  assert.strictEqual(clampNumeric(Infinity, 1000, 300000, 5000), 5000, "Infinity 必须回落默认值");
  assert.strictEqual(clampNumeric(NaN, 0, 1440, 15), 15, "NaN 必须回落默认值");
  assert.strictEqual(clampNumeric(undefined, 1, 65535, 10808), 10808, "undefined 必须回落默认值");
  assert.strictEqual(clampNumeric(999999, 1000, 300000, 5000), 300000, "越上界必须夹取");
  assert.strictEqual(clampNumeric(1, 1000, 300000, 5000), 1000, "越下界必须夹取");
  assert.strictEqual(clampNumeric(0, 0, 1440, 15), 0, "合法 0（关闭冷却）必须保留");
  assert.strictEqual(clampNumeric(2.6, 0, 1440, 15), 3, "小数必须四舍五入");
});
