import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 2026-12-30 回归：行情中心恢复线上版取数，但保留涨跌停池参数修复。
// 线上版 ut 写错导致涨停/跌停必然显示 --，跌停池缺 sort 时名单为空。
void test("涨跌停池使用实测有效 ut 与 sort 参数", () => {
  const src = readFileSync(new URL("../src/services/panoramaService.ts", import.meta.url), "utf8");
  assert.ok(src.includes("getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989"));
  assert.ok(src.includes("getTopicDTPool?ut=7eea3edcaed734bea9cbfc24409ed989"));
  assert.ok(src.includes("sort=fbt:asc"));
  assert.ok(src.includes("sort=fund:asc"));
  assert.ok(!src.includes("7eea3ed0793160c760e83a0c0914a873"));
});
