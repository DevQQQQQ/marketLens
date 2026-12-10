// test/usSession.test.ts
// 美股时段标注回归闸门。
// 重点覆盖「夜盘归属次日交易日」这一条：竞品 watch-stock v2.7.0 的 getUsSession
// 在周五 21:00–23:59 误报 overnight，与其自身「周五 20:00 收市」的注释矛盾，
// 并连带让报价解析取到扩展时段价而非常规收盘价。本文件把该场景钉成不可回退的断言。
import assert from "node:assert";
import test from "node:test";

import { getUSSession, getUSSessionLabel, isUSMarketOpen } from "../src/utils/marketHours.ts";

// 2026-12 处于冬令时（EST，UTC-5）；2026-07 处于夏令时（EDT，UTC-4）。

void test("美股时段 - 交易日各时段边界左闭右开", () => {
  // 2026-12-07 为周一，交易日
  assert.strictEqual(getUSSession(new Date("2026-12-07T13:00:00Z")), "premarket", "08:00 ET 应为盘前");
  assert.strictEqual(getUSSession(new Date("2026-12-07T14:30:00Z")), "regular", "09:30 ET 应进入盘中（左闭）");
  assert.strictEqual(getUSSession(new Date("2026-12-07T15:00:00Z")), "regular", "10:00 ET 应为盘中");
  assert.strictEqual(getUSSession(new Date("2026-12-07T21:00:00Z")), "afterhours", "16:00 ET 应进入盘后（左闭）");
  assert.strictEqual(getUSSession(new Date("2026-12-07T22:00:00Z")), "afterhours", "17:00 ET 应为盘后");
  assert.strictEqual(getUSSession(new Date("2026-12-07T08:59:00Z")), "overnight", "03:59 ET 仍属夜盘");
  assert.strictEqual(getUSSession(new Date("2026-12-07T09:00:00Z")), "premarket", "04:00 ET 应进入盘前（左闭）");
});

void test("美股时段 - 20:00–21:00 维护窗口恒为休市", () => {
  assert.strictEqual(getUSSession(new Date("2026-12-08T01:00:00Z")), "closed", "20:00 ET 进入维护窗口");
  assert.strictEqual(getUSSession(new Date("2026-12-08T01:30:00Z")), "closed", "20:30 ET 仍为维护窗口");
  assert.strictEqual(getUSSession(new Date("2026-12-08T01:59:00Z")), "closed", "20:59 ET 仍为维护窗口");
});

void test("美股时段 - 夜盘归属次日交易日：周五 20:00 之后必须休市（竞品缺陷回归点）", () => {
  // 2026-12-11 为周五，次日是周六
  assert.strictEqual(
    getUSSession(new Date("2026-12-11T21:00:00Z")),
    "afterhours",
    "周五 16:00 ET 进入盘后"
  );
  assert.strictEqual(
    getUSSession(new Date("2026-12-12T01:00:00Z")),
    "closed",
    "周五 20:00 ET 进入维护窗口"
  );
  assert.strictEqual(
    getUSSession(new Date("2026-12-12T02:00:00Z")),
    "closed",
    "周五 21:00 ET 次日为周六，必须休市，不得误报夜盘"
  );
  assert.strictEqual(
    getUSSession(new Date("2026-12-12T04:00:00Z")),
    "closed",
    "周五 23:00 ET 次日为周六，必须休市"
  );
});

void test("美股时段 - 周末与周日夜盘归属", () => {
  // 周六全天休市
  assert.strictEqual(getUSSession(new Date("2026-12-12T07:00:00Z")), "closed", "周六 02:00 ET 应休市");
  assert.strictEqual(getUSSession(new Date("2026-12-12T15:00:00Z")), "closed", "周六 10:00 ET 应休市");
  // 周日 00:00–04:00 归属周日当天（非交易日）
  assert.strictEqual(getUSSession(new Date("2026-12-13T07:00:00Z")), "closed", "周日 02:00 ET 应休市");
  // 周日 21:00 起通向周一
  assert.strictEqual(getUSSession(new Date("2026-12-14T02:00:00Z")), "overnight", "周日 21:00 ET 通向周一，应为夜盘");
  assert.strictEqual(getUSSession(new Date("2026-12-14T03:00:00Z")), "overnight", "周日 22:00 ET 应为夜盘");
  // 周一 00:00–04:00 归属周一当天
  assert.strictEqual(getUSSession(new Date("2026-12-14T07:00:00Z")), "overnight", "周一 02:00 ET 应为夜盘");
});

