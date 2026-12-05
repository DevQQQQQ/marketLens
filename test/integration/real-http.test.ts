// test/integration/real-http.test.ts
// 真实跨模块集成：用 node:http 起本地行情服务，让产品代码路径（服务层解析 / 主源 failover /
// 统一网络出口的错误码映射）在真实 socket 上执行，而不是只在内存里替换执行结果。
import assert from "node:assert";
import test from "node:test";
import http from "node:http";
import {
  HttpError,
  setCustomHttpExecutor,
  smartNetworkGet,
  type RawHttpRequestOptions,
} from "../../src/services/network.ts";
import { AShareService } from "../../src/services/aShareService.ts";

// 腾讯 GBK 接口的 ASCII 兼容样例（字段数 ≥ MIN_TENCENT_FIELDS，价格 1800 / 涨幅 1.12）
const TENCENT_SAMPLE =
  'v_sh600519="1~Moutai~600519~1800.00~1780.00~1785.00~10000~5000~5000~1800.00~1~1800.00~1~1800.00~1~1800.00~1~1800.00~1~1801.00~1~1801.00~1~1801.00~1~1801.00~1~1801.00~1~~20261126150000~20.00~1.12~1810.00~1775.00~";';

// 新浪备用源样例（价格 1800 / 涨幅 1.12）
const SINA_SAMPLE =
  'var hq_str_sh600519="KweichowMoutai,1785.000,1780.000,1800.000,1810.000,1775.000,1800.000,1801.000,100000,180000000.000";';

interface Fixture {
  baseUrl: string;
  requests: Array<{ url: string | undefined; method: string | undefined }>;
  close: () => Promise<void>;
}

/** 启动本地真实 HTTP 服务，按 path 回放行情样本并记录收到的请求 */
async function startFixture(): Promise<Fixture> {
  const requests: Array<{ url: string | undefined; method: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, method: req.method });
    res.setHeader("Connection", "close");

    if (req.url === "/quote") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(TENCENT_SAMPLE);
      return;
    }
    if (req.url === "/sina") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(SINA_SAMPLE);
      return;
    }
    if (req.url?.startsWith("/error/")) {
      const status = Number(req.url.slice("/error/".length)) || 500;
      res.writeHead(status, { "Content-Type": "application/json", "X-Fixture": "real-http" });
      res.end(JSON.stringify({ message: "fixture error", status }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** 把产品拼出的远端行情 URL 转发到本地真实 HTTP 服务（真实 socket，非内存桩） */
async function forwardToFixture(opts: RawHttpRequestOptions, fixture: Fixture, path: string) {
  const res = await fetch(`${fixture.baseUrl}${path}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {
    data: buf as unknown,
    status: res.status,
    statusText: res.statusText,
    headers,
    config: opts.config,
  };
}

void test("integration - 真实 HTTP 非 2xx 必须构造 HttpError（对齐 AxiosError 契约）", async () => {
  const fixture = await startFixture();
  try {
    // 关键：不注入执行器，才会走到 executeNativeGet 的真实「状态码 → HttpError」分支
    setCustomHttpExecutor(undefined);

    await assert.rejects(
      async () => {
        await smartNetworkGet(`${fixture.baseUrl}/error/429`, { mode: "direct" });
      },
      (err: unknown) => {
        assert.ok(err instanceof HttpError, `期望 HttpError，实际：${(err as Error)?.constructor?.name}`);
        const httpErr = err as HttpError;
        assert.strictEqual(httpErr.status, 429);
        assert.strictEqual(httpErr.name, "HttpError");
        assert.strictEqual(httpErr.message, "Request failed with status code 429");
        assert.strictEqual(httpErr.response.status, 429);
        assert.strictEqual(httpErr.response.statusText, "Too Many Requests");
        assert.deepStrictEqual(httpErr.response.data, { message: "fixture error", status: 429 });
        assert.ok(
          Object.values(httpErr.response.headers).includes("real-http"),
          "真实响应头必须保留在 HttpError.response.headers"
        );
        return true;
      },
      "真实 HTTP 429 必须以 HttpError 形式抛出"
    );

    assert.ok(fixture.requests.some((r) => r.url === "/error/429"), "本地 server 必须真实收到请求");
  } finally {
    setCustomHttpExecutor(undefined);
    await fixture.close();
  }
});

void test("integration - 服务层经真实 socket 拉取并解析腾讯行情", async () => {
  const fixture = await startFixture();
  try {
    setCustomHttpExecutor(async (opts) => forwardToFixture(opts, fixture, "/quote"));

    const svc = new AShareService();
    const result = await svc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });

    assert.strictEqual(result.hadError, false);
    assert.strictEqual(result.quotes.length, 1);
    assert.strictEqual(result.quotes[0]?.price, 1800, "真实 HTTP 报文必须解析出正确价格");
    assert.strictEqual(result.quotes[0]?.changePercent, 1.12);
    assert.ok(fixture.requests.some((r) => r.url === "/quote"), "本地 server 必须真实收到行情请求");
  } finally {
    setCustomHttpExecutor(undefined);
    await fixture.close();
  }
});

void test("integration - 腾讯主源失败后经真实 socket 切换新浪备用源", async () => {
  const fixture = await startFixture();
  try {
    setCustomHttpExecutor(async (opts) => {
      if (opts.url.includes("qt.gtimg.cn")) {
        throw new Error("primary unreachable");
      }
      if (opts.url.includes("hq.sinajs.cn")) {
        return await forwardToFixture(opts, fixture, "/sina");
      }
      throw new Error(`unexpected request url: ${opts.url}`);
    });

    const svc = new AShareService();

    // 第 1 次：主源失败 + 重试均失败，尚未达到连续失败阈值
    const first = await svc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(first.hadError, true, "单次故障尚未达到 Failover 阈值");

    // 第 2 次：连续失败触发切换，新浪经真实 socket 返回报文
    const second = await svc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(second.hadError, false, "连续失败后应切新浪并恢复");
    assert.strictEqual(second.quotes.length, 1);
    assert.strictEqual(second.quotes[0]?.price, 1800);
    assert.ok(fixture.requests.some((r) => r.url === "/sina"), "新浪备用源必须真实请求本地 server");
  } finally {
    setCustomHttpExecutor(undefined);
    await fixture.close();
  }
});
