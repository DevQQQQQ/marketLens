// src/services/network.ts
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as tls from "tls";
import * as zlib from "zlib";
import { URL } from "url";
import { logger, scrubForLog } from "../utils/logger.ts";
import {
  DEFAULT_PROXY_PORT,
  DEFAULT_PROXY_URL,
  getSystemProxyUrl,
  normalizeProxyUrlString,
} from "../utils/proxyUrl.ts";

export interface CryptoNetworkOptions {
  mode: "proxy" | "direct";
  proxyUrl?: string;
}

export interface ProxyStatus {
  /** 当前探测成功的本地端口；尚无可用端口时为 `undefined`（非省略键） */
  activePort?: number | undefined;
  inCooldown: boolean;
  cooldownRemainingSeconds: number;
  /** 当前是否处于软路由/网关透明代理生效模式 */
  isGatewayProxy?: boolean;
}

export interface NetworkRequestConfig {
  timeout?: number;
  maxRedirects?: number;
  /** 单次响应体允许的最大字节数（默认 MAX_RESPONSE_BYTES = 20MB），超限立即中断并拒绝 */
  maxResponseBytes?: number;
  headers?: Record<string, string>;
  responseType?: "json" | "text" | "arraybuffer";
  proxy?: { host: string; port: number; protocol?: string; auth?: { username: string; password: string } } | false;
}

export interface NetworkResponse<T = unknown> {
  data: T;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  config?: NetworkRequestConfig;
}

// 保持历史兼容别名
export type AxiosRequestConfig = NetworkRequestConfig;
export type AxiosResponse<T = unknown> = NetworkResponse<T>;

/**
 * 当服务端返回非 2xx HTTP 状态码时抛出的异常，结构对齐原 AxiosError
 */
export class HttpError extends Error {
  response: {
    status: number;
    statusText: string;
    data: unknown;
    headers: Record<string, string>;
  };
  status: number;

  constructor(status: number, statusText: string, data: unknown, headers: Record<string, string>) {
    super(`Request failed with status code ${status}`);
    this.name = "HttpError";
    this.status = status;
    this.response = { status, statusText, data, headers };
  }
}

/**
 * 主流代理客户端 HTTP/Mixed 端口探测池
 * 优先探测 HTTP 监听端口，确保与 HTTP 代理协议无缝匹配
 */
export const COMMON_PROXY_PORTS = [
  DEFAULT_PROXY_PORT, // v2rayN (Socks/Mixed)
  10809, // v2rayN (HTTP)
  7890,  // Clash / Clash Verge / ClashX (HTTP/Socks Mixed)
  7897,  // Mihomo Party (HTTP/Socks Mixed)
  2080,  // NekoBox / sing-box (Mixed)
  6152,  // Surge (HTTP)
  8889,  // Qv2ray (HTTP)
  16100, // OpenClash / 内网定制
];

const BASE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
};

/** 探测冷却时间：30 秒（避免 10+ 并发请求在代理未开时同时遍历 9 端口打满网络） */
const FALLBACK_COOLDOWN_MS = 30_000;
/** 默认网络请求超时（毫秒） */
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
/** 系统环境变量代理降级探测超时（毫秒） */
export const SYSTEM_PROXY_FALLBACK_TIMEOUT_MS = 2500;
/** 本地主流代理端口快速探测超时（毫秒） */
export const QUICK_PROXY_PROBE_TIMEOUT_MS = 1500;
/** 本地代理端口轻量前置探活超时（毫秒） */
export const PORT_PROBE_TIMEOUT_MS = 600;
/** 行情请求最大重定向跳数 */
export const MAX_REDIRECTS = 3;
/** 单次 HTTP 响应体最大允许字节数（20 MB，防止异常/恶意超大响应导致内存溢出） */
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/** 网关透明代理探活超时（毫秒） */
export const GATEWAY_PROBE_TIMEOUT_MS = 1500;
/** 网关透明代理探测状态缓存有效期（毫秒）：60 秒，避免每轮高频轮询重复请求外网探活 */
export const GATEWAY_PROBE_CACHE_TTL_MS = 60_000;
/** 网关透明代理无敏感检测地址 */
export const GATEWAY_PROBE_URL = "https://cp.cloudflare.com/generate_204";


/** 获取当前已探测并生效的本地代理端口 */
export function getCachedWorkingPort(): number | undefined {
  return state.cachedWorkingPort;
}

