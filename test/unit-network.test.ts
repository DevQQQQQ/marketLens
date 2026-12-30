// test/unit-network.test.ts
// 网络层核心调度、代理回退、端口探活、熔断守卫与响应安全契约测试。
import assert from "node:assert";
import test from "node:test";
import http from "node:http";
import zlib from "node:zlib";

import {
  resetProxyCache,
  smartNetworkGet,
  getCachedWorkingPort,
  testLocalPort,
  COMMON_PROXY_PORTS,
  setCustomHttpExecutor,
  getProxyStatus,
  getIsGatewayProxyActive,
  testGatewayTransparentProxy,
  parseProxy,
  decompressBufferIfNeeded,
} from "../src/services/network.ts";
import { DEFAULT_PROXY_PORT, DEFAULT_PROXY_URL } from "../src/utils/proxyUrl.ts";

void test("network 常量与本地端口探活接口基础契约", async () => {
  assert.strictEqual(DEFAULT_PROXY_PORT, 10808);
  assert.strictEqual(DEFAULT_PROXY_URL, "http://127.0.0.1:10808");
  assert.strictEqual(COMMON_PROXY_PORTS.includes(10808), true);
  // testLocalPort 探测未开放的端口应安全返回 false 而不崩溃
  const deadRes = await testLocalPort(65534);
  assert.strictEqual(deadRes, false);
});

void test("smartNetworkGet - 核心网络调度、直连模式、代理回退与熔断守卫", async () => {
  resetProxyCache();
  const originalEnv = { ...process.env };
  const cleanProxyEnv = () => {
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
  };

  try {
    cleanProxyEnv();
    // 1. 直连模式：显式声明 proxy: false
    let interceptedConfig: any = null;
    let interceptedIsDirect: boolean = false;
    setCustomHttpExecutor(async (opts) => {
      interceptedConfig = opts.config;
      interceptedIsDirect = opts.isDirect;
      return { data: { status: "ok" }, status: 200, statusText: "OK", headers: {}, config: opts.config };
    });

    const resDirect = await smartNetworkGet<Record<string, string>>("http://example.com/api", { mode: "direct" });
    assert.strictEqual(resDirect.data.status, "ok");
    assert.strictEqual(interceptedIsDirect, true, "直连模式必须显式走直连");
    assert.strictEqual(interceptedConfig.proxy, false, "直连模式必须显式设置 proxy: false");

    // 2. 代理模式：目标代理请求成功并更新 cachedWorkingPort
    setCustomHttpExecutor(async (opts) => {
      interceptedConfig = opts.config;
      return { data: { price: "50000" }, status: 200, statusText: "OK", headers: {}, config: opts.config };
    });

    const resProxy = await smartNetworkGet<Record<string, string>>("http://example.com/quote", {
      mode: "proxy",
      proxyUrl: "http://127.0.0.1:7890",
    });
    assert.strictEqual(resProxy.data.price, "50000");
    assert.strictEqual(interceptedConfig.proxy.port, 7890);
    assert.strictEqual(getCachedWorkingPort(), 7890, "请求成功后必须缓存工作端口");

    // 3. 远端服务器返回原生 HTTP 响应（如 400 Bad Request）时必须保留异常且不进入探测
    setCustomHttpExecutor(async () => {
      const err: any = new Error("Request failed with status code 400");
      err.response = { status: 400, data: { msg: "Invalid symbol" } };
      throw err;
    });

    await assert.rejects(
      async () => {
        await smartNetworkGet("http://example.com/bad", { mode: "proxy", proxyUrl: "http://127.0.0.1:7890" });
      },
      (err: any) => {
        return err.response?.status === 400;
      },
      "业务 HTTP 响应异常必须直接抛出保留 response"
    );

    // 4. 目标端口不可达，但系统环境变量代理可达时的自适应降级
    resetProxyCache();
    cleanProxyEnv();
    process.env.HTTP_PROXY = "http://127.0.0.1:7897";

    setCustomHttpExecutor(async (opts) => {
      if (opts.config.proxy && typeof opts.config.proxy === "object" && opts.config.proxy.port === 10808) {
        throw new Error("connect ECONNREFUSED 127.0.0.1:10808");
      }
      if (opts.config.proxy && typeof opts.config.proxy === "object" && opts.config.proxy.port === 7897) {
        return { data: { fallback: "sys-proxy" }, status: 200, statusText: "OK", headers: {}, config: opts.config };
      }
      throw new Error("unexpected port");
    });

    const resSys = await smartNetworkGet<Record<string, string>>("http://example.com/test", {
      mode: "proxy",
      proxyUrl: "http://127.0.0.1:10808",
    });
    assert.strictEqual(resSys.data.fallback, "sys-proxy");
    assert.strictEqual(getCachedWorkingPort(), 7897, "自适应切换后必须更新工作端口为系统代理端口");

    // 清理环境变量
    cleanProxyEnv();

    // 5. 所有端口不可达时触发熔断冷却并阻止重试
    resetProxyCache();
    setCustomHttpExecutor(async () => {
      throw new Error("connect ECONNREFUSED");
    });

    await assert.rejects(
      async () => {
        await smartNetworkGet("http://example.com/dead", {
          mode: "proxy",
          proxyUrl: "http://127.0.0.1:9999",
        });
      },
      /\[MarketLens\] 代理连接失败。已阻止直连。/,
      "所有端口失败必须阻止直连"
    );

    // 显式自定义代理失败不得写全局冷却熔断误伤其他代理：再次请求仍走同一通用拒绝
    await assert.rejects(
      async () => {
        await smartNetworkGet("http://example.com/dead2", {
          mode: "proxy",
          proxyUrl: "http://127.0.0.1:9999",
        });
      },
      /\[MarketLens\] 代理连接失败。已阻止直连。/,
      "显式自定义代理失败后再次请求必须仍为通用拒绝，不得被全局冷却拦截"
    );
    assert.strictEqual(getProxyStatus().inCooldown, false, "显式自定义代理失败不得进入全局冷却");

    // 6. Gzip 压缩响应与重定向能力回归
    setCustomHttpExecutor(async (opts) => {
      return {
        data: { gzipSuccess: true },
        status: 200,
        statusText: "OK",
        headers: { "content-encoding": "gzip" },
        config: opts.config,
      };
    });
    const resGzip = await smartNetworkGet<{ gzipSuccess: boolean }>("http://example.com/gzip", { mode: "direct" });
    assert.strictEqual(resGzip.data.gzipSuccess, true, "Gzip 响应解析成功");

    // 重置后解除冷却
    resetProxyCache();
    assert.strictEqual(getCachedWorkingPort(), undefined);
  } finally {
    setCustomHttpExecutor(undefined);
    resetProxyCache();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  }
});

