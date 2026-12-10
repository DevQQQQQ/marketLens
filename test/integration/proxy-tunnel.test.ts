// test/integration/proxy-tunnel.test.ts
// 真实 socket 集成：HTTPS over HTTP Proxy 必须真正经 CONNECT 隧道出网，且隧道异常不得击穿宿主。
//
// 这三个缺陷都无法被内存桩发现，因为它们只发生在真实 socket 行为里：
//   1. `agent: false` 让 Node 忽略 createConnection，隧道被丢弃 → 实际从本机 IP 直连目标站；
//   2. 响应流被对端 FIN 截断时 Promise 永不 settle → 调度器 isRefreshing 永久卡死；
//   3. 隧道 socket 无 error 监听 → 对端 RST 抛未捕获异常，击穿扩展宿主进程。
//
// 判定手法（不依赖 TLS 证书 / openssl）：
//   - 目标主机用 RFC 2606 保证不可解析的 `*.invalid`：直连必然 ENOTFOUND，
//     只有经代理隧道才能真正抵达我们自己的监听端口。
//   - 目标端是裸 TCP 监听，只记录首字节。TLS ClientHello 首字节恒为 0x16，
//     明文 HTTP 以 0x47('G') 开头 —— 据此同时验证「走了隧道」与「做了 TLS 握手」。
import assert from "node:assert";
import test from "node:test";
import http from "node:http";
import net from "node:net";

import { smartNetworkGet, setCustomHttpExecutor, resetProxyCache } from "../../src/services/network.ts";

