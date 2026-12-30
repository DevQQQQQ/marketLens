// src/utils/format.ts
// 面向展示层的纯格式化与转义出口（Webview / Tooltip / 状态栏共用）。
// 转义规则一旦放宽就是 XSS 与隐私泄漏面，
// 独立成模块便于用契约测试锁死，不与行情与配置逻辑混在同一文件里。

import type { MarketItem } from "../types";

export type ColorScheme = "greenUpRedDown" | "redUpGreenDown";

/**
 * 根据涨跌幅及配色方案解析对应的颜色提示符号与主题色
 * - redUpGreenDown (默认，国内A股传统习惯): 涨为红，跌为绿
 * - greenUpRedDown (国际习惯): 涨为绿，跌为红
 * - colorNeutral (中性脱敏): 使用中性点号，不暴露红绿
 */
export function resolveTrendColors(
  changePercent: number,
  colorNeutral: boolean = false,
  colorScheme: ColorScheme = "redUpGreenDown"
): {
  colorHint: string;
  themeColor: "charts.green" | "charts.red" | undefined;
  isUp: boolean;
} {
  const isUp = changePercent >= 0;
  if (colorNeutral) {
    return {
      colorHint: "•",
      themeColor: undefined,
      isUp,
    };
  }
  const isRedUp = colorScheme === "redUpGreenDown";
  const upColor = isRedUp ? "charts.red" : "charts.green";
  const downColor = isRedUp ? "charts.green" : "charts.red";
  const upEmoji = isRedUp ? "🔴" : "🟢";
  const downEmoji = isRedUp ? "🟢" : "🔴";

  return {
    colorHint: isUp ? upEmoji : downEmoji,
    themeColor: isUp ? upColor : downColor,
    isUp,
  };
}

/**
 * 健壮的 HTML 实体转义函数，防御 XSS 与属性引号逃逸 (CWE-79)
 */
export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) {
    return "";
  }
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Markdown 行内文本消毒（Tooltip / 卡片标题用）。
 *
 * 存在理由：树节点与状态栏 Tooltip 走 `MarkdownString` 渲染，`supportHtml=false` 只挡住 HTML，
 * 挡不住 Markdown 链接语法。而 Tooltip 里的标的名来自行情接口与 DexScreener 报文（外部可控），
 * 若不转义方括号，报文就能自行拼出 `[文案](command:...)` 或外链（AGENTS.md §5.4）。
 * 先折叠换行（避免撑破标题行与表格行），再转义 HTML 实体与 Markdown 强调/链接字符。
 */
export function escapeMarkdownInline(str: unknown): string {
  if (str === null || str === undefined) {
    return "";
  }
  const flat = String(str).replace(/[\r\n]+/g, " ");
  // 反斜杠必须一并转义，否则报文自带转义符会把后续插入的转义抵消；
  // 竖线防表格破行，* _ ~ 防强调/删除线注入，# 防标题注入。
  return escapeHtml(flat).replace(/([\\\x60\[\]|*_~#])/g, "\\$1");
}

/**
 * Markdown 代码段（反引号包裹）消毒：折叠换行并剥离反引号，防止报文提前闭合代码段后注入富文本。
 * 反引号无法在代码段内用反斜杠转义，因此只能删除。
 */
export function toMarkdownCodeSpan(str: unknown): string {
  const flat = String(str ?? "").replace(/[\r\n]+/g, " ").replace(/`/g, "");
  return `\`${flat}\``;
}

/**
 * 推导条目的计价货币（单一出口，§5.5）
 * 显式 currency 优先（行情解析层已按币对后缀如实标注：稳定币→USDT、BTC/ETH→
 * 计价资产、其他计价→undefined）。无显式值时仅法币市场可按类型推导；
 * 加密/链上标的计价未知时返回 undefined，禁止冒充 USDT 参与折算或展示，
 * 调用方须跳过折算并以无货币符号如实显示。侧边栏与持仓看板共用本函数。
 */
export function resolveQuoteCurrency(item: {
  currency?: MarketItem["currency"];
  type?: MarketItem["type"];
}): MarketItem["currency"] {
  if (item.currency) return item.currency;
  switch (item.type) {
    case "A_SHARE":
      return "CNY";
    case "HK_STOCK":
      return "HKD";
    case "US_STOCK":
      return "USD";
    default:
      return undefined;
  }
}

/**
 * 计价货币展示符号的单一出口（§5.5）：法币/U 本位用前缀符号，
 * BTC/ETH 计价资产无前缀、改用后缀（如 `0.05 BTC`），禁止把 BTC 计价伪装成美元。
 * 入参兼容原生币种桶的 string 键；未知币种（undefined）无符号，禁止冒充美元。
 */
export function currencyPrefix(cur: string | undefined): string {
  if (!cur) return "";
  if (cur === "CNY") return "¥";
  if (cur === "HKD") return "HK$";
  if (cur === "BTC" || cur === "ETH") return "";
  return "$";
}

export function currencySuffix(cur: string | undefined): string {
  return cur === "BTC" || cur === "ETH" ? ` ${cur}` : "";
}
