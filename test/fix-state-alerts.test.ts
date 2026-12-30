import assert from "node:assert";
import test from "node:test";
import { normalizeSymbolKey, isSameSymbol } from "../src/utils/symbolIdentity.ts";
import { maskNumbers, setMaskSnapshotSource } from "../src/utils/feedback.ts";
import {
  sanitizeWatchlist, sanitizeAlerts, applyAlertRuleDelta, getWatchlistContentFingerprint,
} from "../src/utils/configSanitize.ts";
import { validateAndParseInput, extractContractAddressFromUrl } from "../src/utils/inputValidator.ts";
import { validateBackupData, generateBackupData } from "../src/utils/backupHelper.ts";
import { deriveTodayProfit } from "../src/utils/todayProfit.ts";
import { computePortfolioSummary, setLiveFxRates, getEffectiveFxRates, resetLiveFxRatesForTest } from "../src/utils/portfolio.ts";
import { extractHoldingQuotes } from "../src/utils/holdingQuotes.ts";
import { sanitizeBoolean } from "../src/utils/config.ts";
import { parseStrictNumber } from "../src/watchlistOps.ts";
import { AlertManager, formatAlertHistoryEntry } from "../src/services/alertManager.ts";

void test("identity: class share / solana / hk0 / bare ticker", () => {
  assert.notStrictEqual(normalizeSymbolKey("BRK.A"), normalizeSymbolKey("BRKA"));
  assert.strictEqual(normalizeSymbolKey("BRK-A"), normalizeSymbolKey("BRK.A"));
  assert.strictEqual(normalizeSymbolKey("us.BRK.B"), "brk.b");
  const solA = "AbC" + "1".repeat(35);
  const solB = "aBc" + "1".repeat(35);
  assert.notStrictEqual(normalizeSymbolKey(solA), normalizeSymbolKey(solB));
  const evm = "0x" + "aB".repeat(20);
  assert.strictEqual(normalizeSymbolKey(evm), evm.toLowerCase());
  assert.strictEqual(normalizeSymbolKey("hk00000"), "hk0");
  assert.strictEqual(normalizeSymbolKey("hk0"), "hk0");
  assert.strictEqual(normalizeSymbolKey("0"), "hk0");
  assert.strictEqual(isSameSymbol("sh000001", "000001"), false);
});

void test("maskNumbers masks bare names/codes, keeps UI skeleton, idempotent", () => {
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  try {
    assert.strictEqual(maskNumbers('$(check) 已添加 "宁德时代" 到 A股'), '$(check) 已添加 "****" 到 A股');
    assert.ok(!maskNumbers("已删除 贵州茅台").includes("贵州茅台"));
    assert.ok(!maskNumbers("AAPL 现价 200").includes("AAPL"));
    assert.ok(!maskNumbers("BTCUSDT").includes("BTC"));
    assert.ok(!maskNumbers("自定义分组甲").includes("自定义"));
    const once = maskNumbers("已删除 贵州茅台 AAPL 200");
    assert.strictEqual(maskNumbers(once), once);
  } finally {
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  }
});

void test("configSanitize alerts/watchlist", () => {
  const disk = sanitizeAlerts({ "600519": { symbol: "sh600519", above: 10, enabled: "false" } });
  assert.deepStrictEqual(Object.keys(disk), ["sh600519"]);
  assert.strictEqual(disk["sh600519"]!.enabled, false);
  assert.strictEqual(applyAlertRuleDelta(disk, "sh600519", { symbol: "sh600519", above: -1 }), null);
  assert.deepStrictEqual(Object.keys(applyAlertRuleDelta(disk, "sh600519", null)!), []);
  assert.deepStrictEqual(Object.keys(sanitizeAlerts({ aapl: { symbol: "TSLA", above: 1 } })), []);
  const wl = sanitizeWatchlist({ G: [
    { symbol: "sh600519", type: "A_SHARE", cost: 1, shares: 10 },
    { symbol: "sh600519", type: "A_SHARE", cost: 2, shares: 20 },
    { symbol: "sh600519", type: "A_SHARE", cost: 1, shares: 10 },
    { symbol: "sz000001", type: "A_SHARE", cost: 1, shares: 0 },
    { symbol: "x".repeat(200), type: "US_STOCK", name: "n".repeat(100) },
  ]});
  assert.strictEqual(wl.G!.length, 4);
  assert.strictEqual(wl.G![2]!.shares, 0);
  assert.strictEqual(wl.G![3]!.symbol.length, 128);
  assert.strictEqual(wl.G![3]!.name!.length, 64);
  const a = getWatchlistContentFingerprint({ G: [{ symbol: "sh600519", cost: 1 } as never] });
  const b = getWatchlistContentFingerprint({ G: [{ symbol: "sh600519", cost: 2 } as never] });
  assert.notStrictEqual(a, b);
});