void test("smartNetworkGet - 软路由网关透明代理自适应识别、直连出海与环境切换熔断", async () => {
  resetProxyCache();
  const originalEnv = { ...process.env };
  const cleanProxyEnv = () => {
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
  };

  try {
    cleanProxyEnv();

    // 1. 本地无代理端口，软路由网关探活成功时自适应直连
    let probeHitCount = 0;
    let directHitCount = 0;
    let proxyAttemptCount = 0;
    setCustomHttpExecutor(async (opts) => {
      // 模拟所有本地代理端口连接拒绝
      if (opts.config.proxy && typeof opts.config.proxy === "object") {
        proxyAttemptCount++;
        throw new Error("connect ECONNREFUSED 127.0.0.1:" + opts.config.proxy.port);
      }
      // 模拟软路由网关对 cp.cloudflare.com 的透明代理放行
      if (opts.url.includes("cp.cloudflare.com/generate_204")) {
        probeHitCount++;
        return { data: "", status: 204, statusText: "No Content", headers: {}, config: opts.config };
      }
      // 业务请求直连成功
      if (opts.isDirect) {
        directHitCount++;
        return { data: { symbol: "BTCUSDT", price: "90000" }, status: 200, statusText: "OK", headers: {}, config: opts.config };
      }
      throw new Error("unexpected request: " + opts.url);
    });

    const resGateway = await smartNetworkGet<Record<string, string>>("https://data-api.binance.vision/api/v3/ticker/24hr", {
      mode: "proxy",
      proxyUrl: "http://127.0.0.1:10808",
    });

    assert.strictEqual(resGateway.data.symbol, "BTCUSDT");
    assert.strictEqual(getIsGatewayProxyActive(), true, "识别成功后必须标记网关代理激活");
    assert.strictEqual(getProxyStatus().isGatewayProxy, true, "ProxyStatus 必须暴露 isGatewayProxy 为 true");
    assert.strictEqual(getCachedWorkingPort(), undefined, "网关代理下不应占用本地端口缓存");
    assert.strictEqual(probeHitCount, 1, "应发起一次网关探活");
    assert.strictEqual(directHitCount, 1, "应发起一次直连业务请求");
    const initialProxyAttempts = proxyAttemptCount;
    assert.ok(initialProxyAttempts > 0, "首轮应尝试过代理端口");
    assert.strictEqual(await testGatewayTransparentProxy(), true, "独立网关探活接口必须返回 true");

    // 2. 状态保持：在网关激活状态下，下一次轮询直接走直连，0 开销复用（绝不应再尝试任何本地代理端口）
    const resGateway2 = await smartNetworkGet<Record<string, string>>("https://data-api.binance.vision/api/v3/ticker/24hr", {
      mode: "proxy",
      proxyUrl: "http://127.0.0.1:10808",
    });
    assert.strictEqual(resGateway2.data.symbol, "BTCUSDT");
    assert.strictEqual(directHitCount, 2, "第二次请求应直接复用直连");
    assert.strictEqual(probeHitCount, 1, "状态保持期间无需重复探活");
    assert.strictEqual(proxyAttemptCount, initialProxyAttempts, "状态保持期间应直接命中直连通道，绝不应再次产生代理连接拒绝重试");

    // 3. 环境切换：离开软路由环境（直连网络中断，网关探活亦失败）
    // 模拟离开软路由：直连报错且网关探活也失败（此处不用参数，故使用 _opts）
    setCustomHttpExecutor(async (_opts) => {
      throw new Error("connect ETIMEDOUT (network switch)");
    });

    await assert.rejects(
      async () => {
        await smartNetworkGet("https://data-api.binance.vision/api/v3/ticker/24hr", {
          mode: "proxy",
          proxyUrl: "http://127.0.0.1:10808",
        });
      },
      /\[MarketLens\] 代理连接失败。已阻止直连。/,
      "离开软路由且无本地代理时必须立刻熔断阻断直连以保护隐私"
    );

    assert.strictEqual(getIsGatewayProxyActive(), false, "断开后网关激活态必须重置为 false");
    assert.strictEqual(getProxyStatus().inCooldown, true, "断开后必须进入熔断冷却状态");

    // 4. 用户重新开启本地代理客户端（如开启了 Clash Verge 7890 端口）
    resetProxyCache(); // 模拟用户手动刷新或等待冷却后恢复
    setCustomHttpExecutor(async (opts) => {
      if (opts.config.proxy && typeof opts.config.proxy === "object" && opts.config.proxy.port === 7890) {
        return { data: { symbol: "BTCUSDT", price: "91000" }, status: 200, statusText: "OK", headers: {}, config: opts.config };
      }
      throw new Error("connect ECONNREFUSED");
    });

    const resLocalProxy = await smartNetworkGet<Record<string, string>>("https://data-api.binance.vision/api/v3/ticker/24hr", {
      mode: "proxy",
      proxyUrl: "http://127.0.0.1:7890",
    });
    assert.strictEqual(resLocalProxy.data.price, "91000");
    assert.strictEqual(getProxyStatus().activePort, 7890, "本地代理恢复后必须优先走本地代理端口");
    assert.strictEqual(getProxyStatus().isGatewayProxy, false, "走本地代理时 isGatewayProxy 必须为 false");

  } finally {
    setCustomHttpExecutor(undefined);
    resetProxyCache();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  }
});