void test("美股时段 - 法定节假日全天休市，且通向节假日的夜盘同样休市", () => {
  // 2026-12-25 圣诞节（周五），在 US_HOLIDAYS 中
  assert.strictEqual(getUSSession(new Date("2026-12-25T15:00:00Z")), "closed", "圣诞节 10:00 ET 应休市");
  assert.strictEqual(getUSSession(new Date("2026-12-25T07:00:00Z")), "closed", "圣诞节 02:00 ET 应休市");
  assert.strictEqual(getUSSession(new Date("2026-12-26T02:00:00Z")), "closed", "圣诞夜 21:00 ET 通向节假日，应休市");
});

void test("美股时段 - 半日市 13:00 提前收盘", () => {
  // 2026-12-24 平安夜在 US_HALF_DAYS 中
  assert.strictEqual(getUSSession(new Date("2026-12-24T17:00:00Z")), "regular", "半日市 12:00 ET 应为盘中");
  assert.strictEqual(getUSSession(new Date("2026-12-24T18:00:00Z")), "afterhours", "半日市 13:00 ET 应进入盘后");
  assert.strictEqual(getUSSession(new Date("2026-12-24T19:00:00Z")), "afterhours", "半日市 14:00 ET 应为盘后");
});

void test("美股时段 - 夏令时与冬令时切换日归属正确", () => {
  // 2026-03-08 为夏令时起始周日（EDT，UTC-4），21:00 ET 通向周一
  assert.strictEqual(getUSSession(new Date("2026-03-09T01:00:00Z")), "overnight", "夏令时起始日 21:00 ET 应为夜盘");
  // 2026-11-01 为冬令时起始周日（EST，UTC-5），21:00 ET 通向周一
  assert.strictEqual(getUSSession(new Date("2026-11-02T02:00:00Z")), "overnight", "冬令时起始日 21:00 ET 应为夜盘");
  // 夏令时普通交易日
  assert.strictEqual(getUSSession(new Date("2026-07-06T14:00:00Z")), "regular", "夏令时 10:00 ET 应为盘中");
  assert.strictEqual(getUSSession(new Date("2026-07-07T02:00:00Z")), "overnight", "夏令时 22:00 ET 应为夜盘");
});

void test("美股时段 - 标签文案与全部时段一一对应", () => {
  assert.strictEqual(getUSSessionLabel("premarket"), "盘前");
  assert.strictEqual(getUSSessionLabel("regular"), "盘中");
  assert.strictEqual(getUSSessionLabel("afterhours"), "盘后");
  assert.strictEqual(getUSSessionLabel("overnight"), "夜盘");
  assert.strictEqual(getUSSessionLabel("closed"), "休市");
});

void test("美股时段 - 新增时段判定不得改变既有轮询窗口 isUSMarketOpen 语义", () => {
  // 轮询窗口是刻意放宽的 09:00–16:30 ET：09:00 ET 虽属盘前，但轮询必须照常进行
  assert.strictEqual(getUSSession(new Date("2026-12-07T14:00:00Z")), "premarket", "09:00 ET 时段为盘前");
  assert.strictEqual(isUSMarketOpen(new Date("2026-12-07T14:00:00Z")), true, "09:00 ET 轮询窗口仍应判定为开市");

  // 16:30 ET 之后轮询窗口已关闭，但时段上仍是盘后
  assert.strictEqual(getUSSession(new Date("2026-12-07T21:30:00Z")), "afterhours", "16:30 ET 时段为盘后");
  assert.strictEqual(isUSMarketOpen(new Date("2026-12-07T21:30:00Z")), true, "16:30 ET 边界仍属轮询窗口");

  assert.strictEqual(isUSMarketOpen(new Date("2026-12-07T21:31:00Z")), false, "16:31 ET 已出轮询窗口");
});
