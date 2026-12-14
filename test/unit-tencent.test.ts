// test/unit-tencent.test.ts
// 腾讯行情通道（A股/港股/美股）报文解析、深度量价指标、短报文越界守卫与新浪备用源 Failover 契约测试。
import assert from "node:assert";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AShareService } from "../src/services/aShareService.ts";
import { HKStockService } from "../src/services/hkStockService.ts";
import { USStockService } from "../src/services/usStockService.ts";
import { MIN_TENCENT_FIELDS, parseOptionalFloat } from "../src/services/tencentBaseService.ts";
import { normalizeSymbolKey } from "../src/utils/symbolIdentity.ts";
import { setCustomHttpExecutor } from "../src/services/network.ts";
import type { MarketItem } from "../src/types/index.ts";
import { StockItem } from "../src/ui/watchlistProvider.ts";

void test("Tencent行情解析 - A股/港股/美股 Golden Sample 契约测试与三角数学自洽自愈", () => {
  // ── 1. A 股 Golden Sample 契约解析测试 ──────────────────────────────
  const aService = new AShareService();
  // 模拟标准 50 字段腾讯 A 股报文（以茅台为例）
  const aShareRaw =
    'v_sh600519="1~贵州茅台~600519~1800.00~1780.00~1790.00~25000~13000~12000~1799.00~10~1798.00~20~1797.00~30~1796.00~40~1795.00~50~1801.00~15~1802.00~25~1803.00~35~1804.00~45~1805.00~55~15:00:00/1800.00/25000/S/45000000/1234|~20260915150000~20.00~1.12~1815.00~1785.00~1800.00/25000/45000000~25000~45000~0.85~32.50~~1815.00~1785.00~1.69~22610.00~22610.00~11.50~1958.00~1602.00~0.55";';
  const aItems = aService.parseResponse(aShareRaw);
  assert.strictEqual(aItems.length, 1);
  const a0 = aItems[0];
  assert.strictEqual(a0.id, "sh600519");
  assert.strictEqual(a0.name, "贵州茅台");
  assert.strictEqual(a0.symbol, "600519");
  assert.strictEqual(a0.type, "A_SHARE");
  assert.strictEqual(a0.price, 1800.00);
  assert.strictEqual(a0.prevClose, 1780.00);
  assert.strictEqual(a0.open, 1790.00);
  assert.strictEqual(a0.high, 1815.00);
  assert.strictEqual(a0.low, 1785.00);
  assert.strictEqual(a0.change, 20.00);
  assert.strictEqual(a0.changePercent, 1.12);
  assert.strictEqual(a0.volume, 2500000); // 25000 手 × 100
  assert.strictEqual(a0.turnover, 450000000); // 45000 万元 × 10000
  assert.strictEqual(a0.currency, "CNY");
  // 深度量价指标断言
  assert.strictEqual(a0.turnoverRate, 0.85);
  assert.strictEqual(a0.peTtm, 32.50);
  assert.strictEqual(a0.amplitude, 1.69);
  assert.strictEqual(a0.circulationMarketValue, 2261000000000);
  assert.strictEqual(a0.totalMarketValue, 2261000000000);
  assert.strictEqual(a0.pb, 11.50);
  assert.strictEqual(a0.limitUp, 1958.00);
  assert.strictEqual(a0.limitDown, 1602.00);
  assert.strictEqual(a0.volumeRatio, 0.55);
  assert.strictEqual(a0.avgPrice, undefined);

  // 模拟含均价及大盘指数 edge case（涨跌停为 -1，PB 为 0.00，均价正常）
  const indexRaw =
    'v_sh000001="1~上证指数~000001~3836.53~3830.45~3839.25~12326636~0~0~0.00~0~0.00~0~0.00~0~0.00~0~0.00~0~0.00~0~0.00~0~0.00~0~0.00~0~0.00~0~~20260930093018~6.08~0.16~3839.97~3836.48~3836.53/12326636/17742917639~12326636~1774292~0.02~16.75~~3839.97~3836.48~0.09~601531.73~682529.57~0.00~-1~-1~6.54~0~3837.41";';
  const indexItems = aService.parseResponse(indexRaw);
  assert.strictEqual(indexItems.length, 1);
  const idx0 = indexItems[0];
  assert.strictEqual(idx0.symbol, "000001");
  assert.strictEqual(idx0.type, "A_SHARE");
  assert.strictEqual(idx0.turnoverRate, 0.02);
  assert.strictEqual(idx0.peTtm, 16.75);
  assert.strictEqual(idx0.amplitude, 0.09);
  assert.strictEqual(idx0.circulationMarketValue, 601531.73 * 1e8);
  assert.strictEqual(idx0.totalMarketValue, 682529.57 * 1e8);
  // 指数的 -1 与 0.00 必须被过滤为 undefined，均价 3837.41 正常解析
  assert.strictEqual(idx0.pb, undefined);
  assert.strictEqual(idx0.limitUp, undefined);
  assert.strictEqual(idx0.limitDown, undefined);
  assert.strictEqual(idx0.volumeRatio, 6.54);
  assert.strictEqual(idx0.avgPrice, 3837.41);

  // 模拟 A 股字段位移（F.CHANGE_AMT 变为 99999.00 离奇错值），验证三角数学自愈机制
  const aShareShifted =
    'v_sh600519="1~贵州茅台~600519~1800.00~1780.00~1790.00~25000~13000~12000~1799.00~10~1798.00~20~1797.00~30~1796.00~40~1795.00~50~1801.00~15~1802.00~25~1803.00~35~1804.00~45~1805.00~55~15:00:00/1800.00/25000/S/45000000/1234|~20260915150000~99999.00~888.88~1815.00~1785.00~1800.00/25000/45000000~25000~45000~0.85~32.50~~1815.00~1785.00~1.69~22610.00~22610.00~11.50~1958.00~1602.00~0.55";';
  const aHealedItems = aService.parseResponse(aShareShifted);
  assert.strictEqual(aHealedItems.length, 1);
  // 必须自愈为正确的 1800 - 1780 = 20.00 与 1.12%
  assert.strictEqual(aHealedItems[0].change, 20.00);
  assert.strictEqual(aHealedItems[0].changePercent, 1.12);

  // ── 2. 港股 Golden Sample 契约解析测试 ──────────────────────────────
  const hkService = new HKStockService();
  const hkF = new Array(50).fill("0");
  hkF[0] = "100";
  hkF[1] = "腾讯控股";
  hkF[2] = "00700";
  hkF[3] = "380.20";
  hkF[4] = "375.00";
  hkF[5] = "376.00";
  hkF[6] = "15200000";
  hkF[30] = "2026/09/15 16:08:24";
  hkF[31] = "5.20";
  hkF[32] = "1.39";
  hkF[33] = "382.00";
  hkF[34] = "375.20";
  hkF[37] = "5779040000";
  const hkRaw = `v_hk00700="${hkF.join("~")}";`;
  const hkItems = hkService.parseResponse(hkRaw);
  assert.strictEqual(hkItems.length, 1);
  const hk0 = hkItems[0];
  assert.strictEqual(hk0.id, "hk00700");
  assert.strictEqual(hk0.name, "腾讯控股");
  assert.strictEqual(hk0.symbol, "00700");
  assert.strictEqual(hk0.type, "HK_STOCK");
  assert.strictEqual(hk0.price, 380.20);
  assert.strictEqual(hk0.prevClose, 375.00);
  assert.strictEqual(hk0.change, 5.20);
  assert.strictEqual(hk0.changePercent, 1.39);
  assert.strictEqual(hk0.high, 382.00);
  assert.strictEqual(hk0.low, 375.20);
  assert.strictEqual(hk0.turnover, 5779040000);
  assert.strictEqual(hk0.currency, "HKD");

  // 港股字段缺失空值容错
  hkF[31] = "";
  hkF[32] = "0";
  const hkEmptyChange = `v_hk00700="${hkF.join("~")}";`;
  const hkHealed = hkService.parseResponse(hkEmptyChange);
  assert.strictEqual(hkHealed[0].change, 5.20);
  assert.strictEqual(hkHealed[0].changePercent, 1.39);

  // 港股恒生指数规范化与解析契约测试
  assert.strictEqual(hkService.normalizeCode("hkHSI"), "hkHSI");
  assert.strictEqual(hkService.normalizeCode("hsi"), "hkHSI");
  assert.strictEqual(hkService.normalizeCode("hkhsi"), "hkHSI");
  assert.strictEqual(hkService.normalizeCode("hkHSTECH"), "hkHSTECH");
  assert.strictEqual(normalizeSymbolKey("hkHSI"), "hkhsi");
  assert.strictEqual(normalizeSymbolKey("HSI"), "hkhsi");

  const hsiRaw = 'v_hkHSI="100~恒生指数~HSI~24345.22~24271.20~24172.09~18756593~0~0~24345.22~0~0~0~0~0~0~0~0~0~24345.22~0~0~0~0~0~0~0~0~0~0.0~2026/10/13 18:31:26~74.02~0.30~24345.22~23987.77~24345.22~18756593~18756593~0~0~~0~0~1.47~0~0~Hang Seng Index~0~28056.10~22518.00~1.22~-36.45~0~0~0~0~0~0.00~0.00~0.00~0~-5.01~0.27~ZS~~~-1.21~-2.30~-3.17~0.00~0.00~0.00~0.000~~-8.35~HKD~1~";';
  const hsiItems = hkService.parseResponse(hsiRaw);
  assert.strictEqual(hsiItems.length, 1);
  assert.strictEqual(hsiItems[0].name, "恒生指数");
  assert.strictEqual(hsiItems[0].price, 24345.22);
  assert.strictEqual(hsiItems[0].change, 74.02);
  assert.strictEqual(hsiItems[0].changePercent, 0.30);

  // ── 3. 美股 Golden Sample 契约解析测试 ──────────────────────────────
  const usService = new USStockService();
  const usF = new Array(50).fill("0");
  usF[0] = "200";
  usF[1] = "Apple Inc";
  usF[2] = "AAPL.OQ";
  usF[3] = "230.50";
  usF[4] = "225.00";
  usF[5] = "226.00";
  usF[6] = "45000000";
  usF[30] = "2026-09-15 16:00:01";
  usF[31] = "5.50";
  usF[32] = "2.44";
  usF[33] = "232.00";
  usF[34] = "225.50";
  usF[37] = "10372500000";
  const usRaw = `v_usAAPL="${usF.join("~")}";`;
  const usItems = usService.parseResponse(usRaw);
  assert.strictEqual(usItems.length, 1);
  const us0 = usItems[0];
  assert.strictEqual(us0.id, "usAAPL");
  assert.strictEqual(us0.name, "Apple Inc");
  assert.strictEqual(us0.symbol, "AAPL"); // 必须成功剥离后缀 .OQ
  assert.strictEqual(us0.type, "US_STOCK");
  assert.strictEqual(us0.price, 230.50);
  assert.strictEqual(us0.prevClose, 225.00);
  assert.strictEqual(us0.change, 5.50);
  assert.strictEqual(us0.changePercent, 2.44);
  assert.strictEqual(us0.high, 232.00);
  assert.strictEqual(us0.low, 225.50);
  assert.strictEqual(us0.turnover, 10372500000);
  assert.strictEqual(us0.currency, "USD");

  // 美股字段错位自愈测试
  usF[31] = "-999.00";
  usF[32] = "-50.00";
  const usShifted = `v_usAAPL="${usF.join("~")}";`;
  const usHealed = usService.parseResponse(usShifted);
  assert.strictEqual(usHealed[0].change, 5.50);
  assert.strictEqual(usHealed[0].changePercent, 2.44);
});