void test("network - 响应体超过 maxResponseBytes 时立即中断并拒绝，防止内存溢出", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("x".repeat(2048));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    await assert.rejects(
      () => smartNetworkGet(`http://127.0.0.1:${port}/big`, { mode: "direct" }, { maxResponseBytes: 512 }),
      /Response body exceeded maximum allowed size/
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test("network - responseType=text 原样返回文本，JSON 解析失败时回退为文本", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    if (req.url === "/json") {
      res.end('{"ok":true}');
    } else {
      res.end("not json at all");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const asText = await smartNetworkGet<string>(
      `http://127.0.0.1:${port}/text`,
      { mode: "direct" },
      { responseType: "text" }
    );
    assert.strictEqual(asText.data, "not json at all", "responseType=text 不得做 JSON 解析");

    const asJson = await smartNetworkGet<{ ok: boolean }>(
      `http://127.0.0.1:${port}/json`,
      { mode: "direct" }
    );
    assert.deepStrictEqual(asJson.data, { ok: true });

    // 默认 json 模式下遇到非 JSON 响应体必须回退为原始文本，而不是抛解析异常
    const fallback = await smartNetworkGet<unknown>(
      `http://127.0.0.1:${port}/fallback`,
      { mode: "direct" }
    );
    assert.strictEqual(fallback.data, "not json at all");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test("network - 3xx 重定向至非 http/https 协议时必须拒绝", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: "file:///etc/passwd" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    await assert.rejects(
      () => smartNetworkGet(`http://127.0.0.1:${port}/redir`, { mode: "direct" }),
      /Unsupported redirect protocol/
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ── decompressBufferIfNeeded: 三种解压格式 + 异常降级 catch ─────────────────────

void test("decompressBufferIfNeeded - gzip / x-gzip / deflate / br 四种格式透明解压", () => {
  const payload = Buffer.from('{"status":"ok","price":90000}');

  // gzip（小写）
  assert.deepStrictEqual(
    decompressBufferIfNeeded(zlib.gzipSync(payload), "gzip"),
    payload,
    "gzip 解压必须还原原始内容"
  );
  // x-gzip（某些代理返回的别名）
  assert.deepStrictEqual(
    decompressBufferIfNeeded(zlib.gzipSync(payload), "x-gzip"),
    payload,
    "x-gzip 别名必须与 gzip 同等处理"
  );
  // 大小写 + trim 容错
  assert.deepStrictEqual(
    decompressBufferIfNeeded(zlib.gzipSync(payload), " GZIP "),
    payload,
    "Content-Encoding 必须先 toLowerCase 再 trim"
  );
  // deflate
  assert.deepStrictEqual(
    decompressBufferIfNeeded(zlib.deflateSync(payload), "deflate"),
    payload,
    "deflate 解压必须还原原始内容"
  );
  // brotli
  assert.deepStrictEqual(
    decompressBufferIfNeeded(zlib.brotliCompressSync(payload), "br"),
    payload,
    "brotli 解压必须还原原始内容"
  );
});

void test("decompressBufferIfNeeded - 空 encoding / 空 buffer / 未知格式 边界不崩溃", () => {
  const buf = Buffer.from("hello");
  // 无 content-encoding header 时原样返回
  assert.strictEqual(decompressBufferIfNeeded(buf, undefined), buf);
  assert.strictEqual(decompressBufferIfNeeded(buf, ""), buf);
  // 空 buffer 时原样返回（不抛异常）
  assert.strictEqual(decompressBufferIfNeeded(Buffer.alloc(0), "gzip").length, 0);
  // 未知 encoding 不触发解压，原样返回原始 buffer（zlib 不会抛，但必须走到底部 return buffer）
  assert.strictEqual(
    decompressBufferIfNeeded(buf, "zstd"),
    buf,
    "未知压缩格式必须原样返回，不抛异常也不降级"
  );
});

void test("decompressBufferIfNeeded - 损坏报文必须抛错走重试路径，不得降级返回压缩字节（L-13）", () => {
  // 伪造一个看起来像 gzip 但实际损坏的 buffer，触发 zlib.gunzipSync 抛错
  const brokenGzip = Buffer.from([0x1f, 0x8b, 0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  assert.throws(
    () => decompressBufferIfNeeded(brokenGzip, "gzip"),
    "损坏的 gzip buffer 必须抛错，让调用方进入失败/重试路径而不是拿到乱码"
  );

  // 同样测试 deflate 损坏抛错
  const brokenDeflate = Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff]);
  assert.throws(
    () => decompressBufferIfNeeded(brokenDeflate, "deflate"),
    "损坏的 deflate buffer 必须抛错"
  );

  // brotli 损坏抛错
  const brokenBr = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]);
  assert.throws(
    () => decompressBufferIfNeeded(brokenBr, "br"),
    "损坏的 brotli buffer 必须抛错"
  );
});

// ── parseProxy: auth 对象设置 + 异常 fallback ────────────────────────────────────

void test("parseProxy - URL 含 username/password 时必须构造 auth 对象（仅限本地代理，远程明文认证被安全守卫拒绝）", () => {
  // 远程代理带 auth 被上层安全守卫拒绝（AGENTS.md §5.4 脱敏与隐私），
  // 只能用本地 loopback 代理测试 auth 解析路径
  const res = parseProxy("http://user%40domain:pass%20word@127.0.0.1:10808");
  assert.strictEqual(res.host, "127.0.0.1");
  assert.strictEqual(res.port, 10808);
  assert.strictEqual(res.protocol, "http");
  assert.ok(res.auth, "本地代理带认证信息的 URL 必须产出 auth 对象");
  assert.strictEqual(res.auth!.username, "user@domain", "username 必须正确 decodeURIComponent");
  assert.strictEqual(res.auth!.password, "pass word", "password 必须正确 decodeURIComponent");
});

void test("validateAndNormalizeProxyUrl - 远程 HTTP 代理带 auth 必须被安全守卫拒绝", async () => {
  // parseProxy 内部先走 validateAndNormalizeProxyUrl，
  // 远程 http:// 明文传输用户名密码会被拒绝（防中间人窃听）
  const { validateAndNormalizeProxyUrl } = await import("../src/services/network.ts");
  assert.throws(
    () => validateAndNormalizeProxyUrl("http://user:pass@remote.proxy:8080"),
    /远程 HTTP 代理不支持安全认证/,
    "远程 HTTP 代理明文 auth 必须被拒绝"
  );
});

void test("parseProxy - URL 不含认证信息时 auth 必须为 undefined", () => {
  const res = parseProxy("http://127.0.0.1:10808");
  assert.strictEqual(res.host, "127.0.0.1");
  assert.strictEqual(res.port, 10808);
  assert.strictEqual(res.protocol, "http");
  assert.strictEqual(res.auth, undefined);
});

void test("parseProxy - 空输入 fallback 默认本地代理，显式非法输入必须抛错不得静默改道", () => {
  // 该用例验证「无可用代理配置时回退默认本地代理」，必须隔离宿主环境变量与探测缓存：
  // validateAndNormalizeProxyUrl("") 会读取 HTTP(S)_PROXY/ALL_PROXY 与 cachedWorkingPort，
  // 开发者本机或 CI 若注入了代理环境变量，结果会随环境漂移（如 127.0.0.1:6783）。
  const proxyEnvKeys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of proxyEnvKeys) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  resetProxyCache();

  try {
    // 空串表示「未配置」，仍走缓存/系统/默认本地代理
    const res = parseProxy("");
    assert.strictEqual(res.host, "127.0.0.1", "parseProxy(\"\") 必须 fallback 到 127.0.0.1");
    assert.strictEqual(res.port, 10808, "parseProxy(\"\") 必须 fallback 到默认端口");
    assert.strictEqual(res.protocol, "http");
    assert.strictEqual(res.auth, undefined);
    // 显式非法代理必须明确抛错，绝不静默改道默认端口（审计 P1）
    for (const bad of ["not a url at all", "http://", "ftp://127.0.0.1:21", "http://127.0.0.1:99999"]) {
      assert.throws(() => parseProxy(bad), Error, `parseProxy(${JSON.stringify(bad)}) 必须抛错`);
    }
  } finally {
    for (const key of proxyEnvKeys) {
      const value = savedEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    resetProxyCache();
  }
});