void test("inputValidator hardening", () => {
  assert.ok(validateAndParseInput("hk0").error);
  assert.ok(validateAndParseInput("hk00000").error);
  assert.strictEqual(validateAndParseInput("hk0000700").parsed?.symbol, "hk00700");
  assert.strictEqual(validateAndParseInput("510300").parsed?.defaultGroup, "基金");
  assert.ok(validateAndParseInput(".ABC123").error);
  assert.strictEqual(validateAndParseInput(".IXIC").parsed?.symbol, ".IXIC");
  assert.ok(validateAndParseInput("ABCDEFGHIJK").error);
  assert.ok(validateAndParseInput("ABCDEFG").error);
  assert.strictEqual(extractContractAddressFromUrl("https://evil.example/safetrade.com/exchange/PEARL-USDT"), null);
  const longSol = "https://dexscreener.com/solana/" + "1".repeat(50);
  assert.strictEqual(extractContractAddressFromUrl(longSol), null);
});

void test("backup validate empty / groupSortModes semantics", () => {
  assert.strictEqual(validateBackupData({}).valid, false);
  const noSort = validateBackupData({ settings: { autoRefresh: true } });
  assert.strictEqual(noSort.valid, true);
  assert.strictEqual(noSort.data?.groupSortModes, undefined);
  const emptySort = validateBackupData({ settings: { autoRefresh: true }, groupSortModes: {} });
  assert.deepStrictEqual(emptySort.data?.groupSortModes, {});
  const generated = generateBackupData({ watchlist: {}, alerts: {} } as never, undefined, "1.4.6");
  assert.strictEqual("groupSortModes" in generated, false);
});

void test("todayProfit gap / portfolio count / fx future", () => {
  assert.strictEqual(deriveTodayProfit({ price: 110, prevClose: 100, open: 108, changePercent: 10 }, 10), 100);
  const summary = computePortfolioSummary([
    { name: "a", symbol: "BTCUSDT", currency: "BTC", cost: 1, shares: 2, price: 3, changePercent: 0, section: "binance" },
    { name: "b", symbol: "sh600519", currency: "CNY", cost: 10, shares: 1, price: 12, changePercent: 0, section: "aShare" },
  ], "CNY");
  assert.strictEqual(summary.total.count, 2);
  assert.strictEqual(summary.holdingsCount, 2);
  resetLiveFxRatesForTest();
  setLiveFxRates({ usdToCny: 7.2, hkdToCny: 0.92, fetchedAt: Date.now() + 60 * 60 * 1000 });
  assert.strictEqual(getEffectiveFxRates().source, "static");
  resetLiveFxRatesForTest();
});

void test("holdingQuotes keeps multiple lots of same symbol", () => {
  const quote = { symbol: "sh600519", id: "sh600519", name: "茅台", price: 100, changePercent: 1, type: "A_SHARE", currency: "CNY" } as never;
  const cache = new Map([["sh600519", quote]]);
  const result = extractHoldingQuotes({ "A股": [
    { symbol: "sh600519", type: "A_SHARE", cost: 90, shares: 10 },
    { symbol: "sh600519", type: "A_SHARE", cost: 80, shares: 20 },
  ]}, cache, { forPortfolio: true });
  assert.strictEqual(result.length, 2);
});

void test("sanitizeBoolean / strict number", () => {
  assert.strictEqual(sanitizeBoolean("false", true), false);
  assert.strictEqual(sanitizeBoolean("yes", true), true);
  assert.strictEqual(parseStrictNumber("1abc"), undefined);
  assert.strictEqual(parseStrictNumber("1.5"), 1.5);
});

void test("alertManager identity, semantics, mask, dirty history", () => {
  const quote = (symbol: string, price: number) => ({
    symbol, id: symbol, name: symbol, price, changePercent: 0, type: "CRYPTO", currency: "USDT",
  }) as never;
  const mgr = new AlertManager(undefined, undefined);
  const bare = mgr.checkQuotes([quote("sh000001", 5000)], {
    alerts: { "000001": { symbol: "sz000001", above: 10, enabled: true } },
    autoVolatilityAlert: false, maskMode: false,
  } as never);
  assert.strictEqual(bare.length, 0);

  const mgr2 = new AlertManager(undefined, undefined);
  const explicit = mgr2.checkQuotes([quote("BTCUSDT", 200)], {
    alerts: { btcusdt: { symbol: "BTCUSDT", above: 100, enabled: true } },
    autoVolatilityAlert: false, maskMode: false,
  } as never);
  assert.strictEqual(explicit.length, 1);

  const mgr3 = new AlertManager(undefined, undefined);
  const masked = mgr3.checkQuotes([quote("BTCUSDT", 200)], {
    alerts: { btcusdt: { symbol: "BTCUSDT", above: 100, enabled: true } },
    autoVolatilityAlert: true, maskMode: true,
  } as never);
  assert.strictEqual(masked.length, 0);
  const afterMask = mgr3.checkQuotes([quote("BTCUSDT", 200)], {
    alerts: { btcusdt: { symbol: "BTCUSDT", above: 100, enabled: true } },
    autoVolatilityAlert: true, maskMode: false,
  } as never);
  assert.strictEqual(afterMask.length, 1);

  const dirty = formatAlertHistoryEntry({
    timestamp: Date.now(), symbol: "BTCUSDT", name: "x", type: "rapidMove",
    currentValue: Number.NaN, thresholdValue: Number.NaN,
  });
  assert.ok(!dirty.valText.includes("NaN"));
});
