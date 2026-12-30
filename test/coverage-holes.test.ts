// test/coverage-holes.test.ts
// L-6 覆盖率补洞：network 端口探活（testLocalPort/detectAvailablePort）、HTTP-over-proxy 认证、
// CONNECT 隧道失败路径、watchlistOps promptForSymbol 防抖网络联想、settingsHtml 全字段双向渲染。
import assert from "node:assert";
import test from "node:test";
import http from "node:http";
import type { Duplex } from "node:stream";
import * as vscode from "vscode";

import {
  testLocalPort,
  detectAvailablePort,
  resetProxyCache,
  smartNetworkGet,
  setCustomHttpExecutor,
  COMMON_PROXY_PORTS,
} from "../src/services/network.ts";
import { WatchlistOps } from "../src/watchlistOps.ts";
import { getSettingsWebviewHtml } from "../src/ui/settingsHtml.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

function snapshotAndClearProxyEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const k of PROXY_ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  return saved;
}

function restoreProxyEnv(saved: Record<string, string | undefined>): void {
  for (const k of PROXY_ENV_KEYS) {
    if (saved[k] !== undefined) process.env[k] = saved[k];
    else delete process.env[k];
  }
}

function startServer(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

void test("testLocalPort - CONNECT 200/407 判活，普通 HTTP 服务与 5xx/超时判死", async () => {
  let code = 200;
  let hang = false;
  // 普通 HTTP 请求一律回 200：严格探活不得把任意本地 HTTP 服务认作代理（审计 P3）
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("x");
  });
  const connectSockets = new Set<Duplex>();
  server.on("connect", (_req, socket) => {
    connectSockets.add(socket);
    socket.on("close", () => connectSockets.delete(socket));
    if (hang) return; // 挂起不响应，触发 PORT_PROBE_TIMEOUT_MS 超时分支
    socket.write(`HTTP/1.1 ${code} X\r\n\r\n`);
    socket.end();
  });
  const port = await startServer(server);
  try {
    assert.strictEqual(await testLocalPort(port), true, "CONNECT 200 必须判活");
    code = 407;
    assert.strictEqual(await testLocalPort(port), true, "CONNECT 407（代理要求认证）必须判活");
    code = 500;
    assert.strictEqual(await testLocalPort(port), false, "CONNECT 500 必须判死（普通 HTTP 200 不得冒充代理）");
    hang = true;
    assert.strictEqual(await testLocalPort(port), false, "无响应必须在探测超时后返回 false");
  } finally {
    // CONNECT 隧道 socket 已从 HTTP server 脱离，closeAllConnections 关不掉挂起的那条
    for (const socket of connectSockets) socket.destroy();
    await stopServer(server);
  }
});

void test("detectAvailablePort - 系统代理命中、缓存复用与非本地代理跳过", async () => {
  const savedEnv = snapshotAndClearProxyEnv();
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  // 严格探活走 CONNECT：模拟真实代理对隧道请求回 200
  server.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.end();
  });
  const port = await startServer(server);
  try {
    resetProxyCache();
    process.env.https_proxy = `http://127.0.0.1:${port}`;
    const detected = await detectAvailablePort();
    assert.strictEqual(detected, port, "本地系统代理端口必须命中并缓存");

    const cached = await detectAvailablePort();
    assert.strictEqual(cached, port, "二次调用必须走 cachedWorkingPort 缓存路径");

    resetProxyCache();
    process.env.https_proxy = "http://8.8.8.8:7890";
    const nonLocal = await detectAvailablePort();
    assert.ok(
      nonLocal === null || COMMON_PROXY_PORTS.includes(nonLocal),
      "非本地系统代理必须跳过，仅剩常见端口扫描（真机可能存在活跃代理，结果放宽）"
    );

    delete process.env.https_proxy;
    resetProxyCache();
    const noSys = await detectAvailablePort();
    assert.ok(
      noSys === null || COMMON_PROXY_PORTS.includes(noSys),
      "无系统代理时直接扫描常见端口（结果取决于真机端口占用，放宽断言）"
    );
  } finally {
    await stopServer(server);
    restoreProxyEnv(savedEnv);
    resetProxyCache();
  }
});