/** 获取当前是否已识别并切换至软路由/网关透明代理 */
export function getIsGatewayProxyActive(): boolean {
  return state.isGatewayProxyActive;
}

/** 重置代理缓存与探测状态（当用户在设置面板修改网络配置时调用） */
export function resetProxyCache(): void {
  state.cachedWorkingPort = undefined;
  state.lastFallbackFailedTime = 0;
  state.lastGatewayProbeTime = 0;
  state.lastGatewayProbeResult = false;
  state.isGatewayProxyActive = false;
  state.gatewayProbeInFlight = undefined;
  state.requestsInFlight.clear();
}

/** 获取当前代理连接健康度与熔断状态 */
export function getProxyStatus(): ProxyStatus {
  const now = Date.now();
  const elapsed = now - state.lastFallbackFailedTime;
  const inCooldown = state.lastFallbackFailedTime > 0 && elapsed < FALLBACK_COOLDOWN_MS;
  const cooldownRemainingSeconds = inCooldown ? Math.ceil((FALLBACK_COOLDOWN_MS - elapsed) / 1000) : 0;
  return {
    activePort: state.cachedWorkingPort,
    inCooldown,
    cooldownRemainingSeconds,
    isGatewayProxy: state.cachedWorkingPort === undefined && state.isGatewayProxyActive,
  };
}

/**
 * 校验并规范化代理地址（防止用户输入为空、带特殊协议或格式残缺导致崩溃）
 */
export function validateAndNormalizeProxyUrl(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.trim()) {
    if (state.cachedWorkingPort) {
      return `http://127.0.0.1:${state.cachedWorkingPort}`;
    }
    const sysProxy = getSystemProxyUrl();
    if (sysProxy) {
      return sysProxy;
    }
    return DEFAULT_PROXY_URL;
  }
  return normalizeProxyUrlString(rawUrl);
}

/**
 * 解析 proxyUrl，供代理通道使用
 */
export function parseProxy(proxyUrlStr: string): {
  host: string;
  port: number;
  protocol: string;
  auth?: { username: string; password: string };
} {
  const normalized = validateAndNormalizeProxyUrl(proxyUrlStr);
  try {
    const url = new URL(normalized);
    const host = url.hostname || "127.0.0.1";
    const isLocal = host === "127.0.0.1" || host === "localhost";
    const defaultPort = isLocal ? DEFAULT_PROXY_PORT : 8080;
    const port = parseInt(url.port, 10) || defaultPort;

    const res: {
      host: string;
      port: number;
      protocol: string;
      auth?: { username: string; password: string };
    } = {
      host,
      port,
      // 从规范化后的 URL 真实协议解析，不再硬编码 "http"（P-1）。
      // 规范化出口已把不安全协议（远程 https/socks、远程明文认证）在 upstream 拒绝，
      // 此处能到达的只可能是 http。
      protocol: url.protocol.replace(/:$/, ""),
    };

    if (url.username || url.password) {
      res.auth = {
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      };
    }

    return res;
  } catch {
    return { host: "127.0.0.1", port: DEFAULT_PROXY_PORT, protocol: "http" };
  }
}

/**
 * 快速检测某个本地端口是否开启了 HTTP 代理监听（超时 600ms）
 */
export function testLocalPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "HEAD",
        path: "http://data-api.binance.vision/api/v3/ping",
        timeout: PORT_PROBE_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        resolve(
          res.statusCode !== undefined &&
            ((res.statusCode >= 200 && res.statusCode < 400) || res.statusCode === 407)
        );
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

/**
 * 自动探测本机当前活跃的代理端口号（返回端口数字，如 10808）
 */
export async function detectAvailablePort(): Promise<number | null> {
  if (state.cachedWorkingPort && (await testLocalPort(state.cachedWorkingPort))) {
    return state.cachedWorkingPort;
  }
  const sysUrl = getSystemProxyUrl();
  if (sysUrl) {
    const sysProxy = parseProxy(sysUrl);
    if (sysProxy.host === "127.0.0.1" || sysProxy.host === "localhost") {
      const ok = await testLocalPort(sysProxy.port);
      if (ok) {
        state.cachedWorkingPort = sysProxy.port;
        return sysProxy.port;
      }
    }
  }
  for (const port of COMMON_PROXY_PORTS) {
    const ok = await testLocalPort(port);
    if (ok) {
      state.cachedWorkingPort = port;
      return port;
    }
  }
  return null;
}

