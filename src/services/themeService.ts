// src/services/themeService.ts
// A 股–美股同主题涨跌对照（行情中心「主题对照」Tab）。
//
// 小范围验证版：10 个主题，A 股侧取东财行业板块指数涨跌幅（板块指数本身已是市值加权合成，
// 不做二次加权），美股侧每主题取 4~5 只代表股按总市值加权合成。
// 不照搬竞品的 26 主题全量方案——映射表维护成本与收益不匹配。

import { smartNetworkGet } from "./network.ts";
import type { CryptoNetworkOptions } from "./network.ts";
import { decodeGbk } from "../utils/encoding.ts";
import { logger } from "../utils/logger.ts";

export interface ThemeDefinition {
  readonly id: string;
  readonly name: string;
  /** 东财行业板块代码（BKxxxx）。用代码而非中文名匹配——名称会随交易所调整而变。 */
  readonly aShareBoardCode: string;
  /** 腾讯美股代表股代码（不含 s_us 前缀）。 */
  readonly usSymbols: readonly string[];
}

export const THEME_DEFINITIONS: readonly ThemeDefinition[] = [
  { id: "semiconductor", name: "半导体", aShareBoardCode: "BK1036", usSymbols: ["NVDA", "AMD", "AVGO", "INTC", "TSM"] },
  { id: "consumerElectronics", name: "消费电子", aShareBoardCode: "BK1037", usSymbols: ["AAPL", "DELL", "HPQ", "LOGI"] },
  { id: "software", name: "软件开发", aShareBoardCode: "BK0737", usSymbols: ["MSFT", "ORCL", "CRM", "ADBE", "NOW"] },
  { id: "telecomEquipment", name: "通信设备", aShareBoardCode: "BK0448", usSymbols: ["CSCO", "ANET", "MSI", "JNPR"] },
  { id: "bank", name: "银行", aShareBoardCode: "BK1283", usSymbols: ["JPM", "BAC", "C", "WFC", "GS"] },
  { id: "foodBeverage", name: "食品饮料", aShareBoardCode: "BK0438", usSymbols: ["KO", "PEP", "MDLZ", "KHC", "GIS"] },
  { id: "auto", name: "汽车", aShareBoardCode: "BK1211", usSymbols: ["TSLA", "GM", "F", "RIVN"] },
  { id: "solar", name: "光伏设备", aShareBoardCode: "BK1031", usSymbols: ["ENPH", "FSLR", "SEDG", "RUN"] },
  { id: "pharma", name: "医药生物", aShareBoardCode: "BK1216", usSymbols: ["LLY", "UNH", "JNJ", "ABBV", "MRK"] },
  { id: "oilGas", name: "石油石化", aShareBoardCode: "BK0464", usSymbols: ["XOM", "CVX", "COP", "SLB", "EOG"] },
];

export interface ThemeBoardQuote {
  readonly name: string;
  readonly change: number;
}

export interface ThemeUsQuote {
  readonly symbol: string;
  readonly name: string;
  readonly change: number;
  /** 总市值（亿美元）。缺失或非法的成分股一律剔除，不参与加权。 */
  readonly marketCap: number;
}

export interface ThemeComparisonRow {
  readonly id: string;
  readonly name: string;
  readonly aShare?: ThemeBoardQuote | undefined;
  readonly us?: { readonly change: number; readonly constituents: readonly ThemeUsQuote[] } | undefined;
  /** A 股涨跌幅 − 美股涨跌幅；任一侧缺失时为 `undefined`，不伪造 0。 */
  readonly spread?: number | undefined;
}

export interface ThemeComparisonData {
  readonly rows: readonly ThemeComparisonRow[];
  // 抓取失败的侧（网络错误/响应形状非法/无有效数据）；全部成功时缺省。
  // 用于区分「上游无数据」与「抓取失败」，避免错误全吞后与无数据不可区分。
  readonly failedSides?: readonly ("aShare" | "usStock")[];
  readonly errors?: {
    readonly aShare?: string;
    readonly usStock?: string;
  };
}

/**
 * 纯聚合：把两侧原始报价按主题映射合成为对照行。
 * 抽成独立函数是为了能脱离网络直接做单元测试。
 */
export function buildThemeRows(
  definitions: readonly ThemeDefinition[],
  boards: ReadonlyMap<string, ThemeBoardQuote>,
  usQuotes: ReadonlyMap<string, ThemeUsQuote>
): ThemeComparisonRow[] {
  return definitions.map((def) => {
    const board = boards.get(def.aShareBoardCode);
    const aShare = board && Number.isFinite(board.change) ? board : undefined;

    // 市值缺失/非法的成分股直接剔除：若用 `|| 0` 兜底，该股会在加权中凭空获得 0 权重，
    // 等于把「上游未供数」伪装成「市值真的为零」（AGENTS.md §5.5）。
    const constituents = def.usSymbols
      .map((symbol) => usQuotes.get(symbol))
      .filter((q): q is ThemeUsQuote =>
        q !== undefined && Number.isFinite(q.marketCap) && q.marketCap > 0 && Number.isFinite(q.change)
      );

    let us: ThemeComparisonRow["us"];
    if (constituents.length > 0) {
      const totalCap = constituents.reduce((sum, q) => sum + q.marketCap, 0);
      const weighted = constituents.reduce((sum, q) => sum + q.change * q.marketCap, 0) / totalCap;
      us = { change: weighted, constituents };
    }

    const spread = aShare && us ? aShare.change - us.change : undefined;
    return { id: def.id, name: def.name, aShare, us, spread };
  });
}

const BOARD_FIELDS = "f2,f3,f6,f12,f14";
const BOARD_REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  Referer: "https://quote.eastmoney.com/",
};

