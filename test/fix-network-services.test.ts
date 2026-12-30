// test/fix-network-services.test.ts
// 2026-12-29 全面审计修复回归：网络层与行情服务数据正确性（P1/P2/P3）。
import assert from "node:assert";
import test from "node:test";
import http from "node:http";

import {
  smartNetworkGet,
  setCustomHttpExecutor,
  resetProxyCache,
  getProxyStatus,
  parseProxy,
  testLocalPort,
} from "../src/services/network.ts";
import { normalizeProxyUrlString, stripProxyCredentials, ProxyUrlValidationError } from "../src/utils/proxyUrl.ts";
import { decodeGbk } from "../src/utils/encoding.ts";
import { mapWithConcurrency } from "../src/utils/concurrency.ts";
import { InvalidSymbolCache } from "../src/utils/invalidSymbolCache.ts";
import { parseOptionalFloat, parseStrictFloat } from "../src/services/tencentBaseService.ts";
import { AShareService } from "../src/services/aShareService.ts";
import { HKStockService } from "../src/services/hkStockService.ts";
import { USStockService } from "../src/services/usStockService.ts";
import { MarketManager } from "../src/services/marketManager.ts";
import { BinanceService } from "../src/services/binanceService.ts";
import { DexScreenerService } from "../src/services/dexScreenerService.ts";
import { SafeTradeService } from "../src/services/safeTradeService.ts";
import { parseSinaFxResponse, extractFxPrice } from "../src/services/fxRateService.ts";
import { fetchThemeComparison } from "../src/services/themeService.ts";
import { fetchAShareIpos, fetchTodayIposWithStatus, resetIpoCache, setCachedIpoForTesting } from "../src/services/ipoService.ts";
import { parseSmartboxResponse, searchSymbolsWithStatus, resetSearchCacheForTesting } from "../src/services/symbolSearchService.ts";
import { resolveQuoteCurrency, currencyPrefix, currencySuffix } from "../src/utils/format.ts";
import { extractHoldingQuotes } from "../src/utils/holdingQuotes.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function httpError(status: number, headers: Record<string, string> = {}): Error {
  const err = new Error("Request failed with status code " + status) as Error & {
    response: { status: number; statusText: string; data: unknown; headers: Record<string, string> };
    status: number;
  };
  err.status = status;
  err.response = { status, statusText: "ERR", data: {}, headers };
  return err;
}

function tencentLine(code: string, overrides: Record<number, string> = {}): string {
  const f = new Array<string>(60).fill("0");
  f[1] = "TestName";
  f[2] = code.replace(/^(sh|sz|bj|hk|us)/i, "");
  f[3] = "10.00";
  f[4] = "9.50";
  f[5] = "9.60";
  f[6] = "1000";
  f[31] = "0.50";
  f[32] = "5.26";
  f[33] = "10.20";
  f[34] = "9.40";
  for (const [k, v] of Object.entries(overrides)) f[Number(k)] = v;
  return "v_" + code + "=\"" + f.join("~") + "\";";
}

function toArrayBuffer(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

async function withServer(
  handler: http.RequestListener,
  fn: (port: number, server: http.Server) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await fn(port, server);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ── 代理规范化 ────────────────────────────────────────────────────────────────

void test("proxyUrl - 显式非法一律抛错，IPv6 与仅密码 auth 正确保留", () => {
  for (const bad of ["", "ftp://127.0.0.1:21", "http://127.0.0.1:99999", "http://127.0.0.1:0", "99999", "http://", "not a url", "http://127.0.0.1:7890/path"]) {
    assert.throws(() => normalizeProxyUrlString(bad), ProxyUrlValidationError, bad);
  }
  assert.strictEqual(normalizeProxyUrlString("[::1]:7890"), "http://[::1]:7890");
  assert.strictEqual(normalizeProxyUrlString("http://[::1]:7890"), "http://[::1]:7890");
  assert.strictEqual(normalizeProxyUrlString("http://:secret@127.0.0.1:7890"), "http://:secret@127.0.0.1:7890");
  assert.throws(() => normalizeProxyUrlString("http://:secret@proxy.example.com:8080"), ProxyUrlValidationError);
  assert.strictEqual(stripProxyCredentials("http://user:pass@[::1]:7890"), "http://[::1]:7890");
  assert.strictEqual(stripProxyCredentials("ftp://user:pass@127.0.0.1:21"), "");
  const parsed = parseProxy("http://:secret@[::1]:7890");
  assert.strictEqual(parsed.host, "::1");
  assert.strictEqual(parsed.port, 7890);
  assert.strictEqual(parsed.auth?.password, "secret");
});

// ── 网络层 ────────────────────────────────────────────────────────────────────

void test("network - 损坏 gzip 响应必须 reject 而非挂死/击穿宿主", async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { "Content-Encoding": "gzip", "Content-Type": "application/json" });
    res.end(Buffer.from("not-a-gzip-body"));
  }, async (port) => {
    await assert.rejects(() => smartNetworkGet("http://127.0.0.1:" + port + "/q", { mode: "direct" }));
  });
});