void test("R2026-12-P2-9 回归 - 腾讯短报文（35~37 字段）成交额保持 undefined，禁止被 || 0 伪装成 0", () => {
  // 三个腾讯服务的字段不足守卫都是 `if (f.length < 35)`，而 `F.TURNOVER` 是**下标 37**，
  // 落在守卫覆盖范围之外：报文长度 35~37 时 `f[37]` 取到的是 `undefined`。
  // §5.5 口径要求「上游未供数」如实保持 `undefined`（卡片渲染为 `--`），
  // 不得用 `parseFloat(...) || 0` 把它伪装成「成交额为 0」——不抛错、不告警，是最难发现的一类静默失真。
  // `noUncheckedIndexedAccess` 未开启（AGENTS.md §4），typecheck 不会提醒这类越界，故由本用例守住。
  const build = (code: string, overrides: Record<number, string>, length: number): string => {
    const fields = new Array<string>(length).fill("0");
    for (const [index, value] of Object.entries(overrides)) fields[Number(index)] = value;
    return `v_${code}="${fields.join("~")}";`;
  };

  const aShareBase: Record<number, string> = {
    0: "1", 1: "贵州茅台", 2: "600519", 3: "1800.00", 4: "1780.00", 5: "1790.00", 6: "25000",
    31: "20.00", 32: "1.12", 33: "1815.00", 34: "1785.00",
  };
  const hkBase: Record<number, string> = {
    0: "100", 1: "腾讯控股", 2: "00700", 3: "378.20", 4: "376.00", 5: "377.00", 6: "12000000",
    31: "2.20", 32: "0.58", 33: "380.00", 34: "375.00",
  };
  const usBase: Record<number, string> = {
    0: "200", 1: "苹果", 2: "AAPL.OQ", 3: "185.92", 4: "185.00", 5: "186.00", 6: "52000000",
    31: "0.92", 32: "0.50", 33: "187.00", 34: "184.50",
  };

  const cases = [
    // A 股成交额单位为「万元」，解析层要 ×10000 归一到「元」；港美股已是元/美元，直通
    { label: "A股", service: new AShareService(), code: "sh600519", base: aShareBase, raw: "45000", expect: 450000000, expectPrice: 1800, expectVolume: 2500000 },
    { label: "港股", service: new HKStockService(), code: "hk00700", base: hkBase, raw: "5779040000", expect: 5779040000, expectPrice: 378.2, expectVolume: 12000000 },
    { label: "美股", service: new USStockService(), code: "usAAPL", base: usBase, raw: "10372500000", expect: 10372500000, expectPrice: 185.92, expectVolume: 52000000 },
  ];

  for (const c of cases) {
    // ① 短报文（恰好通过 `length < 35` 守卫、但读不到下标 37）→ 必须 undefined，不是 0
    const shortItems = c.service.parseResponse(build(c.code, c.base, 35));
    assert.strictEqual(shortItems.length, 1, `${c.label} 35 字段报文应通过守卫并产出 1 条`);
    assert.strictEqual(shortItems[0].turnover, undefined, `${c.label} 守卫外下标越界时成交额必须保持 undefined`);
    // 越界只允许影响「守卫外的位」，守卫内的价格与成交量不得被波及
    assert.strictEqual(shortItems[0].price, c.expectPrice, `${c.label} 短报文价格仍应正常解析`);
    assert.strictEqual(shortItems[0].volume, c.expectVolume, `${c.label} 短报文成交量仍应正常解析`);

    // ② 报文补齐下标 37 → 正常按单位换算出数值
    const fullItems = c.service.parseResponse(build(c.code, { ...c.base, 37: c.raw }, 38));
    assert.strictEqual(fullItems[0].turnover, c.expect, `${c.label} 有供数时成交额应按单位换算解析`);

    // ③ "-1" 是腾讯的「无数据」占位，同样必须落 undefined，而不是 -1 或 0
    const dashItems = c.service.parseResponse(build(c.code, { ...c.base, 37: "-1" }, 38));
    assert.strictEqual(dashItems[0].turnover, undefined, `${c.label} "-1" 占位不得当成数值输出`);
  }
});

