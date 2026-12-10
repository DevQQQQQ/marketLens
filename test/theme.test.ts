// test/theme.test.ts
// A 股–美股同主题涨跌对照的聚合口径回归闸门。
// 重点覆盖「市值缺失不得用 0 兜底」：把上游未供数伪装成市值为 0，会让该股在加权中
// 凭空获得 0 权重，等于改变了合成结果（AGENTS.md §5.5）。
import assert from "node:assert";
import test from "node:test";

import { THEME_DEFINITIONS, buildThemeRows, fetchThemeComparison } from "../src/services/themeService.ts";
import type { ThemeBoardQuote, ThemeDefinition, ThemeUsQuote } from "../src/services/themeService.ts";
import { setCustomHttpExecutor } from "../src/services/network.ts";

const DEFS: readonly ThemeDefinition[] = [
  { id: "demo", name: "演示主题", aShareBoardCode: "BK0001", usSymbols: ["AAA", "BBB", "CCC"] },
];

function board(change: number): ThemeBoardQuote {
  return { name: "演示板块", change };
}

function us(symbol: string, change: number, marketCap: number): ThemeUsQuote {
  return { symbol, name: symbol, change, marketCap };
}

void test("主题对照 - 美股侧按总市值加权合成", () => {
  const quotes = new Map<string, ThemeUsQuote>([
    ["AAA", us("AAA", 10, 300)],
    ["BBB", us("BBB", -4, 100)],
  ]);
  const rows = buildThemeRows(DEFS, new Map([["BK0001", board(2)]]), quotes);

  // (10*300 + -4*100) / 400 = 6.5
  assert.ok(rows[0]?.us);
  assert.strictEqual(rows[0].us?.change, 6.5, "必须按市值加权，而非简单算术平均");
  assert.strictEqual(rows[0].us?.constituents.length, 2, "未出现在报价表中的 CCC 应被剔除");
  assert.strictEqual(rows[0].spread, 2 - 6.5, "差值 = A 股 − 美股");
});

void test("主题对照 - 市值缺失或非法的成分股必须剔除，不得用 0 兜底", () => {
  const quotes = new Map<string, ThemeUsQuote>([
    ["AAA", us("AAA", 10, 300)],
    ["BBB", us("BBB", -100, 0)],
  ]);
  const rows = buildThemeRows(DEFS, new Map([["BK0001", board(0)]]), quotes);

  // BBB 市值为 0 若被计入，会得到 (10*300 + -100*0)/300 = 10，与剔除后同为 10，
  // 因此这里换一组能区分的数值：BBB 市值非法但涨跌极大，计入与否结果不同。
  assert.strictEqual(rows[0]?.us?.constituents.length, 1, "市值为 0 的成分股必须剔除");
  assert.strictEqual(rows[0]?.us?.change, 10, "仅剩 AAA 时加权结果即 AAA 自身涨跌幅");
});

void test("主题对照 - 市值非法时不得改变合成结果", () => {
  const withInvalid = new Map<string, ThemeUsQuote>([
    ["AAA", us("AAA", 10, 300)],
    ["BBB", us("BBB", -90, Number.NaN)],
  ]);
  const withoutInvalid = new Map<string, ThemeUsQuote>([["AAA", us("AAA", 10, 300)]]);

  const a = buildThemeRows(DEFS, new Map([["BK0001", board(0)]]), withInvalid);
  const b = buildThemeRows(DEFS, new Map([["BK0001", board(0)]]), withoutInvalid);
  assert.strictEqual(a[0]?.us?.change, b[0]?.us?.change, "非法市值不得进入加权分母");
  assert.strictEqual(a[0]?.us?.constituents.length, 1);
});

void test("主题对照 - 成分股全部无效时美股侧置空且不计算差值", () => {
  const rows = buildThemeRows(DEFS, new Map([["BK0001", board(3)]]), new Map());
  assert.strictEqual(rows[0]?.us, undefined, "无有效成分股时美股侧必须为 undefined");
  assert.strictEqual(rows[0]?.spread, undefined, "任一侧缺失时差值必须为 undefined，不得伪造 0");
  assert.strictEqual(rows[0]?.aShare?.change, 3, "A 股侧不受美股缺失影响");
});