void test("network - 去重键纳入 config：不同 Referer/responseType 不串话，相同合并", async () => {
  resetProxyCache();
  let calls = 0;
  setCustomHttpExecutor(async (opts) => {
    calls++;
    await sleep(20);
    return { data: { referer: opts.config.headers?.["Referer"] ?? null, rt: opts.config.responseType ?? null }, status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const url = "http://example.com/dedupe";
    const [a, b, c] = await Promise.all([
      smartNetworkGet<{ referer: string | null }>(url, { mode: "direct" }, { headers: { Referer: "https://a.example/" } }),
      smartNetworkGet<{ referer: string | null }>(url, { mode: "direct" }, { headers: { Referer: "https://b.example/" } }),
      smartNetworkGet<{ referer: string | null }>(url, { mode: "direct" }, { headers: { Referer: "https://a.example/" } }),
    ]);
    assert.strictEqual(calls, 2, "相同 config 合并、不同 Referer 分开");
    assert.strictEqual(a.data.referer, "https://a.example/");
    assert.strictEqual(b.data.referer, "https://b.example/");
    assert.strictEqual(c.data.referer, "https://a.example/");
  } finally {
    setCustomHttpExecutor(undefined);
    resetProxyCache();
  }
});

void test("network - config.timeout 是总时限，慢执行器到时拒绝", async () => {
  resetProxyCache();
  setCustomHttpExecutor(async (opts) => {
    await sleep(300);
    return { data: { ok: true }, status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const started = Date.now();
    await assert.rejects(
      () => smartNetworkGet("http://example.com/slow", { mode: "direct" }, { timeout: 50 }),
      /timeout/i
    );
    assert.ok(Date.now() - started < 250, "必须在总时限附近拒绝而非等执行器完成");
  } finally {
    setCustomHttpExecutor(undefined);
    resetProxyCache();
  }
});

void test("network - 跨源重定向剥离敏感头，Host 带非默认端口", async () => {
  let seenHeaders: http.IncomingHttpHeaders = {};
  await withServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }, async (targetPort, targetServer) => {
    targetServer.removeAllListeners("request");
    targetServer.on("request", (req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await withServer((_req, res) => {
      res.writeHead(302, { Location: "http://127.0.0.1:" + targetPort + "/final" });
      res.end();
    }, async (port) => {
      const res = await smartNetworkGet<{ ok: boolean }>("http://127.0.0.1:" + port + "/start", { mode: "direct" }, {
        headers: { Authorization: "Bearer secret", Cookie: "a=b", Referer: "https://ref.example/", "X-Custom": "keep" },
      });
      assert.strictEqual(res.data.ok, true);
    });
    assert.strictEqual(seenHeaders.authorization, undefined, "跨源必须剥离 Authorization");
    assert.strictEqual(seenHeaders.cookie, undefined, "跨源必须剥离 Cookie");
    assert.strictEqual(seenHeaders.referer, undefined, "跨源必须剥离 Referer");
    assert.strictEqual(seenHeaders["x-custom"], "keep");
    assert.strictEqual(seenHeaders.host, "127.0.0.1:" + targetPort, "Host 必须带非默认端口");
  });
});

void test("network - JSON 严格解析：显式 json/声明 json 解析失败拒绝，text 回退保留", async () => {
  await withServer((req, res) => {
    if (req.url === "/json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{broken");
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>ok</html>");
    }
  }, async (port) => {
    await assert.rejects(() => smartNetworkGet("http://127.0.0.1:" + port + "/json", { mode: "direct" }));
    await assert.rejects(() => smartNetworkGet("http://127.0.0.1:" + port + "/json", { mode: "direct" }, { responseType: "json" }));
    const html = await smartNetworkGet<string>("http://127.0.0.1:" + port + "/page", { mode: "direct" });
    assert.strictEqual(html.data, "<html>ok</html>");
  });
});

void test("network - 显式自定义代理失败不写全局冷却", async () => {
  resetProxyCache();
  setCustomHttpExecutor(async () => {
    throw new Error("connect ECONNREFUSED");
  });
  try {
    await assert.rejects(
      () => smartNetworkGet("http://example.com/x", { mode: "proxy", proxyUrl: "http://127.0.0.1:9999" }),
      /代理连接失败/
    );
    assert.strictEqual(getProxyStatus().inCooldown, false);
  } finally {
    setCustomHttpExecutor(undefined);
    resetProxyCache();
  }
});

void test("network - testLocalPort 只认 CONNECT 探活，普通 HTTP 服务判死", async () => {
  await withServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  }, async (port) => {
    assert.strictEqual(await testLocalPort(port), false, "普通 HTTP 200 不得冒充代理");
  });
});

// ── 基础工具 ──────────────────────────────────────────────────────────────────

void test("encoding - 非法输入抛 TypeError 且不毒化后续 GBK 解码", () => {
  assert.throws(() => decodeGbk("not-a-buffer" as unknown as ArrayBuffer), TypeError);
  assert.strictEqual(decodeGbk(new TextEncoder().encode("abc")), "abc");
});

void test("concurrency - NaN/Infinity limit 钳制，reject 后停止派发新任务", async () => {
  const doubled = await mapWithConcurrency([1, 2, 3], Number.NaN, async (n) => n * 2);
  assert.deepStrictEqual(doubled, [2, 4, 6]);
  let started = 0;
  await assert.rejects(
    () => mapWithConcurrency([1, 2, 3, 4, 5], 1, async (n) => {
      started++;
      if (n === 2) throw new Error("boom");
      return n;
    }),
    /boom/
  );
  assert.strictEqual(started, 2, "reject 后不得继续派发");
  let inFlight = 0;
  let maxInFlight = 0;
  await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], Number.POSITIVE_INFINITY, async (n) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(5);
    inFlight--;
    return n;
  });
  assert.ok(maxInFlight <= 8, "Infinity 不得无上限并发");
});

