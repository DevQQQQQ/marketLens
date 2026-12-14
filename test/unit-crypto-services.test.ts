// test/unit-crypto-services.test.ts
// 加密/链上行情服务（Binance / DexScreener / SafeTrade）的解析、失效抑制、TTL 与 fetch 契约测试。
import assert from "node:assert";
import test from "node:test";

import { BinanceService } from "../src/services/binanceService.ts";
import { DexScreenerService } from "../src/services/dexScreenerService.ts";
import { SafeTradeService } from "../src/services/safeTradeService.ts";
import { setCustomHttpExecutor } from "../src/services/network.ts";
import { validateAndParseInput } from "../src/utils/inputValidator.ts";
import { resolveItemAssetType } from "../src/utils/sectionResolve.ts";
import { normalizeSymbolKey, isSameSymbol } from "../src/utils/symbolIdentity.ts";
import { InvalidSymbolCache } from "../src/utils/invalidSymbolCache.ts";

void test("DexScreenerService - Alpha 无效/已下架合约地址抑制黑名单机制", async () => {
  const service = new DexScreenerService();
  const deadAddr = "0x000000000000000000000000000000000000dead";

  // 1. 初始状态未被抑制
  assert.strictEqual(service.isAddressSuppressed(deadAddr), false);

  // 2. 标记失效后进入抑制状态（大小写不敏感）
  (service as any).markAddressInvalidForTest(deadAddr);
  assert.strictEqual(service.isAddressSuppressed(deadAddr), true);
  assert.strictEqual(service.isAddressSuppressed(deadAddr.toUpperCase()), true);

  // 3. 处于抑制期内，fetchQuotes 自动短路跳过，不发起任何网络请求，直接返回空数组
  const res = await service.fetchQuotes([deadAddr]);
  assert.deepStrictEqual(res, { quotes: [], hadNetworkError: false });

  // 4. 清理缓存后抑制解除
  service.clearInvalidCache();
  assert.strictEqual(service.isAddressSuppressed(deadAddr), false);

  // 5. 模拟两轮连续返回空（无流动性池）触发自动抑制机制
  let networkCalls = 0;
  (service as any).fetchBatch = async () => {
    networkCalls++;
    return { items: [], networkError: false };
  };

  // 第 1 轮：batch (1) + fallback (1) = 2 calls
  await service.fetchQuotes([deadAddr]);
  assert.strictEqual(service.isAddressSuppressed(deadAddr), false, "第 1 轮失败尚不进入黑名单");

  // 第 2 轮：batch (1) + fallback (1) = 2 calls -> 达到阈值自动进入黑名单
  await service.fetchQuotes([deadAddr]);
  assert.strictEqual(service.isAddressSuppressed(deadAddr), true, "连续 2 轮确认无流动性池后自动进入抑制黑名单");

  // 第 3 轮：被黑名单拦截，networkCalls 计数不再增加
  const callsBefore = networkCalls;
  await service.fetchQuotes([deadAddr]);
  assert.strictEqual(networkCalls, callsBefore, "处于抑制期内的坏地址完全不再打网");
});

void test("BinanceService - 币安代码归一化、展示名格式化、报文解析与失效抑制黑名单", () => {
  const service = new BinanceService();

  // 1. 代码归一化与前缀处理
  assert.strictEqual(service.normalizeSymbol("btc/usdt"), "BTCUSDT");
  assert.strictEqual(service.normalizeSymbol("eth_usdt"), "ETHUSDT");
  assert.strictEqual(service.normalizeSymbol("sol-usdc"), "SOLUSDC");
  assert.strictEqual(service.normalizeSymbol("DOGEUSDT"), "DOGEUSDT");

  // 2. 展示名称格式化
  assert.strictEqual(service.formatDisplayName("BTCUSDT"), "BTC/USDT");
  assert.strictEqual(service.formatDisplayName("ETHUSDC"), "ETH/USDC");
  assert.strictEqual(service.formatDisplayName("SOLFDUSD"), "SOL/FDUSD");
  assert.strictEqual(service.formatDisplayName("DOGE"), "DOGE");

  // 3. 报文解析 (Golden Sample)
  const goldenSample = {
    symbol: "BTCUSDT",
    priceChange: "1250.50",
    priceChangePercent: "1.95",
    lastPrice: "65432.10",
    openPrice: "64181.60",
    highPrice: "66000.00",
    lowPrice: "64000.00",
    prevClosePrice: "64181.60",
    volume: "12345.678",
    quoteVolume: "807800000.50",
  };

  const parsed = service.parseTickerItem(goldenSample);
  assert.strictEqual(parsed.id, "BTCUSDT");
  assert.strictEqual(parsed.symbol, "BTCUSDT");
  assert.strictEqual(parsed.name, "BTC/USDT");
  assert.strictEqual(parsed.type, "CRYPTO");
  assert.strictEqual(parsed.price, 65432.10);
  assert.strictEqual(parsed.changePercent, 1.95);
  assert.strictEqual(parsed.open, 64181.60);
  assert.strictEqual(parsed.prevClose, 64181.60);
  assert.strictEqual(parsed.high, 66000.00);
  assert.strictEqual(parsed.low, 64000.00);
  assert.strictEqual(parsed.change, 1250.50);
  assert.strictEqual(parsed.volume, 12345.678);
  assert.strictEqual(parsed.turnover, 807800000.50);
  assert.strictEqual(parsed.currency, "USDT");

  // 4. 失效抑制黑名单与复位
  assert.strictEqual(service.isSymbolSuppressed("INVALIDCOIN"), false);
  service.markSymbolInvalidForTest("INVALIDCOIN");
  assert.strictEqual(service.isSymbolSuppressed("INVALIDCOIN"), true);
  service.clearInvalidCache();
  assert.strictEqual(service.isSymbolSuppressed("INVALIDCOIN"), false);
});

