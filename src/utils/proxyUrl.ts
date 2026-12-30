// src/utils/proxyUrl.ts
// 代理地址的纯规范化逻辑。放在 utils 而非 services/network，是为了让 utils 层的配置读取与
// 备份校验不必反向依赖 services（AGENTS.md §4 的分层约定）；network.ts 反过来依赖本模块。

/** 默认本地代理端口与地址常量 */
export const DEFAULT_PROXY_PORT = 10808;
export const DEFAULT_PROXY_URL = `http://127.0.0.1:${DEFAULT_PROXY_PORT}`;

/**
 * 代理地址校验失败时抛出：远程代理使用不安全协议 / 明文认证，或显式输入本身非法
 * （空 host、端口越界、未知协议、带路径/查询、格式残缺等）。
 * 调用方据此向用户明确提示，绝不静默改道到默认 127.0.0.1:10808（S-3 / P-1）。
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
 * - 显式非法输入（空串、纯数字端口越界、未知协议如 ftp://、空 host、带路径/查询/fragment、
 *   含空白、格式残缺）一律抛 ProxyUrlValidationError，不得静默回退默认端口——否则用户以为
 *   走了自选代理，实际流量却改道到本机默认端口。空配置的「无代理」语义由调用方
 *   （validateAndNormalizeProxyUrl / getSystemProxyUrl）在进入本函数前处理。
 * - IPv6 字面量保留方括号（http://[::1]:7890）；仅密码无用户名时保留 :pass@，不丢弃凭据。
 */
export function normalizeProxyUrlString(rawStr: string): string {
  const str = rawStr.trim();
  if (!str) {
    throw new ProxyUrlValidationError("代理地址为空，无法规范化（空配置请由调用方按「未配置」处理）。");
  }
  if (/\s/.test(str)) {
    throw new ProxyUrlValidationError("代理地址格式无效：包含空白字符。");
  }

  // 用户直接输入纯数字端口（例如 "10808"）：越界必须报错，不得静默回默认端口
  if (/^\d+$/.test(str)) {
    const p = parseInt(str, 10);
    if (p < 1 || p > 65535) {
      throw new ProxyUrlValidationError(`代理端口越界：${str}（合法范围 1-65535）。`);
    }
    return `http://127.0.0.1:${p}`;
  }

  // 记录原始协议，用于远程代理的不安全协议拒绝判定；未知协议（如 ftp://）直接拒绝
  let protocol: "http" | "https" | "socks" | "none" = "none";
  let rest = str;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(str);
  if (schemeMatch) {
    const scheme = (schemeMatch[1] ?? "").toLowerCase();
    if (scheme === "http") {
      protocol = "http";
    } else if (scheme === "https") {
      protocol = "https";
    } else if (scheme === "socks" || scheme === "socks5") {
      protocol = "socks";
    } else {
      throw new ProxyUrlValidationError(
        `暂不支持的代理协议 ${scheme}://，请改用 HTTP/Mixed 代理地址，或使用本地代理（127.0.0.1）。`
      );
    }
    rest = str.slice(schemeMatch[0].length);
  } else if (
    // 无 // 的 scheme: 形式（如 ftp:host、http:host）不是合法代理地址；
    // 但 host:port、user:pass@host、[::1]:port 三种裸形式合法，需排除。
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(str) &&
    !str.includes("@") &&
    !/^[^/:]+:\d+$/.test(str) &&
    !/^\[[^\]]+\](?::\d+)?$/.test(str)
  ) {
    throw new ProxyUrlValidationError("代理地址格式无效：协议后缺少 //，或主机/端口格式残缺。");
  }

  if (!rest) {
    throw new ProxyUrlValidationError("代理地址格式无效：缺少主机。");
  }
  // 代理地址只允许 authority 部分：路径 / 查询 / fragment 一律拒绝（仅容忍单个尾随 /）
  if (/[?#\\]/.test(rest) || rest.slice(0, -1).includes("/") || (rest.includes("/") && !rest.endsWith("/"))) {
    throw new ProxyUrlValidationError("代理地址格式无效：不得包含路径、查询参数或 fragment。");
  }
  if (rest.endsWith("/")) {
    rest = rest.slice(0, -1);
    if (!rest) {
      throw new ProxyUrlValidationError("代理地址格式无效：缺少主机。");
    }
  }

  let host: string;
  let port: string;
  let authPart: string;
  try {
    const u = new URL(`http://${rest}`);
    host = u.hostname;
    if (!host) {
      throw new ProxyUrlValidationError("代理地址格式无效：缺少主机。");
    }
    if (u.port) {
      const p = parseInt(u.port, 10);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new ProxyUrlValidationError(`代理端口越界：${u.port}（合法范围 1-65535）。`);
      }
      port = String(p);
    } else {
      port = isLoopbackHost(host) ? String(DEFAULT_PROXY_PORT) : "8080";
    }
    // 凭据的百分号编码必须可解码，否则下游 parseProxy 的 decodeURIComponent 会抛裸 URIError
    try {
      decodeURIComponent(u.username);
      decodeURIComponent(u.password);
    } catch {
      throw new ProxyUrlValidationError("代理地址格式无效：用户名/密码的百分号编码非法。");
    }
    // 仅密码无用户名（:pass@）必须原样保留，不得丢弃；仅用户名保留 user@
    authPart =
      u.username || u.password
        ? `${u.username}${u.password ? `:${u.password}` : ""}@`
        : "";
  } catch (err) {
    if (err instanceof ProxyUrlValidationError) {
      throw err;
    }
    // URL 解析失败（端口 >65535、空 host、非法字符等）：明确报错，绝不静默改道默认端口。
    // 错误信息不回显原始输入，避免把其中可能含有的代理密码写进日志/提示。
    throw new ProxyUrlValidationError("代理地址格式无效，请检查主机与端口（形如 http://127.0.0.1:7890）。");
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

  // host 为 IPv6 字面量时 URL.hostname 已带方括号（[::1]），直接拼接即合法
  return `http://${authPart}${host}:${port}`;
}

/**
 * 读取操作系统代理环境变量（自适应支持 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 及其小写形式）。
 * 系统代理非法（未知协议、端口越界、远程明文认证等）时返回 undefined 表示不参与回退，
 * 绝不静默改道到默认本地端口。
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
 * 做凭据剥离，不能因拒绝逻辑而失败；解析失败或协议不受支持时返回空串，
 * 避免向外泄露原始凭据。IPv6 主机的 origin 自带方括号。
 */
export function stripProxyCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return "";
  }
  try {
    let candidate = trimmed;
    if (/^\d+$/.test(candidate)) {
      const p = parseInt(candidate, 10);
      if (p < 1 || p > 65535) {
        return "";
      }
      candidate = `http://127.0.0.1:${p}`;
    } else if (/^socks5?:\/\//i.test(candidate)) {
      candidate = candidate.replace(/^socks5?:\/\//i, "http://");
    } else if (/^https?:\/\//i.test(candidate)) {
      candidate = candidate.replace(/^https?:\/\//i, "http://");
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
      // 未知协议（ftp:// 等）：不回显其 origin，安全返回空串
      return "";
    } else if (
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate) &&
      !candidate.includes("@") &&
      !/^[^/:]+:\d+$/.test(candidate) &&
      !/^\[[^\]]+\](?::\d+)?$/.test(candidate)
    ) {
      return "";
    } else {
      candidate = `http://${candidate}`;
    }

    const u = new URL(candidate);
    if (!u.hostname || u.port === "0") {
      return "";
    }
    u.username = "";
    u.password = "";
    return u.origin;
  } catch {
    return "";
  }
}