void test("invalidSymbolCache - 失败计数衰减、suppressedCount 清理过期", () => {
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const cache = new InvalidSymbolCache({ ttlMs: 60_000, maxConsecutiveFailures: 3 });
    cache.incrementFailure("AAA");
    cache.incrementFailure("AAA");
    now += 61_000;
    assert.strictEqual(cache.getFailureCount("AAA"), 0, "超衰减窗口计数重置");
    cache.incrementFailure("AAA");
    assert.strictEqual(cache.isSuppressed("AAA"), false);
    cache.markInvalid("BBB");
    assert.strictEqual(cache.suppressedCount, 1);
    now += 61_000;
    assert.strictEqual(cache.suppressedCount, 0, "过期条目不得计入 suppressedCount");
  } finally {
    Date.now = originalNow;
  }
});

// ── 腾讯系 ────────────────────────────────────────────────────────────────────

void test("tencent - parseOptionalFloat/parseStrictFloat 严格全串与占位", () => {
  assert.strictEqual(parseOptionalFloat("12abc"), undefined);
  assert.strictEqual(parseOptionalFloat("-1.00"), undefined);
  assert.strictEqual(parseOptionalFloat("-2.5"), -2.5);
  assert.strictEqual(parseOptionalFloat("0"), 0);
  assert.strictEqual(parseStrictFloat("1e999"), undefined);
  assert.strictEqual(parseStrictFloat("0x10"), undefined);
});

void test("tencent - 现价非法整条跳过，负数字段按缺失，id 归一去重", () => {
  const a = new AShareService();
  assert.strictEqual(a.parseResponse(tencentLine("sh600519", { 3: "0" })).length, 0, "0 价不得入账");
  assert.strictEqual(a.parseResponse(tencentLine("sh600519", { 3: "1e999" })).length, 0, "Infinity 不得入账");
  assert.strictEqual(a.parseResponse(tencentLine("sh600519", { 3: "-5" })).length, 0);
  const neg = a.parseResponse(tencentLine("sh600519", { 4: "-1", 5: "-2", 6: "-100", 33: "-1", 34: "-1" }))[0];
  assert.ok(neg);
  assert.strictEqual(neg.prevClose, undefined);
  assert.strictEqual(neg.open, undefined);
  assert.strictEqual(neg.volume, undefined);
  assert.strictEqual(neg.high, undefined);
  const dup = a.parseResponse(tencentLine("SH600519") + tencentLine("sh600519"));
  assert.strictEqual(dup.length, 1);
  assert.strictEqual(dup[0]?.id, "sh600519");
  const hk = new HKStockService();
  const hkItems = hk.parseResponse(tencentLine("hkhsi", { 2: "HSI" }) + tencentLine("hkHSI", { 2: "HSI" }));
  assert.strictEqual(hkItems.length, 1, "港股大小写不得分裂");
  assert.strictEqual(hkItems[0]?.id, "hkHSI");
  const us = new USStockService();
  const usItems = us.parseResponse(tencentLine("usBRK.B", { 2: "BRK.B.N" }));
  assert.strictEqual(usItems[0]?.id, "usBRK.B");
});