void test("港股服务 (HKStockService) 深度量价与估值指标解析（PE/PB/市值/换手/振幅/均价）", () => {
  const service = new HKStockService();

  // 1. 实测腾讯黄金样本：腾讯控股 00700
  const sampleTencent =
    'v_r_hk00700="100~腾讯控股~00700~354.000~372.800~361.800~18406891.0~0~0~354.000~0~0~0~0~0~0~0~0~0~354.000~0~0~0~0~0~0~0~0~0~18406891.0~2026/11/19 09:58:56~-18.800~-5.04~365.000~351.800~354.000~18406891.0~6587445573.800~0~12.93~~0~0~3.54~32187.9627~32187.9627~TENCENT~1.50~633.700~351.800~8.39~52.77~0~0~0~0~0~11.71~2.28~0.20~100~-40.37~-11.23~GP~19.38~10.24~-17.75~-7.43~-19.91~9092644829.00~9092644829.00~11.66~5.315~357.879~-30.95~HKD~1~30";';

  const items = service.parseResponse(sampleTencent);
  assert.strictEqual(items.length, 1);
  const q = items[0]!;
  assert.strictEqual(q.type, "HK_STOCK");

  assert.strictEqual(q.name, "腾讯控股");
  assert.strictEqual(q.symbol, "00700");
  assert.strictEqual(q.price, 354);
  assert.strictEqual(q.turnover, 6587445573.8);
  assert.strictEqual(q.peTtm, 12.93);
  assert.strictEqual(q.pb, 2.28);
  assert.strictEqual(q.amplitude, 3.54);
  assert.strictEqual(q.totalMarketValue, 32187.9627 * 1e8);
  assert.strictEqual(q.circulationMarketValue, 32187.9627 * 1e8);
  assert.strictEqual(q.turnoverRate, 0.2);
  assert.strictEqual(q.avgPrice, 357.879);
  assert.strictEqual(q.currency, "HKD");

  // 2. 字段不足守卫与缺失字段防伪装为 0
  const sampleShort = 'v_r_hk00700="100~腾讯控股~00700~354.000~372.800~361.800~18406891.0~0~0~354.000~0~0~0~0~0~0~0~0~0~354.000~0~0~0~0~0~0~0~0~0~18406891.0~2026/11/19 09:58:56~-18.800~-5.04~365.000~351.800";';
  const shortItems = service.parseResponse(sampleShort);
  assert.strictEqual(shortItems.length, 1);
  const shortQ = shortItems[0]!;
  assert.strictEqual(shortQ.type, "HK_STOCK");
  assert.strictEqual(shortQ.peTtm, undefined, "守卫外缺失字段必须为 undefined，禁止伪装为 0");
  assert.strictEqual(shortQ.pb, undefined);
  assert.strictEqual(shortQ.totalMarketValue, undefined);
  assert.strictEqual(shortQ.circulationMarketValue, undefined);
  assert.strictEqual(shortQ.turnoverRate, undefined);
});