void test("HTTP-over-proxy - Proxy-Authorization 头与完整 URL 路径透传", async () => {
  const savedEnv = snapshotAndClearProxyEnv();
  let seenAuth: string | undefined;
  let seenUrl: string | undefined;
  const proxyServer = http.createServer((req, res) => {
    seenAuth = req.headers["proxy-authorization"];
    seenUrl = req.url;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"via":"proxy"}');
  });
  const port = await startServer(proxyServer);
  try {
    resetProxyCache();
    const res = await smartNetworkGet<{ via: string }>(
      "http://marketlens.local/ping",
      { mode: "proxy", proxyUrl: `http://probeUser:probePass@127.0.0.1:${port}` }
    );
    assert.deepStrictEqual(res.data, { via: "proxy" }, "HTTP 代理请求必须原样返回代理响应体");
    assert.strictEqual(
      seenAuth,
      `Basic ${Buffer.from("probeUser:probePass").toString("base64")}`,
      "本地代理认证必须以 Basic 头下发（§5.4 凭据仅限本地回环）"
    );
    assert.strictEqual(seenUrl, "http://marketlens.local/ping", "HTTP-over-proxy 必须以完整目标 URL 为请求路径");
  } finally {
    await stopServer(proxyServer);
    restoreProxyEnv(savedEnv);
    resetProxyCache();
  }
});

void test("CONNECT 隧道 - 非 200 拒绝必须携带 Basic 认证头并收敛为 reject", async () => {
  const savedEnv = snapshotAndClearProxyEnv();
  let connectAuth: string | undefined;
  const tunnelSockets: Duplex[] = [];
  const proxy = http.createServer((_req, res) => {
    res.writeHead(407);
    res.end();
  });
  proxy.on("connect", (req, socket) => {
    tunnelSockets.push(socket);
    connectAuth = req.headers["proxy-authorization"];
    socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    socket.destroy();
  });
  const port = await startServer(proxy);
  try {
    resetProxyCache();
    await assert.rejects(
      () =>
        smartNetworkGet(
          "https://marketlens.invalid/x",
          { mode: "proxy", proxyUrl: `http://u1:p1@127.0.0.1:${port}` },
          { timeout: 1500 }
        ),
      "CONNECT 非 200 必须最终 reject（.invalid 目标保证回退直连也失败）"
    );
    assert.strictEqual(
      connectAuth,
      `Basic ${Buffer.from("u1:p1").toString("base64")}`,
      "CONNECT 请求必须携带 Basic 代理认证头"
    );
  } finally {
    for (const s of tunnelSockets) s.destroy();
    await stopServer(proxy);
    restoreProxyEnv(savedEnv);
    resetProxyCache();
  }
});

void test("CONNECT 隧道 - 代理无响应必须触发隧道超时并收敛为 reject", async () => {
  const savedEnv = snapshotAndClearProxyEnv();
  const tunnelSockets: Duplex[] = [];
  const hangProxy = http.createServer((_req, res) => {
    res.writeHead(407);
    res.end();
  });
  hangProxy.on("connect", (_req, socket) => {
    // 故意不响应 CONNECT，触发隧道超时分支；socket 需跟踪，否则 server.close 永远等待
    tunnelSockets.push(socket);
  });
  const hangPort = await startServer(hangProxy);
  try {
    resetProxyCache();
    await assert.rejects(
      () =>
        smartNetworkGet(
          "https://marketlens.invalid/y",
          { mode: "proxy", proxyUrl: `http://127.0.0.1:${hangPort}` },
          { timeout: 400 }
        ),
      "CONNECT 无响应必须在超时后 reject"
    );
  } finally {
    for (const s of tunnelSockets) s.destroy();
    await stopServer(hangProxy);
    restoreProxyEnv(savedEnv);
    resetProxyCache();
  }
});