void test("主题对照 - A 股板块缺失时同样不计算差值", () => {
  const quotes = new Map<string, ThemeUsQuote>([["AAA", us("AAA", 5, 100)]]);
  const rows = buildThemeRows(DEFS, new Map(), quotes);
  assert.strictEqual(rows[0]?.aShare, undefined);
  assert.strictEqual(rows[0]?.spread, undefined);
  assert.strictEqual(rows[0]?.us?.change, 5);
});

void test("主题对照 - 主题清单完整性", () => {
  assert.strictEqual(THEME_DEFINITIONS.length, 10, "小范围验证版固定 10 个主题");

  const ids = new Set<string>();
  const boardCodes = new Set<string>();
  for (const def of THEME_DEFINITIONS) {
    assert.ok(!ids.has(def.id), `主题 id 重复: ${def.id}`);
    ids.add(def.id);

    assert.match(def.aShareBoardCode, /^BK\d{4}$/, `板块代码格式异常: ${def.aShareBoardCode}`);
    assert.ok(!boardCodes.has(def.aShareBoardCode), `板块代码重复: ${def.aShareBoardCode}`);
    boardCodes.add(def.aShareBoardCode);

    assert.ok(def.usSymbols.length >= 4 && def.usSymbols.length <= 5, `${def.name} 代表股数量应在 4~5 只`);
    assert.strictEqual(new Set(def.usSymbols).size, def.usSymbols.length, `${def.name} 代表股存在重复`);
    for (const symbol of def.usSymbols) {
      assert.match(symbol, /^[A-Z]+$/, `${def.name} 代表股代码格式异常: ${symbol}`);
    }
  }
});

void test("主题对照 - 全部主题在两侧均缺失时每行仍保留主题名", () => {
  const rows = buildThemeRows(THEME_DEFINITIONS, new Map(), new Map());
  assert.strictEqual(rows.length, THEME_DEFINITIONS.length);
  for (const row of rows) {
    assert.ok(row.name.length > 0);
    assert.strictEqual(row.aShare, undefined);
    assert.strictEqual(row.us, undefined);
    assert.strictEqual(row.spread, undefined);
  }
});

void test("主题对照 - fetchThemeComparison 解析两端报文并过滤非正市值成分股", async () => {
  try {
    setCustomHttpExecutor(({ url }) => {
      if (url.includes("push2.eastmoney.com")) {
        return {
          status: 200,
          statusText: "OK",
          headers: {},
          data: {
            data: {
              diff: [
                { f12: THEME_DEFINITIONS[0]!.aShareBoardCode, f14: "AI算力", f3: 3.25 },
              ],
            },
          },
        };
      }
      if (url.includes("qt.gtimg.cn")) {
        const line1 = `v_s_usNVDA="200~NVIDIA~NVDA.OQ~120.0~4.0~4.0~100~100~30000~";`;
        const line2 = `v_s_usAMD="200~AMD~AMD.OQ~150.0~-2.0~-2.0~100~100~0~";`;
        const buf = Buffer.from(`${line1}${line2}`, "ascii");
        return {
          status: 200,
          statusText: "OK",
          headers: {},
          data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const data = await fetchThemeComparison({
      aShare: { mode: "direct" },
      usStock: { mode: "direct" },
    });
    assert.strictEqual(data.rows.length, THEME_DEFINITIONS.length);
    const first = data.rows[0]!;
    assert.strictEqual(first.aShare?.change, 3.25);
    assert.strictEqual(first.us?.constituents.length, 1, "市值为 0 的 AMD 不得进入有效成分股");
    assert.strictEqual(first.us?.constituents[0]?.symbol, "NVDA");
    assert.strictEqual(first.us?.change, 4.0);
    assert.strictEqual(first.spread, 3.25 - 4.0);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});