// =================== 测试 Mock 钩子支持 ===================
export interface RawHttpRequestOptions {
  url: string;
  config: NetworkRequestConfig;
  proxy?: { host: string; port: number; protocol?: string; auth?: { username: string; password: string } } | undefined;
  isDirect: boolean;
}

export type RawHttpExecutor = (
  options: RawHttpRequestOptions
) => Promise<NetworkResponse<unknown>> | NetworkResponse<unknown>;

/** 网络层运行时状态：集中管理模块级可变状态，便于统一重置与测试隔离。 */
interface NetworkRuntimeState {
  /** 缓存当前探测到的可用本地代理端口，避免其他用户（如 7890）每次刷新重复卡顿 */
  cachedWorkingPort: number | undefined;
  /** 上次探测所有 fallback 端口均失败的时间戳 */
  lastFallbackFailedTime: number;
  lastGatewayProbeTime: number;
  lastGatewayProbeResult: boolean;
  isGatewayProxyActive: boolean;
  /** 进行中的网关探活 Promise：并发请求共享同一次探测，避免冷 miss 时 N 路并发同时外网探活 */
  gatewayProbeInFlight: Promise<boolean> | undefined;
  /** 进行中的 HTTP 请求 Promise：短时间相同 URL+mode+proxyUrl 共享一次请求（P2-3 URL 去重） */
  requestsInFlight: Map<string, Promise<NetworkResponse<unknown>>>;
  customHttpExecutor: RawHttpExecutor | undefined;
}

const state: NetworkRuntimeState = {
  cachedWorkingPort: undefined,
  lastFallbackFailedTime: 0,
  lastGatewayProbeTime: 0,
  lastGatewayProbeResult: false,
  isGatewayProxyActive: false,
  gatewayProbeInFlight: undefined,
  requestsInFlight: new Map(),
  customHttpExecutor: undefined,
};

/**
 * 设置单测专属的底层网络执行器（传入 undefined 恢复真实网络调用）
 */
export function setCustomHttpExecutor(executor?: RawHttpExecutor): void {
  state.customHttpExecutor = executor;
}

// =================== Node.js 原生 0 依赖 HTTP 请求执行器 ===================

/**
 * 建立到 HTTP 代理服务器的 CONNECT TCP 隧道（用于安全发起远端 HTTPS 请求）
 */
function createProxyConnectTunnel(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  auth?: { username: string; password: string },
  timeoutMs: number = 5000
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (auth) {
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
    }

    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });

    req.on("connect", (res, socket) => {
      if (res.statusCode === 200) {
        // 立即挂一个占位监听：从 resolve 到调用方挂上自己的 error 监听之间存在
        // 一个微任务窗口，若此时对端 RST，无监听的 socket 会抛出未捕获异常击穿宿主。
        // 调用方挂载自己的监听后，本占位监听仍保留（Node 允许多个 listener），
        // 由调用方的处理器负责把错误收敛到 Promise。
        socket.on("error", () => { /* 由调用方接管，见 executeNativeGet */ });
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with status code ${res.statusCode}`));
      }
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Proxy CONNECT timeout after ${timeoutMs}ms`));
    });

    req.end();
  });
}

/**
 * 依据响应头的 Content-Encoding 对原始报文进行透明解压（支持 gzip / deflate / br）
 */
export function decompressBufferIfNeeded(buffer: Buffer, contentEncoding?: string): Buffer {
  if (!contentEncoding || buffer.length === 0) {
    return buffer;
  }
  const encoding = contentEncoding.toLowerCase().trim();
  try {
    const opts = { maxOutputLength: MAX_RESPONSE_BYTES };
    if (encoding === "gzip" || encoding === "x-gzip") {
      return zlib.gunzipSync(buffer, opts);
    }
    if (encoding === "deflate") {
      return zlib.inflateSync(buffer, opts);
    }
    if (encoding === "br") {
      return zlib.brotliDecompressSync(buffer, opts);
    }
  } catch (err) {
    // L-13：解压失败不再降级返回压缩字节——下游解析器会把乱码静默解析为空结果（hadError:false），
    // 调度器把坏包当成功。改为抛错走调用方既有的失败/重试路径（留痕便于诊断，不记录报文内容本身）。
    logger.warn(`[network] Content-Encoding=${encoding} 解压失败，按请求失败处理`, err);
    throw err instanceof Error ? err : new Error(`decompress failed: ${encoding}`);
  }
  return buffer;
}