void test("BinanceService - fetchQuotes 批量拉取与代理/直连模式及异常隔离", async () => {
  const service = new BinanceService();

  try {
    // 1. 空输入测试
    const emptyRes = await service.fetchQuotes([]);
    assert.deepStrictEqual(emptyRes, { quotes: [], hadNetworkError: false });

    // 2. 模拟 Binance 正常行情返回
    setCustomHttpExecutor(async () => {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: [
          {
            symbol: "BTCUSDT",
            priceChange: "500",
            priceChangePercent: "1.2",
            lastPrice: "68000.00",
            openPrice: "67500.00",
            highPrice: "69000.00",
            lowPrice: "67000.00",
            prevClosePrice: "67500.00",
            volume: "1000",
            quoteVolume: "68000000",
          },
          {
            symbol: "ETHUSDT",
            priceChange: "-30",
            priceChangePercent: "-0.8",
            lastPrice: "3500.00",
            openPrice: "3530.00",
            highPrice: "3600.00",
            lowPrice: "3480.00",
            prevClosePrice: "3530.00",
            volume: "5000",
            quoteVolume: "17500000",
          },
        ],
      };
    });

    const quotes = await service.fetchQuotes(["BTCUSDT", "ETHUSDT"], { mode: "direct" });
    assert.strictEqual(quotes.quotes.length, 2);
    assert.strictEqual(quotes.quotes[0]?.symbol, "BTCUSDT");
    assert.strictEqual(quotes.quotes[0]?.price, 68000);
    assert.strictEqual(quotes.quotes[1]?.symbol, "ETHUSDT");
    assert.strictEqual(quotes.quotes[1]?.price, 3500);
    assert.strictEqual(quotes.hadNetworkError, false);

    // 3. 网络异常单批次失败容错，返回空数组并不崩溃
    setCustomHttpExecutor(async () => {
      throw new Error("Network timeout");
    });

    const failedQuotes = await service.fetchQuotes(["BTCUSDT"], { mode: "direct" });
    assert.deepStrictEqual(failedQuotes.quotes, []);
    assert.strictEqual(failedQuotes.hadNetworkError, true);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("DexScreenerService - fetchQuotes 报文映射、多流动性池与无效地址 TTL 清理", async () => {
  const service = new DexScreenerService();

  try {
    // 1. 空输入与非法格式校验
    const emptyRes = await service.fetchQuotes([]);
    assert.deepStrictEqual(emptyRes, { quotes: [], hadNetworkError: false });

    const invalidFormatRes = await service.fetchQuotes(["not-an-address"]);
    assert.deepStrictEqual(invalidFormatRes, { quotes: [], hadNetworkError: false });

    // 2. 模拟 DexScreener 正常返回 pairs
    const mockAddr = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
    setCustomHttpExecutor(async () => {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: {
          schemaVersion: "1.0.0",
          pairs: [
            {
              chainId: "bsc",
              dexId: "pancakeswap",
              url: "https://dexscreener.com/bsc/0x123",
              pairAddress: "0x1234567890abcdef1234567890abcdef12345678",
              baseToken: { address: mockAddr, name: "Wrapped BNB", symbol: "WBNB" },
              priceUsd: "580.5",
              priceChange: { h24: 3.5 },
              volume: { h24: 1000000 },
              liquidity: { usd: 50000000 },
            },
          ],
        },
      };
    });

    const quotes = await service.fetchQuotes([mockAddr], { mode: "direct" });
    assert.strictEqual(quotes.quotes.length, 1);
    assert.strictEqual(quotes.quotes[0]?.id, mockAddr);
    assert.strictEqual(quotes.quotes[0]?.symbol, "WBNB");
    assert.strictEqual(quotes.quotes[0]?.name, "Wrapped BNB");
    assert.strictEqual(quotes.quotes[0]?.price, 580.5);
    assert.strictEqual(quotes.quotes[0]?.changePercent, 3.5);
    assert.strictEqual(quotes.quotes[0]?.currency, "USDT");
    assert.strictEqual(quotes.quotes[0]?.type, "ALPHA_TOKEN");
    assert.strictEqual(quotes.hadNetworkError, false);

    // 3. 测试清理无效地址缓存
    service.clearInvalidCache();
    assert.strictEqual(service.isAddressSuppressed(mockAddr), false);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("BinanceService & DexScreenerService - 失效黑名单 10 分钟 TTL 到期后自动解封恢复", () => {
  const binance = new BinanceService();
  const dex = new DexScreenerService();

  const originalNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    const deadCoin = "DEADCOINUSDT";
    const deadAddr = "0x000000000000000000000000000000000000dead";

    // 1. 标记失效后立即处于抑制期
    binance.markSymbolInvalidForTest(deadCoin);
    dex.markAddressInvalidForTest(deadAddr);
    assert.strictEqual(binance.isSymbolSuppressed(deadCoin), true);
    assert.strictEqual(dex.isAddressSuppressed(deadAddr), true);

    // 2. 推进 5 分钟（尚未满 10 分钟 TTL）：依然处于抑制期
    fakeNow += 5 * 60 * 1000;
    assert.strictEqual(binance.isSymbolSuppressed(deadCoin), true, "5分钟未满 TTL 仍应保持抑制");
    assert.strictEqual(dex.isAddressSuppressed(deadAddr), true, "5分钟未满 TTL 仍应保持抑制");

    // 3. 推进超过 10 分钟 TTL（+6 分钟，累计 11 分钟）：自动解封恢复并清理过期键
    fakeNow += 6 * 60 * 1000;
    assert.strictEqual(binance.isSymbolSuppressed(deadCoin), false, "超过 10 分钟 TTL 后币安失效缓存应自动解封");
    assert.strictEqual(dex.isAddressSuppressed(deadAddr), false, "超过 10 分钟 TTL 后链上合约失效缓存应自动解封");
  } finally {
    Date.now = originalNow;
  }
});

void test("SafeTrade - symbol 标准化、解析与失效抑制契约", () => {
  const service = new SafeTradeService();

  // 1. 标准化测试
  assert.strictEqual(service.normalizeSymbol("safetrade:prlusdt"), "prlusdt");
  assert.strictEqual(service.normalizeSymbol("safetrade:PRL-USDT"), "prlusdt");
  assert.strictEqual(service.normalizeSymbol("  safetrade:pearl_usdt  "), "pearlusdt");
  assert.strictEqual(service.formatDisplayName("prlusdt"), "PRL/USDT");
  assert.strictEqual(service.formatDisplayName("pearlbtc"), "PEARL/BTC");

  // 2. Ticker 报文解析
  const mockResp = {
    at: 1711234567,
    ticker: {
      buy: "0.0012",
      sell: "0.0013",
      low: "0.0010",
      high: "0.0015",
      last: "0.00125",
      vol: "123456.78",
      price_change_percent: "+5.50%",
    },
  };
  const parsed = service.parseTicker("safetrade:prlusdt", "prlusdt", mockResp);
  assert.ok(parsed, "必须成功解析行情对象");
  assert.strictEqual(parsed.symbol, "safetrade:prlusdt");
  assert.strictEqual(parsed.id, "safetrade:prlusdt");
  assert.strictEqual(parsed.name, "PRL/USDT");
  assert.strictEqual(parsed.type, "CRYPTO");
  assert.strictEqual(parsed.price, 0.00125);
  assert.strictEqual(parsed.changePercent, 5.5);
  assert.strictEqual(parsed.high, 0.0015);
  assert.strictEqual(parsed.low, 0.0010);
  assert.strictEqual(parsed.volume, 123456.78);
  assert.strictEqual(parsed.currency, "USDT");
  assert.strictEqual(parsed.dataSource, "SafeTrade");
  assert.strictEqual(parsed.updateTime, 1711234567000);
  assert.ok(parsed.change !== undefined && parsed.change > 0, "涨跌额必须正确反推");

  // 3. BTC 计价对
  const btcItem = service.parseTicker("safetrade:prlbtc", "prlbtc", {
    at: 1711234567,
    ticker: { last: "0.0000001", price_change_percent: "-2.0%" },
  });
  assert.ok(btcItem);
  assert.strictEqual(btcItem.currency, "BTC");
  assert.strictEqual(btcItem.name, "PRL/BTC");

  // 3.5 扁平结构兼容（SafeTrade /api/v2/trade/public/tickers/:market 实际报文）
  const flatItem = service.parseTicker("safetrade:prlusdt", "prlusdt", {
    id: "prlusdt",
    name: "PRL/USDT",
    high: "2.04",
    last: "1.99",
    low: "1.79",
    open: "1.81",
    price_change_percent: "+9.94%",
    volume: "5098701.24656797",
    amount: "2667112.13290001",
  });
  assert.ok(flatItem, "必须兼容无 ticker 包裹层的扁平报文");
  assert.strictEqual(flatItem.name, "PRL/USDT");
  assert.strictEqual(flatItem.price, 1.99);
  assert.strictEqual(flatItem.open, 1.81);
  assert.strictEqual(flatItem.high, 2.04);
  assert.strictEqual(flatItem.low, 1.79);
  assert.strictEqual(flatItem.changePercent, 9.94);
  assert.strictEqual(flatItem.volume, 5098701.24656797);
  assert.strictEqual(flatItem.turnover, 2667112.13290001);
  assert.strictEqual(flatItem.dataSource, "SafeTrade");

  // 4. 失效修剪与缓存清理
  service.pruneInactiveSymbols(["safetrade:prlusdt"]);
  service.clearInvalidCache();
});

void test("SafeTrade - inputValidator 与资产类型裁决路由及契约", () => {
  // 1. inputValidator
  const input1 = validateAndParseInput("safetrade:prlusdt");
  assert.ok(!input1.error);
  assert.strictEqual(input1.parsed?.symbol, "safetrade:prlusdt");
  assert.strictEqual(input1.parsed?.type, "CRYPTO");

  const input2 = validateAndParseInput("safetrade:PRL-USDT");
  assert.strictEqual(input2.parsed?.symbol, "safetrade:prlusdt");

  const inputUrl = validateAndParseInput("https://safetrade.com/exchange/PRL-USDT");
  assert.strictEqual(inputUrl.parsed?.symbol, "safetrade:prlusdt");
  assert.strictEqual(inputUrl.parsed?.type, "CRYPTO");

  // 2. 资产类型裁决
  assert.strictEqual(resolveItemAssetType({ symbol: "safetrade:prlusdt" }), "CRYPTO");
  assert.strictEqual(normalizeSymbolKey("safetrade:PRL-USDT"), "safetrade:prlusdt");
  assert.strictEqual(isSameSymbol("safetrade:prlusdt", "safetrade:PRL-USDT"), true);
  assert.strictEqual(isSameSymbol("safetrade:prlusdt", "BTCUSDT"), false);
});

void test("SafeTradeService.parseTicker - 缺失或非正最新价时返回 null，防止构造 price=0 脏行情", () => {
  const svc = new SafeTradeService();
  assert.strictEqual(svc.parseTicker("safetrade:prlusdt", "prlusdt", { ticker: {} }), null);
  assert.strictEqual(svc.parseTicker("safetrade:prlusdt", "prlusdt", { ticker: { last: "0" } }), null);
  assert.strictEqual(svc.parseTicker("safetrade:prlusdt", "prlusdt", { ticker: { last: "NaN" } }), null);
  const valid = svc.parseTicker("safetrade:prlusdt", "prlusdt", {
    at: 1700000000,
    ticker: { last: "0.015", high: "0.02", low: "0.01", vol: "1000", price_change_percent: "5.0%" },
  });
  assert.ok(valid);
  assert.strictEqual(valid.price, 0.015);
  assert.strictEqual(valid.changePercent, 5);
});

void test("SafeTradeService - 抑制 TTL 过期后必须清零连续失败计数，单次抖动不得立即再抑制", async (t) => {
  // Node 20.4+ 的 MockTimers.enable 才支持对象形式 { apis }；@types/node 18 只声明了数组形式 enable(timers?)。
  const mockTimers = t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
    tick(ms: number): void;
  };
  mockTimers.enable({ apis: ["Date"], now: Date.now() });

  const svc = new SafeTradeService();
  let calls = 0;
  setCustomHttpExecutor(async () => {
    calls++;
    throw new Error("ETIMEDOUT");
  });
  try {
    // 连续 3 次非 400/404 失败触发临时抑制
    await svc.fetchSingleQuote("safetrade:prlusdt", { mode: "direct" });
    await svc.fetchSingleQuote("safetrade:prlusdt", { mode: "direct" });
    await svc.fetchSingleQuote("safetrade:prlusdt", { mode: "direct" });
    assert.strictEqual(svc.isSymbolSuppressed("safetrade:prlusdt"), true);
    assert.strictEqual(calls, 3);

    // 模拟 10 分钟 TTL 过期：只推进时钟，不改写 InvalidSymbolCache 内部 Map
    mockTimers.tick(10 * 60 * 1000 + 1);
    assert.strictEqual(svc.isSymbolSuppressed("safetrade:prlusdt"), false);

    // TTL 过期后第 1 次失败不得立即再次抑制
    await svc.fetchSingleQuote("safetrade:prlusdt", { mode: "direct" });
    assert.strictEqual(calls, 4);
    assert.strictEqual(
      svc.isSymbolSuppressed("safetrade:prlusdt"),
      false,
      "TTL 过期后单次失败不得立即再抑制，必须重新累计满 3 次"
    );
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("InvalidSymbolCache - 阈值累计 / TTL 自动恢复 / key 规范化 / pruneInactive 契约（禁止永久黑名单）", (t) => {
  const mockTimers = t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
    tick(ms: number): void;
  };
  mockTimers.enable({ apis: ["Date"], now: Date.now() });

  const cache = new InvalidSymbolCache({
    ttlMs: 1000,
    maxConsecutiveFailures: 2,
    normalize: (s: string) => s.trim().toLowerCase(),
    serviceTag: "[Test]",
  });

  assert.strictEqual(cache.isSuppressed("ABC"), false);
  assert.strictEqual(cache.incrementFailure("ABC"), false, "未达阈值不得抑制");
  assert.strictEqual(cache.incrementFailure(" abc "), true, "达到阈值必须抑制");
  assert.strictEqual(cache.isSuppressed("abc"), true, "规范化后大小写/空格差异必须命中同一 key");
  assert.strictEqual(
    cache.getFailureCount("abc"),
    0,
    "进入抑制时失败计数必须清零，否则 TTL 过期后单次失败会立即再次抑制"
  );

  // TTL 过期后必须自动恢复探测
  mockTimers.tick(1001);
  assert.strictEqual(cache.isSuppressed("abc"), false);
  assert.strictEqual(cache.suppressedCount, 0, "过期条目必须在查询时清理");
  assert.strictEqual(cache.incrementFailure("abc"), false, "TTL 过期后必须从 0 重新累计");

  // 确定性失效 + 显式解除（重新添加标的时立即重试）
  cache.markInvalid("abc");
  assert.strictEqual(cache.isSuppressed("abc"), true);
  cache.clearSuppression(["ABC"]);
  assert.strictEqual(cache.isSuppressed("abc"), false);
  assert.strictEqual(cache.getFailureCount("abc"), 0);

  // 修剪不在活跃列表中的条目，防止 Map 无界增长
  cache.markInvalid("a");
  cache.markInvalid("b");
  cache.incrementFailure("c");
  cache.pruneInactive(["a"]);
  assert.strictEqual(cache.isSuppressed("a"), true);
  assert.strictEqual(cache.isSuppressed("b"), false);
  assert.strictEqual(cache.suppressedCount, 1, "修剪后只应保留活跃标的的抑制");
  assert.strictEqual(cache.getFailureCount("a"), 0);
  assert.strictEqual(cache.getFailureCount("b"), 0);
  assert.strictEqual(cache.getFailureCount("c"), 0, "非活跃标的的失败计数必须同步修剪");

  cache.clear();
  assert.strictEqual(cache.suppressedCount, 0);
  assert.strictEqual(cache.getFailureCount("a"), 0);
  assert.strictEqual(cache.getFailureCount("c"), 0);
});

void test("InvalidSymbolCache - 默认参数为 10 分钟 TTL + 连续 3 次失败", (t) => {
  const mockTimers = t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
    tick(ms: number): void;
  };
  mockTimers.enable({ apis: ["Date"], now: Date.now() });

  const cache = new InvalidSymbolCache();
  assert.strictEqual(cache.incrementFailure("x"), false);
  assert.strictEqual(cache.incrementFailure("x"), false);
  assert.strictEqual(cache.incrementFailure("x"), true);

  cache.markInvalid("y");
  mockTimers.tick(10 * 60 * 1000 - 1);
  assert.strictEqual(cache.isSuppressed("y"), true, "默认 TTL 内不得提前解除");
  mockTimers.tick(2);
  assert.strictEqual(cache.isSuppressed("y"), false, "默认 TTL 必须为 10 分钟");
});