void test("美股服务 (USStockService) 深度量价与估值指标解析（PE/PB/市值/换手/振幅/均价）", () => {
  const service = new USStockService();

  // 1. 实测腾讯黄金样本：苹果 AAPL
  const sampleAAPL =
    'v_usAAPL="200~苹果~AAPL.OQ~352.45~351.91~351.94~34209928~0~0~354.64~80~0~0~0~0~0~0~0~0~355.00~5640~0~0~0~0~0~0~0~0~~2026-11-18 16:00:01~0.54~0.15~356.42~351.47~USD~34209928~12083450236~0.24~39.25~~39.25~~1.41~51186.70429~51218.67546~Apple Inc.~8.98~360.83~242.57~-5560~45.69~0.30~51218.67546~30.10~-0.81~GP~142.26~34.61~0.92~2.54~13.82~14532182000~14523110878~0.88~39.25~1.07~353.21~~~~~";';

  const items = service.parseResponse(sampleAAPL);
  assert.strictEqual(items.length, 1);
  const q = items[0]!;
  assert.strictEqual(q.type, "US_STOCK");

  assert.strictEqual(q.name, "苹果");
  assert.strictEqual(q.symbol, "AAPL");
  assert.strictEqual(q.price, 352.45);
  assert.strictEqual(q.turnover, 12083450236);
  assert.strictEqual(q.peTtm, 39.25);
  assert.strictEqual(q.pb, 34.61);
  assert.strictEqual(q.amplitude, 1.41);
  assert.strictEqual(q.totalMarketValue, 51218.67546 * 1e8);
  assert.strictEqual(q.circulationMarketValue, 51186.70429 * 1e8);
  assert.strictEqual(q.turnoverRate, 0.24);
  assert.strictEqual(q.avgPrice, 353.21);
  assert.strictEqual(q.currency, "USD");

  // 2. 字段不足守卫
  const sampleShort = 'v_usAAPL="200~苹果~AAPL.OQ~352.45~351.91~351.94~34209928~0~0~354.64~80~0~0~0~0~0~0~0~0~355.00~5640~0~0~0~0~0~0~0~0~~2026-11-18 16:00:01~0.54~0.15~356.42~351.47";';
  const shortItems = service.parseResponse(sampleShort);
  assert.strictEqual(shortItems.length, 1);
  const shortQ = shortItems[0]!;
  assert.strictEqual(shortQ.type, "US_STOCK");
  assert.strictEqual(shortQ.peTtm, undefined);
  assert.strictEqual(shortQ.pb, undefined);
  assert.strictEqual(shortQ.totalMarketValue, undefined);
});

