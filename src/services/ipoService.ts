// src/services/ipoService.ts
import * as vscode from "vscode";
import type { IpoItem, IpoReminderConfig } from "../types/index.ts";
import { smartNetworkGet } from "./network.ts";
import { logger } from "../utils/logger.ts";
import { readConfig } from "../utils/config.ts";
import { showInfoMessage, showInfoMessageWithActions } from "../utils/feedback.ts";
import {
  beijingFormatter,
  beijingDateFormatter,
  getZonedDateString,
  getZonedTimeParts,
  isAShareHoliday,
  isHKHoliday,
} from "../utils/marketHours.ts";
import { inferAShareExchange } from "../utils/symbolIdentity.ts";

export interface IpoFilterOptions {
  includeAShare?: boolean;
  includeConvertibleBond?: boolean;
  includeHkShare?: boolean;
}

/** 东方财富 A 股新股申购日历接口 */
export const EASTMONEY_A_IPO_URL =
  "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_APP_IPOAPPLY&columns=SECURITY_CODE,SECURITY_NAME,APPLY_CODE,ISSUE_PRICE,APPLY_DATE,ONLINE_APPLY_UPPER,MARKET&pageSize=50&sortColumns=APPLY_DATE&sortTypes=-1";

/** 东方财富 A 股可转债申购日历接口 */
export const EASTMONEY_CB_URL =
  "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_BOND_CB_LIST&columns=SECURITY_CODE,SECURITY_NAME_ABBR,CORRECODE,CORRECODE_NAME_ABBR,SECURITY_SHORT_NAME,CONVERT_STOCK_CODE,PUBLIC_START_DATE,ISSUE_PRICE&pageSize=50&sortColumns=PUBLIC_START_DATE&sortTypes=-1";

/** 东方财富港股新股日历页面 (原生 HTTPS) */
export const EASTMONEY_HK_IPO_URL = "https://hk.eastmoney.com/ipolist.html";

export const GLOBAL_STATE_LAST_IPO_REMIND_KEY = "marketlens.lastIpoRemindDate";

/** 打新服务运行时状态：集中管理模块级可变状态，便于统一重置与测试隔离。 */
interface IpoRuntimeState {
  /** 内存缓存：记录当天抓取的全量申购列表，避免单日重复请求 */
  cachedIpoDate: string | undefined;
  cachedIpoItems: IpoItem[] | undefined;
  // 缓存写入时刻（毫秒）：当日缓存加 TTL，过期重抓，避免全天锁死旧数据
  cachedFetchedAt: number | undefined;
  fetchGeneration: number;
  /** 在途中单例任务锁：彻底杜绝激活瞬间多入口并发重复弹窗 (IPO-13) */
  inFlightCheck: Promise<void> | null;
  /** 手动「今日打新」的独立在途锁（与自动锁分离，避免手动命令被在途自动任务吞掉） */
  manualInFlightCheck: Promise<void> | null;
}

// 当日缓存 TTL：30 分钟；手动刷新绕过缓存（forceRefresh）
const IPO_CACHE_TTL_MS = 30 * 60 * 1000;
// 东财分页：pageSize=50，pageNumber 递增，上限 10 页防止异常响应无限翻页
const IPO_PAGE_SIZE = 50;
const IPO_MAX_PAGES = 10;

const state: IpoRuntimeState = {
  cachedIpoDate: undefined,
  cachedIpoItems: undefined,
  cachedFetchedAt: undefined,
  fetchGeneration: 0,
  inFlightCheck: null,
  manualInFlightCheck: null,
};

/** 重置缓存（供测试、配置变更与手动刷新使用） */
export function resetIpoCache(): void {
  state.fetchGeneration++;
  state.cachedIpoDate = undefined;
  state.cachedIpoItems = undefined;
  state.cachedFetchedAt = undefined;
}

/** 测试辅助注入缓存（供单元测试注入 mock 数据，避免直连外网） */
export function setCachedIpoForTesting(items: IpoItem[], dateStr?: string): void {
  state.fetchGeneration++;
  state.cachedIpoDate = dateStr || getBeijingTodayString();
  state.cachedIpoItems = [...items];
  state.cachedFetchedAt = Date.now();
}

/** 获取北京时间今日日期字符串 (YYYY-MM-DD) */
export function getBeijingTodayString(date: Date = new Date()): string {
  return getZonedDateString(beijingDateFormatter, date);
}