void test("tencent - selfHeal 单纯涨跌幅偏差保留上游，符号矛盾按价格重算 4 位小数", () => {
  const hk = new HKStockService();
  const kept = hk.parseResponse(tencentLine("hk00700", { 2: "00700", 3: "10.00", 4: "9.50", 31: "0.50", 32: "9.99" }))[0];
  assert.strictEqual(kept?.changePercent, 9.99, "除权口径差异不得无条件重算");
  const healed = hk.parseResponse(tencentLine("hk00700", { 2: "00700", 3: "10.1234", 4: "10.0000", 31: "-0.1234", 32: "-1.23" }))[0];
  assert.strictEqual(healed?.change, 0.1234, "重算涨跌额保留 4 位小数");
});

void test("tencent - 部分缺失/批外返回 hadError=true 且批外不入结果", async () => {
  const svc = new AShareService();
  setCustomHttpExecutor(async (opts) => ({
    data: toArrayBuffer(tencentLine("sh600519") + tencentLine("sz000001")),
    status: 200, statusText: "OK", headers: {}, config: opts.config,
  }));
  try {
    const res = await svc.fetchQuotesWithResult(["sh600519", "sh601318"], { mode: "direct" });
    assert.strictEqual(res.quotes.length, 1);
    assert.strictEqual(res.quotes[0]?.id, "sh600519");
    assert.strictEqual(res.hadError, true, "部分缺失不得当成功");
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("tencent - 200 乱码 0 命中 hadError=true；403 不重试；URL 编码防注入", async () => {
  const svc = new AShareService();
  let calls = 0;
  let seenUrl = "";
  setCustomHttpExecutor(async (opts) => {
    calls++;
    seenUrl = opts.url;
    return { data: toArrayBuffer("garbage"), status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const res = await svc.fetchQuotesWithResult(["sh600519&x=1"], { mode: "direct" });
    assert.strictEqual(res.hadError, true);
    assert.strictEqual(res.quotes.length, 0);
    assert.ok(seenUrl.includes("%26"), "代码必须 encodeURIComponent 防注入: " + seenUrl);
  } finally {
    setCustomHttpExecutor(undefined);
  }
  calls = 0;
  setCustomHttpExecutor(async () => {
    calls++;
    throw httpError(403);
  });
  try {
    const res = await new AShareService().fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(res.hadError, true);
    assert.strictEqual(calls, 1, "4xx 业务错误不得重试");
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("marketManager - 单路 deadline 超时计入失败板块，其余照常聚合", async () => {
  setCustomHttpExecutor(async (opts) => {
    await sleep(300);
    return { data: toArrayBuffer(tencentLine("sh600519")), status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const manager = new MarketManager(80);
    const started = Date.now();
    const res = await manager.pollAll({ aShares: ["sh600519"] });
    assert.ok(Date.now() - started < 250);
    assert.deepStrictEqual(res.failedTencentSections, ["A股"]);
    assert.strictEqual(res.quotes.length, 0);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

// ── 加密服务 ──────────────────────────────────────────────────────────────────

function binanceTicker(symbol: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    symbol,
    priceChange: "1",
    priceChangePercent: "1",
    lastPrice: "100",
    openPrice: "99",
    highPrice: "101",
    lowPrice: "98",
    prevClosePrice: "99",
    volume: "10",
    quoteVolume: "1000",
    ...overrides,
  };
}

void test("binance - 价格非法抛错/OrNull，负数字段缺失，未知计价不冒充 USDT", () => {
  const svc = new BinanceService();
  assert.strictEqual(svc.parseTickerItemOrNull(binanceTicker("BTCUSDT", { lastPrice: "0" }) as never), null);
  assert.strictEqual(svc.parseTickerItemOrNull(binanceTicker("BTCUSDT", { lastPrice: "1e999" }) as never), null);
  assert.throws(() => svc.parseTickerItem(binanceTicker("BTCUSDT", { lastPrice: "-1" }) as never), RangeError);
  const neg = svc.parseTickerItem(binanceTicker("BTCUSDT", { openPrice: "-1", volume: "-5", quoteVolume: "abc" }) as never);
  assert.strictEqual(neg.open, undefined);
  assert.strictEqual(neg.volume, undefined);
  assert.strictEqual(neg.turnover, undefined);
  const tryPair = svc.parseTickerItem(binanceTicker("BTCTRY") as never);
  assert.strictEqual(tryPair.name, "BTC/TRY");
  assert.strictEqual(tryPair.currency, undefined);
});

void test("binance - 批量缺失逐个计失败不全批清零，批外返回忽略", async () => {
  const svc = new BinanceService();
  setCustomHttpExecutor(async (opts) => ({
    data: [binanceTicker("BTCUSDT"), binanceTicker("XXXUSDT")],
    status: 200, statusText: "OK", headers: {}, config: opts.config,
  }));
  try {
    for (let i = 0; i < 3; i++) {
      const res = await svc.fetchQuotes(["BTCUSDT", "ETHUSDT"], { mode: "direct" });
      assert.strictEqual(res.quotes.length, 1);
      assert.strictEqual(res.quotes[0]?.symbol, "BTCUSDT");
      assert.strictEqual(res.hadNetworkError, false);
    }
    assert.strictEqual(svc.isSymbolSuppressed("ETHUSDT"), true, "连续缺失应进抑制");
    assert.strictEqual(svc.isSymbolSuppressed("BTCUSDT"), false);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("binance - 429 不换域名不计失效；400+网络失败不展开单查", async () => {
  const svc = new BinanceService();
  let calls = 0;
  setCustomHttpExecutor(async () => {
    calls++;
    throw httpError(429, { "retry-after": "1" });
  });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await svc.fetchQuotes(["BTCUSDT"], { mode: "direct" });
      assert.strictEqual(res.hadNetworkError, true);
    }
    assert.strictEqual(calls, 3, "429 不得换域名重打");
    assert.strictEqual(svc.isSymbolSuppressed("BTCUSDT"), false, "429 不得计失效");
  } finally {
    setCustomHttpExecutor(undefined);
  }
  calls = 0;
  setCustomHttpExecutor(async (opts) => {
    calls++;
    if (opts.url.includes("data-api.binance.vision")) throw httpError(400);
    throw new Error("network down");
  });
  try {
    const res = await new BinanceService().fetchQuotes(["BTCUSDT", "ETHUSDT"], { mode: "direct" });
    assert.strictEqual(res.hadNetworkError, true);
    assert.strictEqual(calls, 2, "400+网络失败不得展开单查");
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

const DEX_ADDR = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";

void test("dex - 非法价跳过、updateTime 不冒充、多链按链总流动性选链", async () => {
  const svc = new DexScreenerService();
  setCustomHttpExecutor(async (opts) => ({
    data: {
      schemaVersion: "1.0.0",
      pairs: [
        { chainId: "bsc", dexId: "pancakeswap", pairAddress: "0x1", baseToken: { address: DEX_ADDR, name: "Token", symbol: "TOK" }, priceUsd: "2", liquidity: { usd: 100 }, volume: { h24: 0 }, priceChange: { h24: 1 } },
        { chainId: "ethereum", dexId: "uniswap", pairAddress: "0x2", baseToken: { address: DEX_ADDR, name: "Token", symbol: "TOK" }, priceUsd: "3", liquidity: { usd: 80 }, volume: { h24: 5000 }, priceChange: { h24: 1 } },
        { chainId: "ethereum", dexId: "uniswap", pairAddress: "0x3", baseToken: { address: DEX_ADDR, name: "Token", symbol: "TOK" }, priceUsd: "3", liquidity: { usd: 80 }, volume: { h24: 5000 }, priceChange: { h24: 1 } },
        { chainId: "base", dexId: "aerodrome", pairAddress: "0x4", baseToken: { address: DEX_ADDR, name: "Token", symbol: "TOK" }, priceUsd: "0", liquidity: { usd: 999999 }, volume: { h24: 999999 }, priceChange: { h24: 1 } },
      ],
    },
    status: 200, statusText: "OK", headers: {}, config: opts.config,
  }));
  try {
    const res = await svc.fetchQuotes([DEX_ADDR], { mode: "direct" });
    assert.strictEqual(res.quotes.length, 1);
    const dexQuote = res.quotes[0];
    assert.ok(dexQuote && dexQuote.type === "ALPHA_TOKEN");
    assert.strictEqual(dexQuote.chain, "Ethereum");
    assert.strictEqual(res.quotes[0]?.price, 3);
    assert.strictEqual(res.quotes[0]?.updateTime, undefined);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("dex - 429 不补查不计失效", async () => {
  const svc = new DexScreenerService();
  let calls = 0;
  setCustomHttpExecutor(async () => {
    calls++;
    throw httpError(429);
  });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await svc.fetchQuotes([DEX_ADDR], { mode: "direct" });
      assert.strictEqual(res.hadNetworkError, true);
    }
    assert.strictEqual(calls, 3, "429 不得逐个补查");
    assert.strictEqual(svc.isAddressSuppressed(DEX_ADDR), false);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("safetrade - number 型 percent、身份核对、at 校验、未知计价", () => {
  const svc = new SafeTradeService();
  const item = svc.parseTicker("safetrade:btctry", "btctry", {
    id: "btctry",
    last: "100",
    open: "-1",
    volume: "-5",
    price_change_percent: 2.5 as unknown as string,
    at: 1,
  });
  assert.ok(item);
  assert.strictEqual(item.changePercent, 2.5);
  assert.strictEqual(item.open, undefined);
  assert.strictEqual(item.volume, undefined);
  assert.strictEqual(item.currency, undefined);
  assert.strictEqual(item.updateTime, undefined, "过旧 at 不得冒充更新时间");
  assert.strictEqual(svc.parseTicker("safetrade:btcusdt", "btcusdt", { id: "ethusdt", last: "100" }), null, "身份不符必须拒绝");
});

void test("safetrade - 200 无效计失败进抑制，429 不计失效", async () => {
  const svc = new SafeTradeService();
  setCustomHttpExecutor(async (opts) => ({
    data: { id: "btcusdt", last: "0" },
    status: 200, statusText: "OK", headers: {}, config: opts.config,
  }));
  try {
    for (let i = 0; i < 3; i++) {
      const res = await svc.fetchQuotes(["safetrade:btcusdt"], { mode: "direct" });
      assert.strictEqual(res.quotes.length, 0);
      assert.strictEqual(res.hadNetworkError, false);
    }
    assert.strictEqual(svc.isSymbolSuppressed("btcusdt"), true);
  } finally {
    setCustomHttpExecutor(undefined);
  }
  const svc2 = new SafeTradeService();
  setCustomHttpExecutor(async () => {
    throw httpError(429);
  });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await svc2.fetchQuotes(["safetrade:btcusdt"], { mode: "direct" });
      assert.strictEqual(res.hadNetworkError, true);
    }
    assert.strictEqual(svc2.isSymbolSuppressed("btcusdt"), false);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

// ── FX / Theme / IPO / 搜索 ───────────────────────────────────────────────────

function fxLine(code: string, price: string, date: string): string {
  return "var hq_str_" + code + "=\"11:59:00," + price + ",0,0,0,0,0,0," + price + ",name," + date + "\";";
}

void test("fx - fetchedAt 用报文时刻，交叉偏差与陈旧报文拒绝，严格解析", () => {
  const now = Date.UTC(2026, 11, 29, 4, 0, 0); // 北京时间 12:00
  const good = fxLine("fx_susdcny", "6.67", "2026-12-29") + fxLine("fx_shkdcny", "0.85", "2026-12-29") + fxLine("fx_susdhkd", "7.847", "2026-12-29");
  const rates = parseSinaFxResponse(good, now);
  assert.ok(rates);
  assert.strictEqual(rates.fetchedAt, Date.UTC(2026, 11, 29, 3, 59, 0));
  const crossed = fxLine("fx_susdcny", "6.67", "2026-12-29") + fxLine("fx_shkdcny", "0.90", "2026-12-29") + fxLine("fx_susdhkd", "7.847", "2026-12-29");
  assert.strictEqual(parseSinaFxResponse(crossed, now), undefined, "交叉偏差超限必须拒绝");
  const stale = fxLine("fx_susdcny", "6.67", "2026-12-20") + fxLine("fx_shkdcny", "0.85", "2026-12-20");
  assert.strictEqual(parseSinaFxResponse(stale, now), undefined, "陈旧报文必须拒绝");
  assert.strictEqual(extractFxPrice(fxLine("fx_susdcny", "6.67abc", "2026-12-29"), "fx_susdcny"), undefined);
});

void test("theme - diff 为 dict 可解析，失败侧可区分", async () => {
  setCustomHttpExecutor(async (opts) => {
    if (opts.url.includes("eastmoney")) {
      return {
        data: { data: { diff: { "0": { f12: "BK1036", f14: "半导体", f3: 1.5 }, "1": null } } },
        status: 200, statusText: "OK", headers: {}, config: opts.config,
      };
    }
    const p = new Array<string>(12).fill("0");
    p[1] = "NVIDIA";
    p[2] = "NVDA";
    p[5] = "2.0";
    p[8] = "30000";
    return { data: toArrayBuffer("v_s_usNVDA=\"" + p.join("~") + "\";"), status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const data = await fetchThemeComparison({ aShare: { mode: "direct" }, usStock: { mode: "direct" } });
    const row = data.rows.find((r) => r.id === "semiconductor");
    assert.strictEqual(row?.aShare?.change, 1.5);
    assert.strictEqual(row?.us?.change, 2.0);
    assert.strictEqual(data.failedSides, undefined);
  } finally {
    setCustomHttpExecutor(undefined);
  }
  setCustomHttpExecutor(async (opts) => {
    if (opts.url.includes("eastmoney")) throw new Error("board down");
    const p = new Array<string>(12).fill("0");
    p[1] = "NVIDIA";
    p[2] = "NVDA";
    p[5] = "2.0";
    p[8] = "30000";
    return { data: toArrayBuffer("v_s_usNVDA=\"" + p.join("~") + "\";"), status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const data = await fetchThemeComparison({ aShare: { mode: "direct" }, usStock: { mode: "direct" } });
    assert.deepStrictEqual(data.failedSides, ["aShare"]);
    assert.ok(data.errors?.aShare);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("ipo - 分页拉取、坏元素跳过、price 占位不入账", async () => {
  const target = "2026-12-29";
  const page1: unknown[] = [];
  for (let i = 0; i < 49; i++) {
    page1.push({ SECURITY_CODE: "6000" + String(10 + i), SECURITY_NAME: "Old" + i, APPLY_DATE: "2026-12-30", ISSUE_PRICE: 10 });
  }
  page1.push({ SECURITY_CODE: "601001", SECURITY_NAME: "TargetA", APPLY_DATE: target, ISSUE_PRICE: 12 });
  setCustomHttpExecutor(async (opts) => {
    const data = opts.url.includes("pageNumber=2")
      ? [
          { SECURITY_CODE: "601002", SECURITY_NAME: "TargetB", APPLY_DATE: target, ISSUE_PRICE: "-" },
          null,
          { SECURITY_CODE: "", SECURITY_NAME: "", APPLY_DATE: target },
          { SECURITY_CODE: "601001", SECURITY_NAME: "TargetA", APPLY_DATE: target, ISSUE_PRICE: 12 },
        ]
      : page1;
    return { data: { result: { data } }, status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const items = await fetchAShareIpos(target, { mode: "direct" });
    assert.deepStrictEqual(items.map((i) => i.code), ["601001", "601002"]);
    assert.strictEqual(items[1]?.price, undefined);
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("ipo - 三项全关不抓取，手动 forceRefresh 绕过当日缓存", async () => {
  resetIpoCache();
  let calls = 0;
  setCustomHttpExecutor(async (opts) => {
    calls++;
    return { data: { result: { data: [] } }, status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const off = await fetchTodayIposWithStatus(
      { includeAShare: false, includeConvertibleBond: false, includeHkShare: false },
      new Date("2026-12-29T02:00:00Z")
    );
    assert.deepStrictEqual(off, { items: [], fetchFailed: false });
    assert.strictEqual(calls, 0, "全关不得抓取");
    setCachedIpoForTesting(
      [{ type: "A_SHARE", code: "601001", name: "Cached", applyDate: "2026-12-29" }],
      "2026-12-29"
    );
    const forced = await fetchTodayIposWithStatus(
      { includeAShare: true, includeConvertibleBond: true, includeHkShare: true },
      new Date("2026-12-29T02:00:00Z"),
      true
    );
    assert.ok(calls > 0, "forceRefresh 必须绕过缓存重新抓取");
    assert.strictEqual(forced.items.length, 0);
  } finally {
    setCustomHttpExecutor(undefined);
    resetIpoCache();
  }
});

void test("search - 缓存键含网络配置、错误可区分且不缓存、结果去重", async () => {
  resetSearchCacheForTesting();
  const dup = parseSmartboxResponse("v_hint=\"sh~600519~Moutai~gzmt~GP-A^sh~600519~Moutai~gzmt~GP-A\";");
  assert.strictEqual(dup.length, 1, "重复结果必须去重");
  let calls = 0;
  setCustomHttpExecutor(async (opts) => {
    calls++;
    return { data: "v_hint=\"sh~600519~Moutai~gzmt~GP-A\";", status: 200, statusText: "OK", headers: {}, config: opts.config };
  });
  try {
    const direct = await searchSymbolsWithStatus("600519", { mode: "direct" });
    assert.strictEqual(direct.items.length, 1);
    assert.strictEqual(direct.error, undefined);
    await searchSymbolsWithStatus("600519", { mode: "direct" });
    assert.strictEqual(calls, 1, "同配置命中缓存");
    await searchSymbolsWithStatus("600519", { mode: "proxy", proxyUrl: "http://127.0.0.1:7890" });
    assert.strictEqual(calls, 2, "切换网络出口不得命中旧缓存");
  } finally {
    setCustomHttpExecutor(undefined);
  }
  resetSearchCacheForTesting();
  calls = 0;
  setCustomHttpExecutor(async () => {
    calls++;
    throw new Error("search down");
  });
  try {
    const failed = await searchSymbolsWithStatus("600519", { mode: "direct" });
    assert.deepStrictEqual(failed.items, []);
    assert.ok(failed.error?.includes("search down"), "错误必须与无结果可区分");
    await searchSymbolsWithStatus("600519", { mode: "direct" });
    assert.strictEqual(calls, 2, "错误不得写缓存");
  } finally {
    setCustomHttpExecutor(undefined);
    resetSearchCacheForTesting();
  }
});

void test("集成 - 未知计价加密标的不冒充 USDT 且不入持仓账", () => {
  assert.strictEqual(resolveQuoteCurrency({ type: "CRYPTO" }), undefined);
  assert.strictEqual(resolveQuoteCurrency({ currency: "BTC", type: "CRYPTO" }), "BTC");
  assert.strictEqual(currencyPrefix(undefined), "");
  assert.strictEqual(currencySuffix(undefined), "");
  const cache = new Map([
    ["ethbnb", { id: "ETHBNB", name: "ETH/BNB", symbol: "ETHBNB", type: "CRYPTO" as const, price: 20, changePercent: 1 }],
    ["btcusdt", { id: "BTCUSDT", name: "BTC/USDT", symbol: "BTCUSDT", type: "CRYPTO" as const, price: 100000, changePercent: 1, currency: "USDT" as const }],
  ]);
  const quotes = extractHoldingQuotes(
    { "加密货币": [
      { symbol: "ETHBNB", type: "CRYPTO", cost: 18, shares: 2 },
      { symbol: "BTCUSDT", type: "CRYPTO", cost: 90000, shares: 1 },
    ] },
    cache
  );
  assert.strictEqual(quotes.length, 1, "未知计价持仓不得入账");
  assert.strictEqual(quotes[0]?.currency, "USDT");
});

void test("集成 - 港股代码前导零归一与超 5 位保留", () => {
  const svc = new HKStockService();
  assert.strictEqual(svc.normalizeCode("hk000700"), "hk00700");
  assert.strictEqual(svc.normalizeCode("000700"), "hk00700");
  assert.strictEqual(svc.normalizeCode("hk123456"), "hk123456");
  assert.strictEqual(svc.normalizeCode("700"), "hk00700");
  assert.strictEqual(svc.normalizeCode("hkHSI"), "hkHSI");
});

void test("集成 - Smartbox 指数/债券提示如实区分且去重", () => {
  const res = parseSmartboxResponse(
    'v_hint="sh~000001~上证指数~szzs~ZS^sh~113001~示例转债~slzz~ZQ^sh~000001~上证指数~szzs~ZS^hk~HSI~恒生指数~hszs~ZS";'
  );
  assert.strictEqual(res.length, 3, "重复条目应去重");
  assert.ok(res.find((r) => r.symbol === "sh000001")?.hint.includes("指数"));
  assert.ok(res.find((r) => r.symbol === "sh113001")?.hint.includes("债券"));
  assert.ok(res.find((r) => r.symbol === "hkHSI")?.hint.includes("港股指数"));
});