void test("Alpha 链上多周期涨跌幅 (DexScreener) 解析与 Tooltip 呈现契约", () => {
  const itemAlpha: MarketItem = {
    id: "0x73b84f7e3901f39fc29f3704a03126d317ab4444",
    name: "DONKEY",
    symbol: "DONKEY",
    type: "ALPHA_TOKEN",
    price: 0.00009045,
    changePercent: -13.44,
    chain: "BSC",
    dex: "PancakeSwap",
    liquidity: 500000,
    turnover: 1200000,
    currency: "USDT",
    priceChangeMulti: {
      m5: 0.85,
      h1: -2.34,
      h6: 5.67,
      h24: -13.44,
    },
  };

  // Alpha 专属节点测试
  const node = new StockItem(
    itemAlpha,
    "Alpha",
    itemAlpha.id,
    false,
    false,
    undefined,
    undefined,
    "greenUpRedDown"
  );

  const tooltip = (node.tooltip as any)?.value || String(node.tooltip || "");
  assert.ok(tooltip.includes("多周期涨跌"), "Alpha 卡片必须包含多周期涨跌行");
  assert.ok(tooltip.includes("5m: **+0.85%**"), "必须展示 5m 涨跌幅");
  assert.ok(tooltip.includes("1h: **-2.34%**"), "必须展示 1h 涨跌幅");
  assert.ok(tooltip.includes("6h: **+5.67%**"), "必须展示 6h 涨跌幅");
  assert.ok(tooltip.includes("$0.00009045"), "必须展示方案 A 展开格式价格");
});

void test("港股与美股卡片 Tooltip 深度指标（PE/PB/市值/换手率）渲染验证", () => {
  // 1. 港股腾讯卡片
  const itemHK: MarketItem = {
    id: "hk00700",
    name: "腾讯控股",
    symbol: "00700",
    type: "HK_STOCK",
    price: 354,
    changePercent: -5.04,
    currency: "HKD",
    peTtm: 12.93,
    pb: 2.28,
    amplitude: 3.54,
    totalMarketValue: 32187.9627 * 1e8,
    circulationMarketValue: 32187.9627 * 1e8,
    turnoverRate: 0.20,
    avgPrice: 357.879,
  };
  const nodeHK = new StockItem(itemHK, "港股", itemHK.id, false, false, undefined, undefined, "greenUpRedDown");
  const tooltipHK = (nodeHK.tooltip as any)?.value || String(nodeHK.tooltip || "");
  assert.ok(tooltipHK.includes("市盈 / 市净"), "港股卡片必须包含市盈/市净指标");
  assert.ok(tooltipHK.includes("12.93 / 2.28"), "必须展示正确的 PE 与 PB");
  assert.ok(tooltipHK.includes("流通 / 总市值"), "港股卡片必须包含流通与总市值");
  assert.ok(tooltipHK.includes("换手 / 量比"), "港股卡片必须包含换手率指标");
  assert.ok(tooltipHK.includes("0.20%"), "必须展示正确的换手率");

  // 2. 美股苹果卡片
  const itemUS: MarketItem = {
    id: "usAAPL",
    name: "苹果",
    symbol: "AAPL",
    type: "US_STOCK",
    price: 352.45,
    changePercent: 0.15,
    currency: "USD",
    peTtm: 39.25,
    pb: 34.61,
    amplitude: 1.41,
    totalMarketValue: 51218.67546 * 1e8,
    circulationMarketValue: 51186.70429 * 1e8,
    turnoverRate: 0.24,
    avgPrice: 353.21,
  };
  const nodeUS = new StockItem(itemUS, "美股", itemUS.id, false, false, undefined, undefined, "greenUpRedDown");
  const tooltipUS = (nodeUS.tooltip as any)?.value || String(nodeUS.tooltip || "");
  assert.ok(tooltipUS.includes("市盈 / 市净"), "美股卡片必须包含市盈/市净指标");
  assert.ok(tooltipUS.includes("39.25 / 34.61"), "必须展示正确的 PE 与 PB");
  assert.ok(tooltipUS.includes("流通 / 总市值"), "美股卡片必须包含流通与总市值");
  assert.ok(tooltipUS.includes("0.24%"), "必须展示美股换手率");
});