/** 裸 TCP 监听：只记录连接数与首字节，从不回包（让 TLS 握手停在那里即可） */
async function startByteTrap(): Promise<{
  port: number;
  connections: () => number;
  firstByte: () => number | undefined;
  close: () => Promise<void>;
}> {
  let connections = 0;
  let firstByte: number | undefined;
  const server = net.createServer((sock) => {
    connections++;
    sock.once("data", (buf: Buffer) => {
      if (firstByte === undefined && buf.length > 0) firstByte = buf[0];
    });
    sock.on("error", () => { /* 客户端主动断开属正常 */ });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    connections: () => connections,
    firstByte: () => firstByte,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * 最小 CONNECT 代理：无视客户端请求的 host，一律把隧道直通到固定端口。
 * 这样即使 URL 主机是不可解析的 `*.invalid`，隧道也能落到本地 trap 上。
 */
async function startConnectProxy(targetPort: number): Promise<{
  port: number;
  connects: () => number;
  lastPath: () => string | undefined;
  close: () => Promise<void>;
}> {
  let connects = 0;
  let lastPath: string | undefined;
  const server = http.createServer((_req, res) => res.end());
  server.on("connect", (req, clientSock, head) => {
    connects++;
    lastPath = req.url;
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    upstream.on("error", () => clientSock.destroy());
    clientSock.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    connects: () => connects,
    lastPath: () => lastPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** 占用后立即释放一个端口，得到一个「确定无人监听」的端口号 */
async function reserveClosedPort(): Promise<number> {
  return await new Promise<number>((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** getSystemProxyUrl 依次读取的代理环境变量 key（保持与 proxyUrl.ts 一致） */
const SYSTEM_PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

/**
 * 向进程注入确定性的系统代理环境变量，令「第二优先级是否改道系统代理」在任意宿主上可复现：
 * 无环境代理的干净 CI 上若缺隐私守卫，第二优先级读不到 env 会静默跳过 → 假绿；
 * 这里强制注入一个可观测的存活代理，缺失守卫时请求会经它隧道落回 trap，令断言由 0 变 1 变红。
 */
function installSystemProxyEnv(url: string): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of SYSTEM_PROXY_ENV_KEYS) {
    saved[key] = process.env[key];
    process.env[key] = url;
  }
  return saved;
}

/** 恢复注入前的系统代理环境变量（undefined 表示原本不存在，需删除而非赋空串） */
function restoreSystemProxyEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

void test("integration - HTTPS 经代理必须走 CONNECT 隧道且完成 TLS 握手（回归 agent:false）", async () => {
  const trap = await startByteTrap();
  const proxy = await startConnectProxy(trap.port);
  try {
    setCustomHttpExecutor(undefined);
    resetProxyCache();

    // 主机名不可解析：若实现丢弃隧道改为直连，必然 ENOTFOUND 且 trap 收不到任何连接。
    // 请求最终会失败（trap 不回包，TLS 握手无法完成），我们只关心它「怎么失败的」。
    await assert.rejects(
      async () => {
        await smartNetworkGet(
          `https://ml-proxy-probe.invalid:443/quote`,
          { mode: "proxy", proxyUrl: `http://127.0.0.1:${proxy.port}` },
          { timeout: 3000 }
        );
      },
      (err: unknown) => {
        const msg = String((err as Error)?.message ?? err);
        assert.ok(
          !/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg),
          `必须经隧道抵达本地 trap，而非直连解析失败：${msg}`
        );
        return true;
      }
    );

    assert.strictEqual(proxy.connects(), 1, "必须且只应建立一次 CONNECT 隧道");
    assert.strictEqual(
      proxy.lastPath(),
      "ml-proxy-probe.invalid:443",
      "CONNECT 请求行必须携带目标 host:port"
    );
    assert.strictEqual(trap.connections(), 1, "隧道必须真正落到目标端（0 表示隧道被丢弃）");
    assert.strictEqual(
      trap.firstByte(),
      0x16,
      `目标端首字节必须是 TLS ClientHello(0x16)；若为 0x47('G') 说明明文 HTTP 漏进了隧道`
    );
  } finally {
    setCustomHttpExecutor(undefined);
    await proxy.close();
    await trap.close();
  }
});

void test("integration - 代理不可达时 HTTPS 请求必须失败，绝不静默直连或改道系统代理", async () => {
  // trap 监听在可解析的 127.0.0.1 上：若实现丢弃隧道改直连，请求会真的打到 trap。
  const trap = await startByteTrap();
  const deadProxyPort = await reserveClosedPort();
  // 注入一个可观测的存活系统代理，让「显式自定义代理不可达时绝不改道系统代理」的隐私红线
  // 在无环境代理的干净 CI 上也能被确定性验证（见 R2026-12-P1-阻断 / R2026-12-P2-6）。
  const sysProxy = await startConnectProxy(trap.port);
  const savedEnv = installSystemProxyEnv(`http://127.0.0.1:${sysProxy.port}`);
  try {
    setCustomHttpExecutor(undefined);
    resetProxyCache();

    await assert.rejects(
      async () => {
        await smartNetworkGet(
          `https://127.0.0.1:${trap.port}/quote`,
          { mode: "proxy", proxyUrl: `http://127.0.0.1:${deadProxyPort}` },
          { timeout: 2000 }
        );
      },
      (err: unknown) => {
        assert.ok(err instanceof Error);
        return true;
      },
      "代理不可达时必须失败，绝不能静默降级为直连目标站"
    );

    assert.strictEqual(
      trap.connections(),
      0,
      "代理不可达时目标端不得收到任何连接（非 0 即证明发生了直连或系统代理泄漏）"
    );
    assert.strictEqual(
      sysProxy.connects(),
      0,
      "显式自定义代理不可达时，绝不静默改道到系统环境变量代理（隐私红线）"
    );
  } finally {
    restoreSystemProxyEnv(savedEnv);
    setCustomHttpExecutor(undefined);
    await sysProxy.close();
    await trap.close();
  }
});

void test("integration - 响应流被对端截断时 Promise 必须 reject 而非永久挂起", async () => {
  const server = http.createServer((_req, res) => {
    // 声明 1000 字节却只写 11 字节后直接 FIN：触发 res 的 aborted，
    // 而非 req 的 error —— 旧实现没有 res 侧监听，Promise 永不 settle。
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
    res.write('{"partial":');
    res.socket?.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    setCustomHttpExecutor(undefined);
    const outcome = await Promise.race([
      smartNetworkGet(`http://127.0.0.1:${port}/truncated`, { mode: "direct" }).then(
        () => "resolved" as const,
        () => "rejected" as const
      ),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 3000)),
    ]);
    assert.strictEqual(
      outcome,
      "rejected",
      "响应流被截断必须收敛为 reject；若为 hung 则调度器 isRefreshing 会永久卡死"
    );
  } finally {
    setCustomHttpExecutor(undefined);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test("integration - 隧道 socket 被对端 RST 时不得抛出未捕获异常", async () => {
  // 代理在 CONNECT 200 之后立刻 RST 掉隧道 socket，
  // 复现「socket 无 error 监听 → uncaughtException 击穿宿主」的路径。
  const proxy = http.createServer((_req, res) => res.end());
  proxy.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    setImmediate(() => {
      try {
        const raw = socket as unknown as { resetAndDestroy?: () => void };
        if (typeof raw.resetAndDestroy === "function") raw.resetAndDestroy();
        else socket.destroy();
      } catch {
        /* ignore */
      }
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const addr = proxy.address();
  const proxyPort = typeof addr === "object" && addr ? addr.port : 0;

  const uncaught: string[] = [];
  const onUncaught = (err: Error) => uncaught.push(err.message);
  process.on("uncaughtException", onUncaught);

  try {
    setCustomHttpExecutor(undefined);
    resetProxyCache();
    await assert.rejects(async () => {
      await smartNetworkGet(
        `https://ml-proxy-probe.invalid:443/quote`,
        { mode: "proxy", proxyUrl: `http://127.0.0.1:${proxyPort}` },
        { timeout: 2000 }
      );
    });
    // 给 RST 一点时间浮出
    await new Promise((r) => setTimeout(r, 200));
    assert.deepStrictEqual(
      uncaught,
      [],
      "隧道 socket 的 ECONNRESET 必须被收敛到 Promise，不得成为未捕获异常"
    );
  } finally {
    process.off("uncaughtException", onUncaught);
    setCustomHttpExecutor(undefined);
    proxy.closeAllConnections?.();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));  }
});
