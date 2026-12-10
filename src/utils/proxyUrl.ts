// src/utils/proxyUrl.ts
// 代理地址的纯规范化逻辑。放在 utils 而非 services/network，是为了让 utils 层的配置读取与
// 备份校验不必反向依赖 services（AGENTS.md §4 的分层约定）；network.ts 反过来依赖本模块。

/** 默认本地代理端口与地址常量 */
export const DEFAULT_PROXY_PORT = 10808;
export const DEFAULT_PROXY_URL = `http://127.0.0.1:${DEFAULT_PROXY_PORT}`;

/**
 * 代理地址校验失败（远程代理使用了不安全协议或明文认证）时抛出。
 * 调用方据此向用户明确提示，而不是静默降级为明文 HTTP（S-3 / P-1）。
 */
export class ProxyUrlValidationError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ProxyUrlValidationError";
  }
}

/** 是否为本机回环地址：本地代理明文 HTTP 无害，允许协议降级容错。 */
function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/**
 * 核心规范化逻辑：解析协议、端口与认证信息，规整为标准 http://[user:pass@]host:port。
 *
 * 安全约定（S-3 / P-1）：
 * - 本地回环（127.0.0.1 / localhost / ::1）：https://、socks5:// 等异形协议头照旧降级为 http://
 *   ——本地明文无害，且兼容 Clash / v2rayN 等 mixed 端口。
 * - 远程（非回环）代理：绝不静默降级。https://、socks:// 以及带认证的 http:// 一律抛出
 *   ProxyUrlValidationError，交由调用方向用户明确拒绝，避免中间人读取代理凭据或协议错配。
 */
export function normalizeProxyUrlString(rawStr: string): string {
  let str = rawStr.trim();

  // 若用户直接输入纯数字端口（例如 "10808"）
  if (/^\d{1,5}$/.test(str)) {
    const p = parseInt(str, 10);
    if (p >= 1 && p <= 65535) {
      return `http://127.0.0.1:${p}`;
    }
  }

  // 记录原始协议，用于远程代理的不安全协议拒绝判定
  let protocol: "http" | "https" | "socks" | "none" = "none";
  if (/^socks5?:\/\//i.test(str)) {
    protocol = "socks";
    str = str.replace(/^socks5?:\/\//i, "");
  } else if (/^https:\/\//i.test(str)) {
    protocol = "https";
    str = str.replace(/^https:\/\//i, "");
  } else if (/^http:\/\//i.test(str)) {
    protocol = "http";
    str = str.replace(/^http:\/\//i, "");
  }

  // 补齐 http:// 标准协议头以便解析
  str = `http://${str}`;

  let host: string;
  let port: string;
  let authPart: string;
  try {
    const u = new URL(str);
    host = u.hostname || "127.0.0.1";
    const defaultPort = isLoopbackHost(host) ? String(DEFAULT_PROXY_PORT) : "8080";
    port = u.port || defaultPort;
    authPart = u.username ? `${u.username}${u.password ? `:${u.password}` : ""}@` : "";
  } catch {
    return DEFAULT_PROXY_URL;
  }

  // 远程代理不再静默降级（S-3 / P-1）
  if (!isLoopbackHost(host)) {
    if (protocol === "https") {
      throw new ProxyUrlValidationError(
        "暂不支持远程 HTTPS 代理，请改用 HTTP/Mixed 代理地址，或使用本地代理（127.0.0.1）。"
      );
    }
    if (protocol === "socks") {
      throw new ProxyUrlValidationError(
        "暂不支持远程 SOCKS 代理，请改用 HTTP/Mixed 代理地址，或使用本地代理（127.0.0.1）。"
      );
    }
    if (authPart) {
      throw new ProxyUrlValidationError(
        "远程 HTTP 代理不支持安全认证：用户名/密码将明文传输，存在被中间人窃取的风险。请改用本地代理，或移除认证信息。"
      );
    }
  }

  return `http://${authPart}${host}:${port}`;
}

/**
 * 读取操作系统代理环境变量（自适应支持 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 及其小写形式）
 */
export function getSystemProxyUrl(): string | undefined {
  const env = process.env;
  const raw =
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy;

  if (!raw || typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  try {
    return normalizeProxyUrlString(raw.trim());
  } catch (err) {
    if (err instanceof ProxyUrlValidationError) {
      // 系统环境变量中出现远程不安全代理（如远程 socks5）时不参与回退，
      // 交由用户显式配置；绝不静默降级为明文 HTTP 代理。
      return undefined;
    }
    throw err;
  }
}

/**
 * 剥离代理地址中的认证凭据（username/password），仅保留协议、主机与端口。
 * 用于备份导出等外发场景，防止代理密码明文泄露（AGENTS.md §5.4）。
 *
 * 本函数独立于 normalizeProxyUrlString 的远程安全拒绝：其目的正是对「带认证的远程地址」
 * 做凭据剥离，不能因拒绝逻辑而失败；解析失败时返回空串，避免向外泄露原始凭据。
 */
export function stripProxyCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return "";
  }
  try {
    let candidate = trimmed;
    if (/^\d{1,5}$/.test(candidate)) {
      candidate = `http://127.0.0.1:${candidate}`;
    } else if (/^socks5?:\/\//i.test(candidate)) {
      candidate = candidate.replace(/^socks5?:\/\//i, "http://");
    } else if (/^https?:\/\//i.test(candidate)) {
      candidate = candidate.replace(/^https?:\/\//i, "http://");
    } else if (!/^\w+:\/\//.test(candidate)) {
      candidate = `http://${candidate}`;
    }

    const u = new URL(candidate);
    u.username = "";
    u.password = "";
    return u.origin;
  } catch {
    return "";
  }
}