void test("CONNECT 隧道 - 代理端口连接拒绝必须收敛为 reject", async () => {
  const savedEnv = snapshotAndClearProxyEnv();
  try {
    resetProxyCache();
    await assert.rejects(
      () =>
        smartNetworkGet(
          "https://marketlens.invalid/z",
          { mode: "proxy", proxyUrl: "http://127.0.0.1:65533" },
          { timeout: 1200 }
        ),
      "代理端口连接拒绝必须收敛为 reject"
    );
  } finally {
    restoreProxyEnv(savedEnv);
    resetProxyCache();
  }
});

void test("promptForSymbol - 防抖网络联想：本地置顶、同码去重、图标分类与拼音细节（L-6）", async () => {
  const savedEnv = snapshotAndClearProxyEnv();
  const origCreate = vscode.window.createQuickPick;
  let captured: any;
  (vscode.window as any).createQuickPick = () => {
    const qp = (origCreate as any)();
    qp.show = () => {
      /* 测试接管交互节奏，不自动推进 */
    };
    captured = qp;
    return qp;
  };
  setCustomHttpExecutor((opts) => ({
    data: 'v_hint="sh~600519~贵州茅台~gzmt~GP^hk~00700~腾讯控股~txkg~GP^us~aapl.oq~Apple~apple~GP^sz~159915~创业板ETF~cybetf~ETF"',
    status: 200,
    statusText: "OK",
    headers: {},
    config: opts.config,
  }));
  try {
    const ops = new WatchlistOps({ quoteCache: new Map(), rebuildTree: () => {} });
    const prompt = (ops as any).promptForSymbol() as Promise<unknown>;

    captured.value = "   ";
    captured._onDidChangeValue.fire("   ");
    assert.deepStrictEqual(captured.items, [], "空输入必须清空候选并复位 busy");

    // 逐字符输入触发防抖 clearTimeout 重置分支
    captured.value = "60051";
    captured._onDidChangeValue.fire("60051");
    captured.value = "600519";
    captured._onDidChangeValue.fire("600519");

    assert.ok(captured.items.length >= 1, "本地校验必须 0ms 给出直接添加候选");
    assert.ok(String(captured.items[0].label).includes("sh600519"), "本地候选必须是规范代码 sh600519");
    assert.strictEqual(captured.busy, true, "防抖窗口内必须处于 busy 状态");

    await sleep(450); // 250ms 防抖 + executor 同步返回

    const items = captured.items as any[];
    const labels = items.map((it) => String(it.label));
    assert.strictEqual(labels.length, 4, "去重后应为 本地置顶 + 港股 + 美股 + 场内基金 共 4 项");
    assert.ok(labels[0].includes("sh600519"), "同码远端候选必须被 isSameSymbol 去重，仅保留本地置顶");
    assert.ok(
      labels.some((l) => l.includes("$(globe)") && l.includes("hk00700")),
      "港股候选必须使用 globe 图标"
    );
    assert.ok(
      labels.some((l) => l.includes("$(organization)") && l.includes("AAPL")),
      "美股候选必须使用 organization 图标并剔除交易所后缀"
    );
    assert.ok(
      labels.some((l) => l.includes("$(credit-card)") && l.includes("sz159915")),
      "场内基金候选必须使用 credit-card 图标"
    );
    const hkItem = items.find((it) => String(it.label).includes("hk00700"));
    assert.ok(String(hkItem?.detail ?? "").includes("txkg"), "带拼音候选必须填充 detail");
    assert.strictEqual(captured.busy, false, "联想完成后必须复位 busy");

    captured._onDidHide.fire();
    assert.strictEqual(await prompt, undefined, "QuickPick 隐藏必须返回 undefined 结果");
  } finally {
    (vscode.window as any).createQuickPick = origCreate;
    setCustomHttpExecutor(undefined);
    restoreProxyEnv(savedEnv);
  }
});