/** 获取网络出网参数（尊重用户板块配置与 proxyUrl） */
function getNetworkOptions(custom?: { mode?: "direct" | "proxy"; proxyUrl?: string }): {
  mode: "direct" | "proxy";
  proxyUrl?: string;
} {
  if (custom?.mode) {
    const res: { mode: "direct" | "proxy"; proxyUrl?: string } = { mode: custom.mode };
    if (custom.proxyUrl !== undefined) {
      res.proxyUrl = custom.proxyUrl;
    }
    return res;
  }
  const config = readConfig();
  const mode: "direct" | "proxy" = config.aShare?.networkMode === "proxy" ? "proxy" : "direct";
  const res: { mode: "direct" | "proxy"; proxyUrl?: string } = { mode };
  const pUrl = config.aShare?.proxyUrl || config.proxyUrl;
  if (pUrl) {
    res.proxyUrl = pUrl;
  }
  return res;
}

// 字段严格提取：字符串 trim 后非空、有限数字转字符串，其余（null/对象/布尔）一律空串
function strField(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

// 价格严格解析：有限正数（number 或纯数字字符串）才入账，非有限/占位返回 undefined
function priceField(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : undefined;
  if (typeof v === "string") {
    const t = v.trim();
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return undefined;
    const n = Number(t);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

// 东财 datacenter 分页拉取：常量 URL 为第一页模板，内部拼 pageNumber 递增。
// 停止条件：本页返回 < pageSize、为空、或本页最旧日期已早于目标日（按日期降序，
// 后续页只会更旧）、或达到上限页数。元素形状由调用方逐条守卫。
async function fetchEastmoneyPaged(
  baseUrl: string,
  dateField: string,
  targetDateStr: string,
  opts: { mode: "direct" | "proxy"; proxyUrl?: string }
): Promise<Array<Record<string, unknown>>> {
  const all: Array<Record<string, unknown>> = [];
  for (let page = 1; page <= IPO_MAX_PAGES; page++) {
    const url = `${baseUrl}&pageNumber=${page}`;
    const res = await smartNetworkGet<{ result?: { data?: unknown } }>(url, opts, { timeout: 6000 });
    const data: unknown = res.data?.result?.data;
    if (!Array.isArray(data)) break;
    if (data.length === 0) break;
    for (const raw of data) {
      if (raw && typeof raw === "object") all.push(raw as Record<string, unknown>);
    }
    if (data.length < IPO_PAGE_SIZE) break;
    // 本页最旧（末条）日期已早于目标日：目标日数据已全部覆盖，停止翻页
    const lastRaw: unknown = data[data.length - 1];
    const lastDate =
      lastRaw && typeof lastRaw === "object"
        ? strField((lastRaw as Record<string, unknown>)[dateField]).slice(0, 10)
        : "";
    if (lastDate && lastDate < targetDateStr) break;
  }
  return all;
}

// 抓取 A 股今日新股申购列表
export async function fetchAShareIpos(
  targetDateStr: string,
  networkOpts?: { mode?: "direct" | "proxy"; proxyUrl?: string }
): Promise<IpoItem[]> {
  const opts = getNetworkOptions(networkOpts);
  const data = await fetchEastmoneyPaged(EASTMONEY_A_IPO_URL, "APPLY_DATE", targetDateStr, opts);

  const items: IpoItem[] = [];
  const seen = new Set<string>();
  for (const raw of data) {
    const applyDate = strField(raw.APPLY_DATE).slice(0, 10);
    if (applyDate !== targetDateStr) continue;
    const code = strField(raw.SECURITY_CODE);
    const name = strField(raw.SECURITY_NAME);
    // 元素字段非法（缺代码/名称）跳过，不整源失败
    if (!code || !name) continue;
    if (seen.has(code)) continue;
    seen.add(code);
    const applyCode = strField(raw.APPLY_CODE) || code;
    const price = priceField(raw.ISSUE_PRICE);
    const upper = priceField(raw.ONLINE_APPLY_UPPER) ?? 0;
    const limitStr = upper > 0 ? `${(upper / 10000).toFixed(2)}万股` : undefined;
    let market = strField(raw.MARKET) || undefined;
    if (!market && /^\d{6}$/.test(code)) {
      const ex = inferAShareExchange(code);
      market = ex === "bj" ? "北交所" : ex === "sh" ? "上交所" : "深交所";
    }

    items.push({
      type: "A_SHARE",
      code,
      name,
      applyCode,
      price,
      applyDate,
      limitOrLots: limitStr,
      detail: market,
    });
  }
  return items;
}

// 抓取 A 股今日可转债申购列表
export async function fetchConvertibleBonds(
  targetDateStr: string,
  networkOpts?: { mode?: "direct" | "proxy"; proxyUrl?: string }
): Promise<IpoItem[]> {
  const opts = getNetworkOptions(networkOpts);
  const data = await fetchEastmoneyPaged(EASTMONEY_CB_URL, "PUBLIC_START_DATE", targetDateStr, opts);

  const items: IpoItem[] = [];
  const seen = new Set<string>();
  for (const raw of data) {
    const pubDate = strField(raw.PUBLIC_START_DATE).slice(0, 10);
    if (pubDate !== targetDateStr) continue;
    const code = strField(raw.SECURITY_CODE);
    const name = strField(raw.SECURITY_NAME_ABBR) || strField(raw.CORRECODE_NAME_ABBR);
    if (!code || !name) continue;
    if (seen.has(code)) continue;
    seen.add(code);
    const applyCode = strField(raw.CORRECODE) || undefined;
    // 缺失/非有限时不伪造假值
    const price = priceField(raw.ISSUE_PRICE);
    const stockName = strField(raw.SECURITY_SHORT_NAME) || undefined;
    const stockCode = strField(raw.CONVERT_STOCK_CODE) || undefined;
    const detail = stockName ? `正股: ${stockName}${stockCode ? ` (${stockCode})` : ""}` : undefined;

    items.push({
      type: "CONVERTIBLE_BOND",
      code,
      name,
      applyCode,
      price,
      applyDate: pubDate,
      detail,
    });
  }
  return items;
}

/** 解析港股表格行提取正在招股或今日可申购的新股 */
export function parseHkIpoHtml(html: string, targetDateStr: string): IpoItem[] {
  const rowRegex =
    /<tr>\s*<td><span>\d+<\/span><\/td>\s*<td>\s*<a[^>]*>([^<]+)<\/a>\s*<\/td>\s*<td>\s*<a[^>]*>([^<]+)<\/a>\s*<\/td>\s*<td><span>([^<]*)<\/span><\/td>\s*<td><span>([^<]*)<\/span><\/td>\s*<td><span>([^<]*)<\/span><\/td>\s*<td><span>([^<]*)<\/span><\/td>\s*<td><span>([^<]*)<\/span><\/td>\s*<\/tr>/gi;

  const items: IpoItem[] = [];
  let match: RegExpExecArray | null;

  while ((match = rowRegex.exec(html)) !== null) {
    const code = match[1]?.trim() || "";
    const name = match[2]?.trim() || "";
    const price = match[3]?.trim() || "";
    const shares = match[4]?.trim() || "";
    const fund = match[5]?.trim() || "";
    const applyDate = match[6]?.trim() || "";
    const listingDate = match[7]?.trim() || "";

    // 港股招股日判定：若当天处于有效招股区间（start~end），或当天即为招股起始日 (IPO-3)
    let isApplicable = false;
    if (applyDate.includes("~") || applyDate.includes("～")) {
      const [start, end] = applyDate.split(/[~～]/).map((s) => s.trim());
      if (start && end && targetDateStr >= start && targetDateStr <= end) {
        isApplicable = true;
      }
    } else if (applyDate && applyDate === targetDateStr) {
      isApplicable = true;
    }

    if (isApplicable && code) {
      const detailParts: string[] = [];
      if (fund) detailParts.push(`募资: ${fund}`);
      if (shares) detailParts.push(`发行量: ${shares}股`);
      if (listingDate) detailParts.push(`上市日: ${listingDate}`);

      items.push({
        type: "HK_STOCK",
        code,
        name,
        price: price ? `${price}港元` : undefined,
        applyDate,
        // 港股无个人申购上限概念，原字段为全盘招股数，收敛至 detail 避免误导 (IPO-4)
        limitOrLots: undefined,
        detail: detailParts.join(" · "),
      });
    }
  }

  return items;
}

/** 抓取港股今日处于招股中的新股 */
export async function fetchHkIpos(
  targetDateStr: string,
  networkOpts?: { mode?: "direct" | "proxy"; proxyUrl?: string }
): Promise<IpoItem[]> {
  const opts = getNetworkOptions(networkOpts);
  const res = await smartNetworkGet<string>(EASTMONEY_HK_IPO_URL, opts, { timeout: 8000 });
  const html = typeof res.data === "string" ? res.data : String(res.data || "");
  return parseHkIpoHtml(html, targetDateStr);
}

/** 全量聚合抓取今日可申购标的并返回网络执行状态 (IPO-2 / IPO-5) */
export async function fetchTodayIposWithStatus(
  options: IpoFilterOptions = { includeAShare: true, includeConvertibleBond: true, includeHkShare: true },
  date: Date = new Date(),
  forceRefresh: boolean = false
): Promise<{ items: IpoItem[]; fetchFailed: boolean }> {
  // 三项全关：直接返回空，绝不全量抓取浪费请求
  if (
    options.includeAShare === false &&
    options.includeConvertibleBond === false &&
    options.includeHkShare === false
  ) {
    return { items: [], fetchFailed: false };
  }
  const targetDateStr = getBeijingTodayString(date);

  // 当日缓存命中条件：日期一致 + 未超 TTL + 非手动强制刷新 (IPO-5)
  if (
    !forceRefresh &&
    state.cachedIpoDate === targetDateStr &&
    state.cachedIpoItems !== undefined &&
    state.cachedFetchedAt !== undefined &&
    date.getTime() - state.cachedFetchedAt < IPO_CACHE_TTL_MS
  ) {
    return { items: filterIpoItems(state.cachedIpoItems, options), fetchFailed: false };
  }

  const currentGen = state.fetchGeneration;
  const netOpts = getNetworkOptions();
  let fetchFailed = false;

  const aShareHoliday = isAShareHoliday(date);
  const hkHoliday = isHKHoliday(date);

  // 始终完整抓取未休市市场，确保同日设置变动后缓存不会永久缺失
  const tasks: [Promise<IpoItem[]>, Promise<IpoItem[]>, Promise<IpoItem[]>] = [
    !aShareHoliday
      ? fetchAShareIpos(targetDateStr, netOpts).catch((err) => {
          fetchFailed = true;
          logger.debug("[ipoService] fetchAShareIpos failed", err);
          return [];
        })
      : Promise.resolve([]),
    !aShareHoliday
      ? fetchConvertibleBonds(targetDateStr, netOpts).catch((err) => {
          fetchFailed = true;
          logger.debug("[ipoService] fetchConvertibleBonds failed", err);
          return [];
        })
      : Promise.resolve([]),
    !hkHoliday
      ? fetchHkIpos(targetDateStr, netOpts).catch((err) => {
          fetchFailed = true;
          logger.debug("[ipoService] fetchHkIpos failed", err);
          return [];
        })
      : Promise.resolve([]),
  ];

  const [aShares, bonds, hkStocks] = await Promise.all(tasks);
  const allItems = [...aShares, ...bonds, ...hkStocks];

  // 若在抓取期间缓存已被重置或注入测试数据，则丢弃本次网络结果 (IPO-5)
  if (currentGen !== state.fetchGeneration) {
    return {
      items: state.cachedIpoItems ? filterIpoItems(state.cachedIpoItems, options) : [],
      fetchFailed,
    };
  }

  // 仅全部来源成功才写入当日缓存：局部失败若被锁定为全日结果，失败板块当日将永不补抓
  if (!fetchFailed) {
    state.cachedIpoDate = targetDateStr;
    state.cachedIpoItems = allItems;
    state.cachedFetchedAt = date.getTime();
  }

  return { items: filterIpoItems(allItems, options), fetchFailed };
}

/** 全量聚合抓取今日可申购标的（支持内存缓存） */
export async function fetchTodayIpos(
  options: IpoFilterOptions = { includeAShare: true, includeConvertibleBond: true, includeHkShare: true },
  date: Date = new Date(),
  forceRefresh: boolean = false
): Promise<IpoItem[]> {
  const { items } = await fetchTodayIposWithStatus(options, date, forceRefresh);
  return items;
}

/** 按选项过滤标的 */
function filterIpoItems(items: IpoItem[], options: IpoFilterOptions): IpoItem[] {
  return items.filter((item) => {
    if (item.type === "A_SHARE" && options.includeAShare === false) return false;
    if (item.type === "CONVERTIBLE_BOND" && options.includeConvertibleBond === false) return false;
    if (item.type === "HK_STOCK" && options.includeHkShare === false) return false;
    return true;
  });
}

/** 判断当前北京时间是否处于交易日 09:15 ~ 15:00 申购窗口期 */
export function isWithinIpoWindow(date: Date = new Date()): boolean {
  const { day, totalMinutes } = getZonedTimeParts(beijingFormatter, date);
  // 周六 (6) 或周日 (0) 闭市
  if (day === 0 || day === 6) {
    return false;
  }
  // 两地同时节假日休市
  if (isAShareHoliday(date) && isHKHoliday(date)) {
    return false;
  }
  // 09:15 ~ 15:00
  return totalMinutes >= 9 * 60 + 15 && totalMinutes <= 15 * 60;
}

/**
 * 弹出 QuickPick 展示申购详情，并支持点击复制
 */
export async function showIpoDetailQuickPick(
  items: IpoItem[],
  isBossKeyOrMaskActive?: () => boolean
): Promise<void> {
  // 发射前脱敏守卫 (IPO-1)
  if (isBossKeyOrMaskActive && isBossKeyOrMaskActive()) {
    return;
  }

  if (items.length === 0) {
    showInfoMessage("今日暂无可申购的新股或可转债。");
    return;
  }

  const pickItems = items.map((it) => {
    const typeLabel =
      it.type === "A_SHARE" ? "A股新股" : it.type === "CONVERTIBLE_BOND" ? "可转债" : "港股IPO";
    const icon = it.type === "A_SHARE" ? "$(tag)" : it.type === "CONVERTIBLE_BOND" ? "$(credit-card)" : "$(globe)";

    const label = `${icon} [${typeLabel}] ${it.name} (${it.code})`;
    const descParts: string[] = [];
    if (it.applyCode && it.applyCode !== it.code) {
      descParts.push(`申购代码: ${it.applyCode}`);
    }
    if (it.price !== undefined) {
      descParts.push(`发行价: ${typeof it.price === "number" ? `${it.price}元` : it.price}`);
    }
    if (it.limitOrLots) {
      descParts.push(`上限: ${it.limitOrLots}`);
    }

    const detailParts: string[] = [];
    if (it.applyDate) {
      detailParts.push(`申购日: ${it.applyDate}`);
    }
    if (it.detail) {
      detailParts.push(it.detail);
    }

    return {
      label,
      description: descParts.join(" · "),
      detail: detailParts.join(" · "),
      item: it,
    };
  });

  const selected = await vscode.window.showQuickPick(pickItems, {
    placeHolder: `今日共有 ${items.length} 只标的可申购（回车可复制标的信息）`,
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });

  if (selected) {
    if (isBossKeyOrMaskActive && isBossKeyOrMaskActive()) {
      return;
    }
    const it = selected.item;
    const priceStr = it.price !== undefined ? ` 发行价: ${typeof it.price === "number" ? `${it.price}元` : it.price}` : "";
    const textToCopy = `${it.name} (${it.code}) 申购代码: ${it.applyCode || it.code}${priceStr}`;
    await vscode.env.clipboard.writeText(textToCopy);
    showInfoMessage(`已复制申购信息至剪贴板：${textToCopy}`);
  }
}

/**
 * 核心提醒调度入口：
 * - 自动模式：检查配置、交易日、时段、老板键，当天仅提醒一次
 * - 手动模式：立即执行抓取并展示
 * - 支持时间注入与单例在途互斥 (IPO-13 / IPO-14)
 */
export async function checkAndTriggerIpoReminder(
  globalState: vscode.Memento,
  isBossKeyOrMaskActive: () => boolean,
  manual: boolean = false,
  now: Date = new Date()
): Promise<void> {
  if (manual) {
    // 手动入口独立取锁、独立执行：即便此刻自动检查正在网络在途，也要保证
    // showIpoDetailQuickPick（或「今日暂无」提示）一定到达用户。
    if (state.manualInFlightCheck) {
      return state.manualInFlightCheck;
    }
    const manualTask = doCheckAndTriggerIpoReminder(globalState, isBossKeyOrMaskActive, true, now);
    state.manualInFlightCheck = manualTask;
    try {
      await manualTask;
    } finally {
      state.manualInFlightCheck = null;
    }
    return;
  }

  if (state.inFlightCheck) {
    return state.inFlightCheck;
  }
  state.inFlightCheck = doCheckAndTriggerIpoReminder(globalState, isBossKeyOrMaskActive, false, now);
  try {
    await state.inFlightCheck;
  } finally {
    state.inFlightCheck = null;
  }
}

async function doCheckAndTriggerIpoReminder(
  globalState: vscode.Memento,
  isBossKeyOrMaskActive: () => boolean,
  manual: boolean,
  now: Date
): Promise<void> {
  const config = readConfig();
  const ipoConfig: IpoReminderConfig = config.ipoReminder || {
    enabled: true,
    includeAShare: true,
    includeConvertibleBond: true,
    includeHkShare: true,
  };

  if (!manual && !ipoConfig.enabled) {
    return;
  }

  const todayStr = getBeijingTodayString(now);

  // 自动模式下进行窗口期与频次检查
  if (!manual) {
    if (!isWithinIpoWindow(now)) {
      return;
    }

    const lastRemindedDate = globalState.get<string>(GLOBAL_STATE_LAST_IPO_REMIND_KEY);
    if (lastRemindedDate === todayStr) {
      return;
    }

    // 老板键或专注打码激活期间不打扰，等待下个周期 (IPO-1)
    if (isBossKeyOrMaskActive()) {
      return;
    }
  }

  // 板块总控联动：若用户整体关闭了 A 股或港股，则连带排除对应打新 (IPO-6)
  const effectiveOptions: IpoFilterOptions = {
    includeAShare: ipoConfig.includeAShare && (config.aShare?.enabled !== false),
    includeConvertibleBond: ipoConfig.includeConvertibleBond && (config.aShare?.enabled !== false),
    includeHkShare: ipoConfig.includeHkShare && (config.hkStock?.enabled !== false),
  };

  // 有效选项全关（打新开关或板块总控全关）：不抓取。
  // 手动时保持既有「今日暂无」提示路径；自动时静默返回且不消耗当日提醒配额。
  if (
    effectiveOptions.includeAShare === false &&
    effectiveOptions.includeConvertibleBond === false &&
    effectiveOptions.includeHkShare === false
  ) {
    if (manual) {
      showInfoMessage("今日暂无可申购的新股或可转债。");
    }
    return;
  }

  // 手动刷新绕过当日缓存 TTL，强制重抓
  const { items, fetchFailed } = await fetchTodayIposWithStatus(effectiveOptions, now, manual);

  if (items.length === 0) {
    if (manual) {
      showInfoMessage("今日暂无可申购的新股或可转债。");
    } else if (!fetchFailed) {
      // 仅在明确抓取成功且确实无任何打新标的时，才记录当日已检测，避免因网络错误耗尽配额 (IPO-2)
      await globalState.update(GLOBAL_STATE_LAST_IPO_REMIND_KEY, todayStr);
    }
    return;
  }

  if (manual) {
    await showIpoDetailQuickPick(items, isBossKeyOrMaskActive);
    return;
  }

  // 发射时刻老板键再确认（消除网络耗时期间 Alt+M 的竞态穿透）(IPO-1)
  if (isBossKeyOrMaskActive()) {
    return;
  }

  // 统计各类数量
  const aCount = items.filter((i) => i.type === "A_SHARE").length;
  const cbCount = items.filter((i) => i.type === "CONVERTIBLE_BOND").length;
  const hkCount = items.filter((i) => i.type === "HK_STOCK").length;

  const summaryParts: string[] = [];
  if (aCount > 0) summaryParts.push(`${aCount} 只 A股新股`);
  if (cbCount > 0) summaryParts.push(`${cbCount} 只可转债`);
  if (hkCount > 0) summaryParts.push(`${hkCount} 只港股IPO`);

  const notificationMsg = `🔔 MarketLens 今日申购提醒：今日有 ${summaryParts.join("、")} 正在申购！`;

  // 弹出前记录已提醒，防止后续快速轮询重复弹出 (IPO-13)
  await globalState.update(GLOBAL_STATE_LAST_IPO_REMIND_KEY, todayStr);

  const viewAction = "查看详情";
  const dismissAction = "今日不再提醒";

  const action = await showInfoMessageWithActions(notificationMsg, viewAction, dismissAction);
  if (action === viewAction) {
    // 点击查看详情时再次守卫 (IPO-1)
    if (!isBossKeyOrMaskActive()) {
      await showIpoDetailQuickPick(items, isBossKeyOrMaskActive);
    }
  }
}