/**
 * 原生执行单个 GET 请求（支持 direct 直连 与 HTTP Proxy 通道，内置解压缩与重定向）
 */
async function executeNativeGet<T>(
  targetUrlStr: string,
  config: NetworkRequestConfig,
  proxy?: { host: string; port: number; protocol?: string; auth?: { username: string; password: string } },
  redirectsRemaining: number = config.maxRedirects ?? MAX_REDIRECTS
): Promise<NetworkResponse<T>> {
  const parsedUrl = new URL(targetUrlStr);
  const isHttps = parsedUrl.protocol === "https:";
  const timeoutMs = config.timeout || DEFAULT_REQUEST_TIMEOUT_MS;
  const headers = { ...BASE_HEADERS, ...config.headers };

  let reqOptions: http.RequestOptions;
  // HTTPS-over-proxy 时由下方 Promise 注入的隧道兜底出口（见 socket error 监听处的说明）
  let tunnelSocketErrorHandler: ((err: Error) => void) | undefined;
  // 隧道链路资源（Agent + 裸 socket），供 settle 时统一释放，避免泄漏
  let tunnelAgentRef: https.Agent | undefined;
  let tunnelSocketRef: net.Socket | undefined;

  if (proxy) {
    if (isHttps) {
      // HTTPS over HTTP Proxy: 必须通过 CONNECT 隧道先打通 TCP Socket
      const targetPort = parseInt(parsedUrl.port, 10) || 443;
      const socket = await createProxyConnectTunnel(
        proxy.host,
        proxy.port,
        parsedUrl.hostname,
        targetPort,
        proxy.auth,
        timeoutMs
      );
      tunnelSocketRef = socket;

      // 隧道 socket 必须挂载 error 监听：CONNECT 成功后到请求真正接管之间、
      // 以及请求结束之后的任意时刻，对端 RST 都会在无监听的 socket 上抛出未捕获异常，
      // 直接击穿扩展宿主进程。这里先挂一个转发到 settleReject 的兜底监听。
      socket.on("error", (err: Error) => {
        tunnelSocketErrorHandler?.(err);
      });

      // 必须用「单次 Agent 显式接管隧道 socket」，不能用 `agent: false`：
      // Node 对 `agent: false` 的语义是「新建一个默认 Agent」，默认 Agent 会按
      // options.port 自己直连目标，导致上面打通好的 CONNECT 隧道被整个丢弃——
      // HTTPS 请求实际从本机 IP 直连目标站，代理形同虚设（既泄漏出口 IP，
      // 又让必须走代理的站点直接失败）。
      //
      // 注意 createConnection 必须返回 `tls.connect({ socket })` 的 TLS 套接字，
      // 不能直接返回裸 TCP socket：后者会让 https 模块把明文 HTTP 写进隧道
      // （实测目标端收到 "GET / HTTP/1.1" 而非 TLS ClientHello）。
      const tunnelAgent = new https.Agent({ keepAlive: false, maxSockets: 1, maxFreeSockets: 0 });
      tunnelAgent.createConnection = () =>
        tls.connect({
          socket,
          host: parsedUrl.hostname,
          // servername 只接受域名：对 IP 目标设置 SNI 会被 Node 直接拒绝
          // （ERR_TLS_INVALID_SERVERNAME），故按字面量是否为 IP 决定是否下发。
          ...(net.isIP(parsedUrl.hostname) === 0 ? { servername: parsedUrl.hostname } : {}),
        });
      tunnelAgentRef = tunnelAgent;

      reqOptions = {
        agent: tunnelAgent,
        hostname: parsedUrl.hostname,
        port: targetPort,
        method: "GET",
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        headers: {
          Host: parsedUrl.hostname,
          ...headers,
        },
        timeout: timeoutMs,
      };
    } else {
      // HTTP over HTTP Proxy: 直接向代理服务器发 GET，Path 为完整 URL
      const reqHeaders = { ...headers };
      if (proxy.auth) {
        reqHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(`${proxy.auth.username}:${proxy.auth.password}`).toString("base64")}`;
      }
      reqOptions = {
        host: proxy.host,
        port: proxy.port,
        method: "GET",
        path: targetUrlStr,
        headers: {
          Host: parsedUrl.hostname,
          ...reqHeaders,
        },
        timeout: timeoutMs,
      };
    }
  } else {
    // 直连模式
    reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      method: "GET",
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      headers: {
        Host: parsedUrl.hostname,
        ...headers,
      },
      timeout: timeoutMs,
    };
  }

  return new Promise((resolve, reject) => {
    const maxBytes = config.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    let settled = false;
    // 隧道 socket 的错误必须在 settle 之前捕获，settle 之后再抛已无人接手
    tunnelSocketErrorHandler = (err: Error) => {
      settleReject(new Error(`Proxy CONNECT tunnel aborted: ${err.message}`));
    };
    /** 统一释放隧道资源：无论成功失败都不留 keepAlive 残留 socket */
    const releaseTunnel = () => {
      if (tunnelAgentRef) {
        tunnelAgentRef.destroy();
        tunnelAgentRef = undefined;
      }
      if (tunnelSocketRef) {
        tunnelSocketRef.destroy();
        tunnelSocketRef = undefined;
      }
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      releaseTunnel();
      reject(err);
    };
    const settleResolve = (val: NetworkResponse<T>) => {
      if (settled) return;
      settled = true;
      releaseTunnel();
      resolve(val);
    };

    const client = isHttps ? https : http;
    const req = client.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          // 顺序不可颠倒：`res.destroy()` 会**同步**触发下方 `aborted` 监听，
          // 若先 destroy 再 settleReject，错误会被改写成含糊的 "Response aborted by peer"，
          // 丢失「超限」这一唯一可诊断的原因。故先以精确原因收敛，再销毁连接。
          settleReject(new Error(`Response body exceeded maximum allowed size (${maxBytes} bytes)`));
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      // 响应流自身的中断必须显式收敛：对端发 FIN 而非 RST 时（网关截断、对端进程退出），
      // 只会触发 res 的 aborted/error 而不会触发 req 的 error，若此处不处理，
      // 本 Promise 永不 settle，scheduler 的 isRefreshing 将永久卡在 true，
      // 导致此后所有刷新被静默丢弃且无任何提示。
      res.on("aborted", () => {
        settleReject(new Error(`Response aborted by peer: ${targetUrlStr}`));
      });
      res.on("error", (err: Error) => {
        settleReject(err instanceof Error ? err : new Error(String(err)));
      });

      res.on("end", () => {
        if (settled) return;
        const rawBuffer = Buffer.concat(chunks);
        const respHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) {
            respHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
        }

        const statusCode = res.statusCode || 200;
        const statusText = res.statusMessage || "OK";

        // 自动跟随 301 / 302 / 307 / 308 重定向（仅允许 http / https 协议）
        if (
          statusCode >= 300 &&
          statusCode < 400 &&
          res.headers.location &&
          redirectsRemaining > 0
        ) {
          let nextUrlObj: URL | undefined;
          try {
            nextUrlObj = new URL(res.headers.location, targetUrlStr);
          } catch {
            nextUrlObj = undefined;
          }
          if (nextUrlObj) {
            if (nextUrlObj.protocol !== "http:" && nextUrlObj.protocol !== "https:") {
              settleReject(new Error(`Unsupported redirect protocol: ${nextUrlObj.protocol}`));
              return;
            }
            // 重定向交给下一跳自己建立隧道；本跳的隧道资源必须先释放，
            // 否则每次重定向都会残留一个 Agent 与一条已打通的 TCP 连接。
            settled = true;
            releaseTunnel();
            executeNativeGet<T>(nextUrlObj.toString(), config, proxy, redirectsRemaining - 1).then(resolve, reject);
            return;
          }
        }

        // 透明解压缩（支持网关注入的 gzip / deflate / br）
        const fullBuffer = decompressBufferIfNeeded(rawBuffer, respHeaders["content-encoding"]);

        let parsedData: unknown;
        if (config.responseType === "arraybuffer") {
          // 直接将 Buffer 转换为 ArrayBuffer（供腾讯行情 decodeGbk 消费）
          const arrayBuffer = fullBuffer.buffer.slice(
            fullBuffer.byteOffset,
            fullBuffer.byteOffset + fullBuffer.byteLength
          );
          parsedData = arrayBuffer;
        } else {
          const text = fullBuffer.toString("utf8");
          if (config.responseType === "text") {
            parsedData = text;
          } else {
            try {
              parsedData = JSON.parse(text);
            } catch {
              parsedData = text;
            }
          }
        }

        // 若 HTTP 状态码不是 2xx，抛出 HttpError 以对齐 AxiosError 契约
        if (statusCode < 200 || statusCode >= 300) {
          settleReject(new HttpError(statusCode, statusText, parsedData, respHeaders));
          return;
        }

        settleResolve({
          data: parsedData as T,
          status: statusCode,
          statusText,
          headers: respHeaders,
          config,
        });
      });
    });

    req.on("error", (err) => settleReject(err instanceof Error ? err : new Error(String(err))));
    req.on("timeout", () => {
      req.destroy();
      settleReject(new Error(`Request timeout after ${timeoutMs}ms: ${targetUrlStr}`));
    });

    req.end();
  });
}

async function performRequest<T>(
  url: string,
  config: NetworkRequestConfig,
  isDirect: boolean,
  proxy?: { host: string; port: number; protocol?: string; auth?: { username: string; password: string } }
): Promise<NetworkResponse<T>> {
  if (state.customHttpExecutor) {
    const res = await state.customHttpExecutor({ url, config, isDirect, proxy });
    return res as NetworkResponse<T>;
  }
  return await executeNativeGet<T>(url, config, isDirect ? undefined : proxy);
}

/**
 * 探测当前网络是否具备软路由/网关透明代理能力（即直连可透明出海）
 * @param timeoutMs 探测超时，默认 GATEWAY_PROBE_TIMEOUT_MS (1500ms)
 * @param forceBypassCache 是否绕过缓存强制重新探测
 */
export async function testGatewayTransparentProxy(
  timeoutMs: number = GATEWAY_PROBE_TIMEOUT_MS,
  forceBypassCache: boolean = false
): Promise<boolean> {
  const now = Date.now();
  if (!forceBypassCache && state.lastGatewayProbeTime > 0 && now - state.lastGatewayProbeTime < GATEWAY_PROBE_CACHE_TTL_MS) {
    return state.lastGatewayProbeResult;
  }
  // 并发合并：已有探活在途时直接共享其结果，不再重复发起外网探测
  if (!forceBypassCache && state.gatewayProbeInFlight) {
    return state.gatewayProbeInFlight;
  }
  const probe = (async (): Promise<boolean> => {
    try {
      const res = await performRequest<{ status?: string } | string>(
        GATEWAY_PROBE_URL,
        { timeout: timeoutMs, proxy: false },
        true,
        undefined
      );
      // 204 No Content 或 200 OK 均视为透明代理连通有效
      const isSuccess = res.status === 204 || res.status === 200;
      state.lastGatewayProbeTime = now;
      state.lastGatewayProbeResult = isSuccess;
      return isSuccess;
    } catch {
      state.lastGatewayProbeTime = now;
      state.lastGatewayProbeResult = false;
      return false;
    }
  })();
  state.gatewayProbeInFlight = probe;
  try {
    return await probe;
  } finally {
    if (state.gatewayProbeInFlight === probe) {
      state.gatewayProbeInFlight = undefined;
    }
  }
}

/**
 * 通用网络请求核心方法（支持 direct 直连 与 proxy 强制代理）
 */
export async function smartNetworkGet<T = unknown>(
  url: string,
  options: CryptoNetworkOptions,
  config: NetworkRequestConfig = {}
): Promise<NetworkResponse<T>> {
  const { mode = "direct", proxyUrl } = options;

  // P2-3：相同 URL + mode + proxyUrl 短时间内并发请求合并到同一个 Promise
  const dedupeKey = `${mode}|${proxyUrl ?? ""}|${url}`;
  const existing = state.requestsInFlight.get(dedupeKey);
  if (existing) {
    return existing as Promise<NetworkResponse<T>>;
  }

  const mergedConfig: NetworkRequestConfig = {
    ...config,
    timeout: config.timeout || DEFAULT_REQUEST_TIMEOUT_MS,
    maxRedirects: config.maxRedirects ?? MAX_REDIRECTS,
    headers: { ...BASE_HEADERS, ...config.headers },
  };

  const promise = doSmartNetworkGet<T>(url, options, mergedConfig).finally(() => {
    // 无论成功或失败都从表中移除，让下一轮可以重新发起
    if (state.requestsInFlight.get(dedupeKey) === promise) {
      state.requestsInFlight.delete(dedupeKey);
    }
  });
  state.requestsInFlight.set(dedupeKey, promise);
  return promise;
}

/** smartNetworkGet 的实际实现（被 URL 去重壳包裹） */
async function doSmartNetworkGet<T = unknown>(
  url: string,
  options: CryptoNetworkOptions,
  mergedConfig: NetworkRequestConfig
): Promise<NetworkResponse<T>> {
  const { mode = "direct", proxyUrl } = options;

  // 1. 直连模式（绝不走代理）
  if (mode === "direct") {
    return await performRequest<T>(url, { ...mergedConfig, proxy: false }, true, undefined);
  }

  // 2. 强制代理模式（含软路由透明网关自适应）
  const rawProxy = parseProxy(proxyUrl || "");
  const isLocalTarget = !proxyUrl || rawProxy.host === "127.0.0.1" || rawProxy.host === "localhost";
  const isDefaultLocalProxy =
    !proxyUrl ||
    proxyUrl === DEFAULT_PROXY_URL ||
    ((rawProxy.host === "127.0.0.1" || rawProxy.host === "localhost") && rawProxy.port === DEFAULT_PROXY_PORT);

  // 若已识别处于软路由透明网关模式，且本地无活跃端口、未显式指定自定义代理，优先走网关直连。
  // 用户显式配置的自定义代理不参与透明网关直连（隐私红线）。
  if (state.isGatewayProxyActive && isDefaultLocalProxy && !state.cachedWorkingPort) {
    try {
      const res = await performRequest<T>(url, { ...mergedConfig, proxy: false }, true, undefined);
      return res;
    } catch (err: unknown) {
      const httpError = err as { response?: unknown } | null | undefined;
      if (httpError?.response) {
        throw err;
      }
      // 网关直连失败（可能用户已离开软路由环境），清除状态并下落进入常规本地代理与探测流程
      state.isGatewayProxyActive = false;
      state.lastGatewayProbeResult = false;
      state.lastGatewayProbeTime = 0;
      logger.warn(`[smartNetworkGet] 软路由网关连接中断，已自动退回本地代理与端口探测流程: ${scrubForLog(String((err as Error)?.message || err))}`);
    }
  }

  const targetProxy =
    state.cachedWorkingPort && isDefaultLocalProxy
      ? { ...rawProxy, host: "127.0.0.1", port: state.cachedWorkingPort }
      : rawProxy;

  // 第一优先级：尝试目标代理端口
  try {
    const res = await performRequest<T>(url, { ...mergedConfig, proxy: targetProxy }, false, targetProxy);
    // 仅本地代理成功才缓存端口：远程代理端口写入会污染空地址回填（127.0.0.1:<远程端口>）与本地探活
    if (isLocalTarget) {
      state.cachedWorkingPort = targetProxy.port;
    }
    state.isGatewayProxyActive = false;
    return res;
  } catch (err: unknown) {
    // 若远端服务器已正常返回 HTTP 响应（如 400 Bad Request, 404, 429），说明代理通道完全通畅且连接成功，
    // 绝非代理端口不可用，直接抛出原生异常保留 status 与业务错误体，杜绝误触发代理探测熔断
    const httpError = err as { response?: unknown } | null | undefined;
    if (httpError?.response) {
      throw err;
    }
    const now = Date.now();
    // 如果在冷却期内，直接拒绝探测，避免突发并发请求轮询探测卡死
    if (now - state.lastFallbackFailedTime < FALLBACK_COOLDOWN_MS) {
      throw new Error(
        `[MarketLens] 代理连接失败（端口探测处于冷却中，${Math.ceil((FALLBACK_COOLDOWN_MS - (now - state.lastFallbackFailedTime)) / 1000)}s 后重试）。已阻止直连。`
      );
    }

    // 第二优先级（系统环境变量代理）与第三优先级（常见端口探测）仅在「用户未显式指定自定义代理」时启用：
    // 用户显式配置的代理（非默认 127.0.0.1:10808）不可达时，绝不静默改道到系统代理或本地任意监听端口
    // （Clash/v2rayN 等），否则会把用户自选标的代码（可反推关注范围/持仓）路由到非授权出口，构成隐私泄漏。
    if (isDefaultLocalProxy) {
      // 第二优先级：自适应探测操作系统环境变量代理（若配置了环境变量且与 targetProxy 不同）
      const sysUrl = getSystemProxyUrl();
      if (sysUrl) {
        const sysProxy = parseProxy(sysUrl);
        const isSysProxyLocal = sysProxy.host === "127.0.0.1" || sysProxy.host === "localhost";
        if (sysProxy.host !== targetProxy.host || sysProxy.port !== targetProxy.port) {
          try {
            const res = await performRequest<T>(
              url,
              { ...mergedConfig, timeout: SYSTEM_PROXY_FALLBACK_TIMEOUT_MS, proxy: sysProxy },
              false,
              sysProxy
            );
            if (state.cachedWorkingPort !== sysProxy.port) {
              logger.info(`[smartNetworkGet] 目标代理端口不可达，已自动切换至系统环境变量代理端口: ${sysProxy.port}`);
            }
            // 与第一优先级同一守卫：只有本地代理才可写入 state.cachedWorkingPort。
            // 系统环境变量可能指向远程代理（如 http://10.0.0.5:3128），若照抄其端口，
            // 下次会被拼成 127.0.0.1:<远程端口>，既污染本地探活也把请求打到错误目标。
            if (isSysProxyLocal) {
              state.cachedWorkingPort = sysProxy.port;
            }
            state.isGatewayProxyActive = false;
            return res;
          } catch {
            // 继续回退到主流常见端口探测池
          }
        }
      }

      // 第三优先级：自动自适应探测其他主流端口（前置 600ms 快速探活，缩短超时，杜绝冷 miss 卡死）
      for (const port of COMMON_PROXY_PORTS) {
        if (port === targetProxy.port) continue;
        // 前置轻量探活：若本地端口未监听或无代理响应，瞬间跳过，杜绝 8 次完整业务请求长耗时
        const isAlive = await testLocalPort(port);
        if (!isAlive) continue;

        try {
          const fallbackProxy = { host: "127.0.0.1", port, protocol: "http" };
          const res = await performRequest<T>(
            url,
            { ...mergedConfig, timeout: QUICK_PROXY_PROBE_TIMEOUT_MS, proxy: fallbackProxy },
            false,
            fallbackProxy
          );
          // 成功！记录并缓存此端口，后续无需重试
          if (state.cachedWorkingPort !== port) {
            logger.info(`[smartNetworkGet] 目标代理端口不可达，已自动降级回退至本地可用端口: ${port}`);
          }
          state.cachedWorkingPort = port;
          state.isGatewayProxyActive = false;
          return res;
        } catch {
          // 继续探测下一个端口
        }
      }
    }

    // 第四优先级：本地所有代理端口均不可达时，智能检测网关透明代理（软路由环境自适应）。
    // 仅当用户未显式指定自定义代理（未配置 / 默认端口）时才允许网关直连回退：
    // 用户显式配置的代理不可达时，绝不静默降级为直连（隐私红线）。
    if (isDefaultLocalProxy) {
      const isGatewayOk = await testGatewayTransparentProxy();
      if (isGatewayOk) {
        try {
          const res = await performRequest<T>(url, { ...mergedConfig, proxy: false }, true, undefined);
          if (!state.isGatewayProxyActive) {
            logger.info(`[smartNetworkGet] 未检测到本地代理客户端，但已成功识别软路由/网关透明代理，自动启用透明直连。`);
          }
          state.cachedWorkingPort = undefined;
          state.isGatewayProxyActive = true;
          return res;
        } catch (gatewayErr: unknown) {
          const httpError = gatewayErr as { response?: unknown } | null | undefined;
          if (httpError?.response) {
            state.cachedWorkingPort = undefined;
            state.isGatewayProxyActive = true;
            throw gatewayErr;
          }
          logger.warn(`[smartNetworkGet] 网关探活成功但实际业务请求连接失败: ${scrubForLog(String((gatewayErr as Error)?.message || gatewayErr))}`);
        }
      }
    }

    // 所有代理端口与网关透明代理均不可达，记录失败时间以开启冷却熔断
    state.isGatewayProxyActive = false;
    state.lastFallbackFailedTime = Date.now();
    logger.warn(`[smartNetworkGet] 所有本地代理端口与网关透明代理均不可达，已进入 ${Math.round(FALLBACK_COOLDOWN_MS / 1000)}s 熔断冷却。`);

    // 所有代理端口不可达，阻止直连，保护隐私
    throw new Error(
      `[MarketLens] 代理连接失败。已阻止直连。请确认代理软件已启动或软路由已开启透明代理。`
    );
  }
}

// 兼容别名
export const cryptoGet = smartNetworkGet;