void test("getSettingsWebviewHtml - 全字段反向数据与空默认数据双向渲染（L-6 分支补洞）", () => {
  const inverse = {
    autoRefresh: false,
    refreshInterval: 60000,
    maskMode: true,
    colorNeutral: true,
    colorScheme: "greenUpRedDown",
    statusBarEnabled: false,
    statusBarCompact: true,
    statusBarHoldingEnabled: false,
    statusBarHoldingInterval: 60,
    statusBarCarouselInterval: 60,
    statusBarInlineMax: 5,
    autoCollapseClosedGroups: false,
    proxyPort: 7890,
    proxyUrl: "http://127.0.0.1:7890",
    fundEnabled: false,
    fundStatusBar: false,
    fundStopOnMarketClosed: false,
    fundNetworkMode: "proxy",
    aShareEnabled: false,
    aShareStatusBar: false,
    aShareStopOnMarketClosed: false,
    aShareNetworkMode: "proxy",
    hkStockEnabled: false,
    hkStockStatusBar: false,
    hkStockStopOnMarketClosed: false,
    hkStockNetworkMode: "proxy",
    usStockEnabled: false,
    usStockStatusBar: false,
    usStockStopOnMarketClosed: false,
    usStockNetworkMode: "proxy",
    binanceEnabled: false,
    binanceStatusBar: false,
    binanceNetworkMode: "direct",
    alphaEnabled: false,
    alphaStatusBar: false,
    alphaNetworkMode: "direct",
    alerts: { sh600519: { upper: 9 } },
    alertNotificationMode: "both",
    alertCooldownMinutes: 0,
    autoVolatilityAlert: false,
    ipoReminderEnabled: false,
    ipoReminderIncludeAShare: false,
    ipoReminderIncludeConvertibleBond: false,
    ipoReminderIncludeHkShare: false,
    portfolioBaseCurrency: "USD",
    portfolioSidebarSummaryEnabled: false,
    watchlist: { A股: [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }] },
  };

  const htmlInverse = getSettingsWebviewHtml("nonceA", "1.4.6", "https://file.vscode", inverse as any);
  const htmlDefault = getSettingsWebviewHtml("nonceB", "1.4.6");
  // inverse 含 maskMode: true，属脱敏态：watchlist/alerts/真实代理端口按最小数据
  // 契约不得下发；同一份数据关掉 maskMode 后才应完整渲染，两侧都要断言。
  const htmlUnmasked = getSettingsWebviewHtml("nonceC", "1.4.6", "https://file.vscode", { ...inverse, maskMode: false } as any);

  assert.ok(htmlInverse.includes("<!DOCTYPE html"), "反向数据必须渲染出完整 HTML");
  assert.ok(htmlDefault.includes("<!DOCTYPE html"), "空数据必须渲染出完整 HTML");
  assert.ok(htmlInverse.includes("script-src 'nonce-nonceA'"), "反向数据 CSP nonce 必须注入");
  assert.ok(htmlDefault.includes("script-src 'nonce-nonceB'"), "默认数据 CSP nonce 必须注入");
  assert.ok(htmlUnmasked.includes('id="globalProxyPort" value="7890"'), "非脱敏反向数据 proxyPort 必须进入渲染结果");
  assert.ok(htmlInverse.includes('id="globalProxyPort" value="10808"'), "脱敏态 proxyPort 必须收敛为默认端口，不得下发真实代理端口");
  assert.ok(htmlDefault.includes("10808"), "默认数据必须回落默认代理端口 10808");
  assert.ok(!htmlInverse.includes("贵州茅台"), "maskMode 反向数据 watchlist 标的名不得进入 Webview 镜像（脱敏最小数据）");
  assert.ok(!htmlInverse.includes("sh600519"), "maskMode 反向数据 watchlist/alerts 标的代码不得进入 Webview 镜像");
  assert.ok(htmlUnmasked.includes("贵州茅台"), "非脱敏反向数据 watchlist 标的名必须进入渲染结果");
  assert.ok(htmlInverse.includes("greenUpRedDown"), "反向数据 colorScheme 必须进入渲染结果");
});