void test("TencentBaseService - fetchQuotesWithResult 单次重试恢复与连续失败上报", async () => {
  const svc = new AShareService();
  let calls = 0;
  try {
    // 1. 首次失败、重试成功 -> hadError=false 且正常返回报价
    const sampleLine =
      'v_sh600519="1~贵州茅台~600519~1800.00~1780.00~1785.00~10000~5000~5000~1800.00~1~1800.00~1~1800.00~1~1800.00~1~1800.00~1~1801.00~1~1801.00~1~1801.00~1~1801.00~1~1801.00~1~~20261126150000~20.00~1.12~1810.00~1775.00~";';
    setCustomHttpExecutor(async () => {
      calls++;
      if (calls === 1) {
        throw new Error("ECONNRESET");
      }
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: Buffer.from(sampleLine, "utf-8"),
      };
    });
    const okRes = await svc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(calls, 2, "首次失败后必须自动重试一次");
    assert.strictEqual(okRes.hadError, false, "重试成功后 hadError 必须为 false");
    assert.strictEqual(okRes.quotes.length, 1);
    assert.strictEqual(okRes.quotes[0]?.price, 1800);

    // 2. 两次均失败 -> hadError=true 且 quotes 为空
    calls = 0;
    setCustomHttpExecutor(async () => {
      calls++;
      throw new Error("ETIMEDOUT");
    });
    const failRes = await svc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(calls, 2, "失败时最多尝试 2 次（首试 + 1 次重试）");
    assert.strictEqual(failRes.hadError, true, "重试仍失败时 hadError 必须为 true");
    assert.strictEqual(failRes.quotes.length, 0);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("TencentBaseService - 连续主源故障自动切换新浪备用源 Failover（A股/港股/美股）", async () => {
  const { HKStockService } = await import("../src/services/hkStockService.ts");
  const { USStockService } = await import("../src/services/usStockService.ts");

  // 1. A股：第 1 次主源失败上报 hadError=true；第 2 次主源仍失败触发备用源并成功恢复
  const aShareSvc = new AShareService();
  const seenUrls: string[] = [];
  let seenReferer: string | undefined;
  try {
    setCustomHttpExecutor(async (req) => {
      seenUrls.push(req.url);
      if (req.url.startsWith("https://hq.sinajs.cn/")) {
        seenReferer = req.config.headers?.Referer;
        const body = 'var hq_str_sh600519="KweichowMoutai,1785.000,1780.000,1800.000,1810.000,1775.000,1800.000,1801.000,100000,180000000.000";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      throw new Error("gtimg unreachable");
    });

    const firstFail = await aShareSvc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(firstFail.hadError, true, "单次故障尚未达到 Failover 阈值，应保持主源失败上报");
    assert.strictEqual(seenUrls.length, 2, "首次故障应仅做主源首试 + 1 次重试");

    const secondFailover = await aShareSvc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(secondFailover.hadError, false, "连续第 2 次主源故障应切换新浪备用源并恢复成功");
    assert.strictEqual(secondFailover.quotes.length, 1);
    assert.strictEqual(secondFailover.quotes[0]?.price, 1800);
    assert.strictEqual(secondFailover.quotes[0]?.changePercent, 1.12);
    assert.strictEqual(secondFailover.quotes[0]?.dataSource, "新浪财经 (备用源)");
    assert.strictEqual(seenReferer, "https://finance.sina.com.cn/", "新浪备用源请求必须携带 Referer");

    // 第 3 次处于冷却窗口内，直接走备用源，不再打主源
    const urlsBeforeThird = seenUrls.length;
    const thirdCachedFailover = await aShareSvc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(thirdCachedFailover.hadError, false);
    assert.strictEqual(seenUrls.length - urlsBeforeThird, 1, "熔断窗口内应直接请求 1 次新浪备用源");
    assert.ok(seenUrls[seenUrls.length - 1].startsWith("https://hq.sinajs.cn/"));
  } finally {
    setCustomHttpExecutor(undefined);
  }

  // 2. 港股与美股新浪备用源解析验证（验证代码映射与字段解析）
  const hkSvc = new HKStockService();
  const usSvc = new USStockService();
  try {
    setCustomHttpExecutor(async (req) => {
      if (req.url.startsWith("https://hq.sinajs.cn/list=hk00700")) {
        const body = 'var hq_str_hk00700="TENCENT,Tencent,377.000,376.000,380.000,375.000,378.200,2.200,0.585,378.000,378.200,123456789,326500";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      if (req.url.startsWith("https://hq.sinajs.cn/list=rt_hkHSI")) {
        const body = 'var hq_str_rt_hkHSI="HSI,HangSeng,20100.000,20000.000,20200.000,19950.000,20150.000,150.000,0.750,0,0,987654321,100000";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      if (req.url.startsWith("https://hq.sinajs.cn/list=gb_aapl")) {
        const body = 'var hq_str_gb_aapl="Apple,185.9200,0.50,2026-12-01,0.9200,186.0000,187.0000,184.5000,200.0000,120.0000,50000000";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      if (req.url.startsWith("https://hq.sinajs.cn/list=gb_brk.b")) {
        const body = 'var hq_str_gb_brk.b="Berkshire,450.0000,1.00,2026-12-01,4.5000,446.0000,451.0000,445.0000,500.0000,300.0000,1000000";';
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from(body, "utf-8") };
      }
      throw new Error("primary down");
    });

    await hkSvc.fetchQuotesWithResult(["00700"], { mode: "direct" });
    const hkRes = await hkSvc.fetchQuotesWithResult(["00700"], { mode: "direct" });
    assert.strictEqual(hkRes.hadError, false);
    assert.strictEqual(hkRes.quotes[0]?.symbol, "00700");
    assert.strictEqual(hkRes.quotes[0]?.price, 378.2);
    assert.strictEqual(hkRes.quotes[0]?.dataSource, "新浪财经 (备用源)");

    const hsiRes = await hkSvc.fetchQuotesWithResult(["hsi"], { mode: "direct" });
    assert.strictEqual(hsiRes.hadError, false);
    assert.strictEqual(hsiRes.quotes[0]?.symbol, "HSI");
    assert.strictEqual(hsiRes.quotes[0]?.price, 20150);

    await usSvc.fetchQuotesWithResult(["AAPL"], { mode: "direct" });
    const usRes = await usSvc.fetchQuotesWithResult(["AAPL"], { mode: "direct" });
    assert.strictEqual(usRes.hadError, false);
    assert.strictEqual(usRes.quotes[0]?.symbol, "AAPL");
    assert.strictEqual(usRes.quotes[0]?.price, 185.92);
    assert.strictEqual(usRes.quotes[0]?.prevClose, 185);
    assert.strictEqual(usRes.quotes[0]?.dataSource, "新浪财经 (备用源)");

    // 带点号的美股代码（如 BRK.B）在备用源应保留完整类股后缀
    const brkRes = await usSvc.fetchQuotesWithResult(["BRK-B"], { mode: "direct" });
    assert.strictEqual(brkRes.hadError, false);
    assert.strictEqual(brkRes.quotes[0]?.symbol, "BRK.B");
    assert.strictEqual(brkRes.quotes[0]?.price, 450);

    // 3. 备用源也全部失败时，必须上报 hadError=true 且 quotes 为空
    setCustomHttpExecutor(async () => {
      throw new Error("both primary and fallback down");
    });
    const bothFailRes = await usSvc.fetchQuotesWithResult(["AAPL"], { mode: "direct" });
    assert.strictEqual(bothFailRes.hadError, true);
    assert.strictEqual(bothFailRes.quotes.length, 0);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("R2026-12-L3 回归 - 真实腾讯 ETF 报文确认下标 77/78 为溢价率与 IOPV", () => {
  // 2026-12-14 从 https://qt.gtimg.cn/q=sh510300,sh600519 实抓的原始报文（GBK 解码后原样留存），非合成夹具。
  // 交叉验证：ETF 的 (现价 - IOPV) / IOPV 与下标 77 的溢价率一致；个股下标 77/78 为空，不得产出数值。
  const aService = new AShareService();

  const etfRaw = 'v_sh510300="1~沪深300ETF华泰柏瑞~510300~4.070~4.067~4.070~8773676~3875905~4897771~4.070~4896~4.069~14591~4.068~23016~4.067~17098~4.066~12764~4.071~22759~4.072~4357~4.073~17984~4.074~25490~4.075~10042~~20261214161451~0.003~0.07~4.100~4.057~4.070/8773676/3576154632~8773676~357615~1.47~~~4.100~4.057~1.06~2432.87~2432.87~0.00~4.474~3.660~0.77~-8267~4.076~~~~~~357615.4632~514.6922~12646~   A~ETF~-12.10~0.17~~~~5.095~3.952~-2.70~0.39~-11.12~59775787700~59775787700~-5.40~-11.06~59775787700~-0.03~4.0711~-10.96~0.05~4.0640~CNY~0~___D__F__N~4.078~-13998~";';
  const etf = aService.parseResponse(etfRaw);
  assert.strictEqual(etf.length, 1);
  const q = etf[0]!;
  assert.strictEqual(q.type, "A_SHARE");
  assert.strictEqual(q.name, "沪深300ETF华泰柏瑞");
  assert.strictEqual(q.price, 4.07);
  assert.strictEqual(q.iopv, 4.0711, "下标 78 必须是场内 ETF 的 IOPV");
  assert.strictEqual(q.premiumRate, -0.03, "下标 77 必须是场内 ETF 的溢价率");
  assert.ok(
    Math.abs(((q.price - q.iopv!) / q.iopv!) * 100 - q.premiumRate!) <= 0.01,
    "溢价率必须与现价 / IOPV 自洽"
  );

  const stockRaw = 'v_sh600519="1~贵州茅台~600519~1539.80~1542.00~1535.00~27609~12257~15352~1539.80~78~1539.66~2~1539.59~1~1539.50~8~1539.03~8~1539.90~1~1539.96~5~1539.99~4~1540.00~83~1540.20~3~~20261214161458~-2.20~-0.14~1549.89~1533.01~1539.80/27609/4262662515~27609~426266~0.22~23.43~~1549.89~1533.01~1.09~19248.76~19248.76~7.10~1696.20~1387.80~0.71~1~1543.96~22.39~23.38~~~-0.09~426266.2515~215.5720~14~   A~GP-A~14.13~0.45~3.38~30.29~26.74~1550.00~1151.01~5.07~5.91~20.75~1250081601~1250081601~0.52~8.67~1250081601~~~12.50~-0.03~~CNY~0~___D__F__N~1539.00~63~";';
  const stock = aService.parseResponse(stockRaw);
  assert.strictEqual(stock.length, 1);
  const s = stock[0]!;
  assert.strictEqual(s.type, "A_SHARE");
  assert.strictEqual(s.name, "贵州茅台");
  assert.strictEqual(s.iopv, undefined, "个股无 IOPV");
  assert.strictEqual(s.premiumRate, undefined, "个股无溢价率");
});

void test("MarketManager.pollAll - 空目标零失败、全通道故障上报与单板块成功聚合", async () => {
  const { MarketManager } = await import("../src/services/marketManager.ts");

  // 1. 空目标：不得发起请求，也不得误报任何失败板块
  const empty = await new MarketManager().pollAll({});
  assert.deepStrictEqual(empty, { quotes: [], failedTencentSections: [], failedCryptoSections: [] });

  // 2. 全通道故障：六类资产都必须进失败清单
  try {
    setCustomHttpExecutor(async () => {
      throw new Error("network down");
    });
    const failed = await new MarketManager().pollAll({
      funds: ["sh510300"],
      aShares: ["sh600519"],
      hkStocks: ["00700"],
      usStocks: ["AAPL"],
      cryptos: ["BTCUSDT", "safetrade:prlusdt"],
      bscTokens: ["0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"],
    });
    assert.deepStrictEqual(failed.quotes, []);
    assert.deepStrictEqual([...failed.failedTencentSections].sort(), ["A股", "基金", "港股", "美股"]);
    assert.deepStrictEqual([...failed.failedCryptoSections].sort(), ["Alpha", "Binance", "SafeTrade"]);
  } finally {
    setCustomHttpExecutor(undefined);
  }

  // 3. 单板块成功：行情必须聚合进 quotes，且不得误报其他板块
  const f = new Array(50).fill("1");
  f[1] = "贵州茅台";
  f[2] = "600519";
  f[3] = "1800.00";
  f[4] = "1780.00";
  f[5] = "1790.00";
  f[31] = "20.00";
  f[32] = "1.12";
  f[33] = "1815.00";
  f[34] = "1785.00";
  try {
    setCustomHttpExecutor(async () => ({
      status: 200,
      statusText: "OK",
      headers: {},
      data: Buffer.from(`v_sh600519="${f.join("~")}";`, "utf-8"),
    }));
    const ok = await new MarketManager().pollAll({ aShares: ["sh600519"] });
    assert.strictEqual(ok.quotes.length, 1);
    assert.strictEqual(ok.quotes[0]?.price, 1800);
    assert.deepStrictEqual(ok.failedTencentSections, []);
    assert.deepStrictEqual(ok.failedCryptoSections, []);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("腾讯报文守卫 - 三个服务的短报文必须整条丢弃，恰好达标的报文越界字段必须为 undefined", () => {
  // 守卫失败分支：字段不足的报文必须整条丢弃，不得产出残缺行情
  assert.strictEqual(
    new AShareService().parseResponse('v_sh600519="1~贵州茅台~600519~1800.00";').length,
    0,
    "A股短报文必须丢弃"
  );
  assert.strictEqual(
    new HKStockService().parseResponse('v_hk00700="100~腾讯控股~00700~380.20";').length,
    0,
    "港股短报文必须丢弃"
  );
  assert.strictEqual(
    new USStockService().parseResponse('v_usAAPL="200~苹果~AAPL.OQ~230.00";').length,
    0,
    "美股短报文必须丢弃"
  );

  // 恰好达到守卫下限：守卫放行，但 37 及以后的字段必须保持 undefined（§5.5）
  const f = new Array(MIN_TENCENT_FIELDS).fill("1");
  f[1] = "测试标的";
  f[2] = "000001";
  f[3] = "10.00";
  f[4] = "9.00";
  f[5] = "9.50";
  f[6] = "100";
  f[31] = "1.00";
  f[32] = "11.11";
  f[33] = "10.50";
  f[34] = "9.50";
  const raw = f.join("~");

  const a = new AShareService().parseResponse(`v_sh000001="${raw}";`)[0]!;
  assert.strictEqual(a.type, "A_SHARE");
  assert.strictEqual(a.price, 10);
  assert.strictEqual(a.turnover, undefined, "成交额越界必须为 undefined");
  assert.strictEqual(a.turnoverRate, undefined);
  assert.strictEqual(a.peTtm, undefined);
  assert.strictEqual(a.avgPrice, undefined);
  assert.strictEqual(a.iopv, undefined);
  assert.strictEqual(a.premiumRate, undefined);

  const hk = new HKStockService().parseResponse(`v_hk00001="${raw}";`)[0]!;
  assert.strictEqual(hk.type, "HK_STOCK");
  assert.strictEqual(hk.turnover, undefined);
  assert.strictEqual(hk.pb, undefined);
  assert.strictEqual(hk.avgPrice, undefined);

  const us = new USStockService().parseResponse(`v_usTEST="${raw}";`)[0]!;
  assert.strictEqual(us.type, "US_STOCK");
  assert.strictEqual(us.turnover, undefined);
  assert.strictEqual(us.pb, undefined);
  assert.strictEqual(us.avgPrice, undefined);
});

void test("腾讯报文守卫 - parseOptionalFloat 必须区分「上游未供数」与「真实零值」", () => {
  // 守卫外下标取到的 undefined / 占位符一律返回 undefined，禁止 `|| 0` 伪造零值
  assert.strictEqual(parseOptionalFloat(undefined), undefined);
  assert.strictEqual(parseOptionalFloat(""), undefined);
  assert.strictEqual(parseOptionalFloat("-"), undefined);
  assert.strictEqual(parseOptionalFloat("-1"), undefined);
  assert.strictEqual(parseOptionalFloat("abc"), undefined);
  assert.strictEqual(parseOptionalFloat("Infinity"), undefined);
  assert.strictEqual(parseOptionalFloat("NaN"), undefined);

  // 真实零值必须原样保留
  assert.strictEqual(parseOptionalFloat("0"), 0);
  assert.strictEqual(parseOptionalFloat("0.00"), 0);
  assert.strictEqual(parseOptionalFloat("-2.5"), -2.5);
  assert.strictEqual(parseOptionalFloat("1800.00"), 1800);
});

void test("腾讯报文守卫 - MIN_TENCENT_FIELDS 是三个服务的唯一守卫常量，且越界字段不得被伪装成 0", () => {
  assert.strictEqual(MIN_TENCENT_FIELDS, 35);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of ["src/services/aShareService.ts", "src/services/hkStockService.ts", "src/services/usStockService.ts"]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.ok(
      src.includes("MIN_TENCENT_FIELDS"),
      `${rel} 必须引用共享常量 MIN_TENCENT_FIELDS`
    );
    assert.ok(
      !/\.length\s*<\s*35\b/.test(src) && !/\.length\s*>=\s*35\b/.test(src),
      `${rel} 不得内联字段长度字面量 35（单一真相源在 tencentBaseService.ts）`
    );
  }

  // 少一个字段即让所有 >= 35 的下标越界，读取必须走可选解析出口
  const short = new Array(MIN_TENCENT_FIELDS - 1).fill("1");
  assert.strictEqual(parseOptionalFloat(short[37]), undefined);
  assert.strictEqual(parseOptionalFloat(short[MIN_TENCENT_FIELDS]), undefined);
});