// 严格全串数值解析：容忍 number 与纯数字字符串，拒绝 "12abc"、"-"、NaN、Infinity
function strictNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.trim().replace(/,/g, "");
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

interface SideResult<T> {
  readonly map: Map<string, T>;
  readonly error?: string;
}

async function fetchBoards(
  definitions: readonly ThemeDefinition[],
  options: CryptoNetworkOptions
): Promise<SideResult<ThemeBoardQuote>> {
  const result = new Map<string, ThemeBoardQuote>();
  const requested = new Set(definitions.map((d) => d.aShareBoardCode));
  const secids = definitions.map((d) => `90.${d.aShareBoardCode}`).join(",");
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&secids=${secids}&fields=${BOARD_FIELDS}`;

  try {
    const resp = await smartNetworkGet<{
      data?: { diff?: unknown };
    }>(url, options, { headers: BOARD_REQUEST_HEADERS, timeout: 12000 });

    const diff: unknown = resp.data?.data?.diff;
    // 东财 diff 有时返回数组、有时返回以序号为键的对象（dict），两种形态都要解析，
    // 不能因形态差异把整侧置空。
    let entries: unknown[];
    if (Array.isArray(diff)) {
      entries = diff;
    } else if (diff && typeof diff === "object") {
      entries = Object.values(diff as Record<string, unknown>);
    } else {
      const msg = "A 股板块响应缺少 diff 字段或形状非法";
      logger.error(`[ThemeService] ${msg}`);
      return { map: result, error: msg };
    }

    for (const raw of entries) {
      // 元素 null/非对象跳过，不整侧崩溃
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { f12?: unknown; f14?: unknown; f3?: unknown };
      const code = typeof item.f12 === "string" ? item.f12.trim() : "";
      // 身份核对：只接受请求集内的板块代码
      if (!code || !requested.has(code)) continue;
      const change = strictNum(item.f3);
      if (change === undefined) continue;
      const name = typeof item.f14 === "string" && item.f14.trim() ? item.f14.trim() : code;
      result.set(code, { name, change });
    }
    if (result.size === 0) {
      const msg = "A 股板块响应无有效数据";
      logger.error(`[ThemeService] ${msg}`);
      return { map: result, error: msg };
    }
  } catch (err) {
    const msg = `A 股板块行情获取失败: ${String((err as Error)?.message || err)}`;
    logger.error(`[ThemeService] ${msg}`);
    return { map: result, error: msg };
  }
  return { map: result };
}

async function fetchUsQuotes(
  definitions: readonly ThemeDefinition[],
  options: CryptoNetworkOptions
): Promise<SideResult<ThemeUsQuote>> {
  const result = new Map<string, ThemeUsQuote>();
  const symbols = [...new Set(definitions.flatMap((d) => d.usSymbols))];
  if (symbols.length === 0) return { map: result };
  const requested = new Set(symbols.map((x) => x.toUpperCase()));

  const url = `https://qt.gtimg.cn/q=${symbols.map((s) => `s_us${s}`).join(",")}`;
  try {
    const resp = await smartNetworkGet<ArrayBuffer>(url, options, { responseType: "arraybuffer", timeout: 12000 });
    const text = decodeGbk(resp.data);

    for (const line of text.split(";")) {
      const match = line.trim().match(/="([^"]+)"/);
      if (!match || !match[1]) continue;
      const p = match[1].split("~");
      // p[8] 为总市值（亿美元），必须先过长度守卫再用可选解析
      if (p.length <= 8) continue;

      const rawCode = p[2] || "";
      const symbol = (rawCode.split(".")[0] || "").toUpperCase();
      // 身份核对：返回代码必须在请求集内，防止串话/错位入账
      if (!symbol || !requested.has(symbol)) continue;
      if (result.has(symbol)) continue;

      // 严格全串解析："12abc" 一律拒绝，不用 parseFloat 截断入账
      const change = strictNum(p[5]);
      const marketCap = strictNum(p[8]);
      if (change === undefined || marketCap === undefined || marketCap <= 0) continue;

      result.set(symbol, { symbol, name: p[1] || symbol, change, marketCap });
    }
    if (result.size === 0) {
      const msg = "美股代表股响应无有效数据";
      logger.error(`[ThemeService] ${msg}`);
      return { map: result, error: msg };
    }
  } catch (err) {
    const msg = `美股代表股行情获取失败: ${String((err as Error)?.message || err)}`;
    logger.error(`[ThemeService] ${msg}`);
    return { map: result, error: msg };
  }
  return { map: result };
}

export interface ThemeFetchOptions {
  readonly aShare: CryptoNetworkOptions;
  readonly usStock: CryptoNetworkOptions;
}

/**
 * 拉取两侧行情并合成为主题对照数据。
 * 两侧请求并发发起、各自 catch 降级：任一侧失败只让该侧置空，不拖累另一侧。
 * A 股与美股走各自的板块网络模式（§ 配置与状态流：板块独立代理设置）。
 */
export async function fetchThemeComparison(options: ThemeFetchOptions): Promise<ThemeComparisonData> {
  const [boards, usQuotes] = await Promise.all([
    fetchBoards(THEME_DEFINITIONS, options.aShare),
    fetchUsQuotes(THEME_DEFINITIONS, options.usStock),
  ]);
  const rows = buildThemeRows(THEME_DEFINITIONS, boards.map, usQuotes.map);
  const failedSides: ("aShare" | "usStock")[] = [];
  if (boards.error) failedSides.push("aShare");
  if (usQuotes.error) failedSides.push("usStock");
  if (failedSides.length === 0) return { rows };
  return {
    rows,
    failedSides,
    errors: {
      ...(boards.error ? { aShare: boards.error } : {}),
      ...(usQuotes.error ? { usStock: usQuotes.error } : {}),
    },
  };

}
