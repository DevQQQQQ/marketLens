import * as vscode from "vscode";
import type { MarketItem, WatchlistConfig, WatchConfigItem, PriceAlertItem, AlertsConfig, GroupSortMode, MarketSection } from "../types/index.ts";
import { resolveItemAssetType, isFundGroupName, resolveItemSection, resolveGroupSection } from "../utils/sectionResolve.ts";
import { resolveItemDisplayName } from "../utils/displayName.ts";
import { deriveTodayProfit } from "../utils/todayProfit.ts";
import { isGroupMarketClosed, isItemMarketClosed } from "../utils/marketClosed.ts";
import { buildGroupNodeId } from "../utils/treeNode.ts";
import { normalizeSymbolKey, stripMarketPrefix } from "../utils/symbolIdentity.ts";
import { resolveTrendColors, type ColorScheme, escapeMarkdownInline, toMarkdownCodeSpan, resolveQuoteCurrency, currencyPrefix, currencySuffix } from "../utils/format.ts";
import { isDisplayMasked, resolveStockTooltip, MASKED_TOOLTIP_TEXT } from "../utils/maskState.ts";
import { getProxyStatus } from "../services/network.ts";
import { DEFAULT_PROXY_PORT, stripProxyCredentials } from "../utils/proxyUrl.ts";
import { logger, describeErrorNameForLog } from "../utils/logger.ts";
import type { PortfolioSummary } from "../utils/portfolio.ts";
import {
  formatPortfolioAmount,
  formatFxSourceNote,
  formatFxDetailNote,
  deriveTodayProfitRate,
} from "../utils/portfolio.ts";
import { SECTION_DEFAULT_GROUP_NAMES } from "../utils/config.ts";

/**
 * 智能格式化价格（方案 A：微小单价优雅展示）
 * - >= 10: 2位小数（$581.70）
 * - 1 ~ 10: 3位小数（$9.876）
 * - 1e-8 ~ 1: 展开最多 8 位小数并修剪多余尾零（保证至少2位小数），例如 $0.4715, $0.00009045
 * - < 1e-8: 极微小价格回退科学计数法
 */
export function formatPrice(price: number, currency?: MarketItem["currency"]): string {
  if (!Number.isFinite(price) || price === 0) return "0.00";
  const isCryptoQuote = currency === "BTC" || currency === "ETH";
  // 计价未知（undefined）无货币符号，禁止冒充美元
  let sym = currency ? "$" : "";
  if (currency === "CNY") sym = "¥";
  else if (currency === "HKD") sym = "HK$";
  else if (isCryptoQuote) sym = "";

  const prefix = price < 0 ? `-${sym}` : sym;
  const suffix = isCryptoQuote ? ` ${currency}` : "";
  const abs = Math.abs(price);

  if (abs < 1e-8) return `${prefix}${abs.toExponential(4)}${suffix}`;
  if (abs < 0.0001) {
    const parts = abs.toFixed(8).split(".");
    const dec = parts[1]!.replace(/0+$/, "");
    return `${prefix}${parts[0]}.${dec}${suffix}`;
  }
  if (abs < 1) return `${prefix}${abs.toFixed(6)}${suffix}`;
  if (abs < 10) return `${prefix}${abs.toFixed(3)}${suffix}`;
  return `${prefix}${abs.toFixed(2)}${suffix}`;
}

/**
 * 格式化大数值（成交量 / 成交额 / 流动性）
 */
function formatLargeNumber(num: number | undefined, isVolume: boolean, currency?: MarketItem["currency"]): string {
  if (num === undefined || num === 0) return "--";

  const isCryptoQuote = currency === "BTC" || currency === "ETH";
  let prefix = "";
  if (!isVolume) {
    if (currency === "CNY") prefix = "¥";
    else if (currency === "HKD") prefix = "HK$";
    else if (!isCryptoQuote && currency) prefix = "$";
  }
  const suffix = !isVolume && isCryptoQuote ? ` ${currency}` : "";
  const unit = isVolume ? (currency === "CNY" || currency === "HKD" ? "股" : "") : "";

  if (currency === "CNY" || currency === "HKD") {
    if (num >= 1e12) {
      return `${prefix}${(num / 1e12).toFixed(2)} 万亿${unit}`.trim();
    }
    if (num >= 1e8) {
      return `${prefix}${(num / 1e8).toFixed(2)} 亿${unit}`.trim();
    }
    if (num >= 1e4) {
      return `${prefix}${(num / 1e4).toFixed(2)} 万${unit}`.trim();
    }
    return `${prefix}${num.toLocaleString()}${unit}`.trim();
  } else {
    if (num >= 1e12) {
      return `${prefix}${(num / 1e12).toFixed(2)}T${suffix} ${unit}`.trim();
    }
    if (num >= 1e9) {
      return `${prefix}${(num / 1e9).toFixed(2)}B${suffix} ${unit}`.trim();
    }
    if (num >= 1e6) {
      return `${prefix}${(num / 1e6).toFixed(2)}M${suffix} ${unit}`.trim();
    }
    if (num >= 1e3) {
      return `${prefix}${(num / 1e3).toFixed(2)}K${suffix} ${unit}`.trim();
    }
    return `${prefix}${num.toFixed(2)}${suffix} ${unit}`.trim();
  }
}

/**
 * 激活标识：每次扩展宿主加载（即扩展激活）生成一次。
 * 与 WatchlistProvider 的折叠会话序号共同构成分组节点的会话标识，
 * 保证「重载窗口」与「关闭侧边栏再打开」两种重开场景下，休市分组的节点 id 都会变化。
 */
const ACTIVATION_TAG = Date.now().toString(36);

/** 分组节点（基金 / A股 / 港股 / 美股 / Binance / Alpha） */
export class GroupItem extends vscode.TreeItem {
  public readonly groupName: string;
  public readonly children: StockItem[];
  public sortMode: GroupSortMode;
  public isClosed: boolean;
  public autoCollapse: boolean;
  public isProxySuspended: boolean;
  public proxyUrlHint?: string | undefined;
  private masked: boolean;

  constructor(
    groupName: string,
    children: StockItem[],
    sortMode: GroupSortMode = "default",
    isClosed: boolean = false,
    autoCollapse: boolean = false,
    collapseSessionTag: string = "",
    forceExpanded: boolean = false,
    isProxySuspended: boolean = false,
    proxyUrlHint?: string,
    masked: boolean = false
  ) {
    super(masked ? "****" : groupName, vscode.TreeItemCollapsibleState.Expanded);
    this.masked = masked;
    this.groupName = groupName;
    this.children = children;
    this.sortMode = sortMode;
    this.isClosed = isClosed;
    this.autoCollapse = autoCollapse;
    this.isProxySuspended = isProxySuspended;
    this.proxyUrlHint = proxyUrlHint;
    this.contextValue = "groupItem";
    this.applyCollapseState(autoCollapse, collapseSessionTag, forceExpanded);
    this.updateDescription();
    this.updateAppearance();
  }

  /**
   * 按最新的自动折叠开关、休市判定与会话标识，重新推导节点的 id 与折叠态。
   *
   * id 参与会话标识是刻意为之：VS Code 以 TreeItem.id 作为节点句柄（内部形如 `1/<id>`）
   * 记忆用户的展开/折叠操作，节点重建时会优先恢复该记忆并覆盖 collapsibleState。
   * 让休市分组的 id 随会话变化，可令 VS Code 视其为全新节点，回到「休市默认折叠」的语义；
   * 开盘分组 id 保持稳定，用户手动折叠的偏好继续保留。
   *
   * @param autoCollapse       当前是否启用休市自动折叠
   * @param collapseSessionTag 当前折叠会话标识（调用方须传入 WatchlistProvider.collapseSessionTag）
   * @param forceExpanded      用户是否显式要求「全部展开」，优先于休市自动折叠
   */
  public applyCollapseState(
    autoCollapse: boolean,
    collapseSessionTag: string,
    forceExpanded: boolean = false
  ): void {
    this.autoCollapse = !!autoCollapse;
    this.id = buildGroupNodeId(
      this.groupName,
      this.autoCollapse,
      this.isClosed,
      collapseSessionTag,
      forceExpanded
    );
    this.collapsibleState =
      !forceExpanded && this.autoCollapse && this.isClosed
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded;
  }

  /** 脱敏态切换：分组名/数量/排序/代理信息一并收敛，真实 groupName 只留在内部字段供命令定位。 */
  public setMasked(masked: boolean): void {
    this.masked = masked;
    this.label = masked ? "****" : this.groupName;
    this.updateDescription();
    this.updateAppearance();
  }

  public updateDescription(): void {
    if (this.masked) {
      this.description = "(****)";
      return;
    }
    const sortSuffix =
      this.sortMode === "changeDesc"
        ? " · 涨幅"
        : this.sortMode === "changeAsc"
        ? " · 跌幅"
        : this.sortMode === "nameAsc"
        ? " · 名称"
        : this.sortMode === "priceDesc"
        ? " · 现价"
        : "";
    const closedSuffix = this.autoCollapse && this.isClosed ? " · 已休市" : "";
    const proxySuffix = this.isProxySuspended ? " · 代理离线已暂停" : "";
    this.description = `(${this.children.length}${sortSuffix}${closedSuffix}${proxySuffix})`;
  }

  public updateAppearance(): void {
    if (this.masked) {
      this.iconPath = new vscode.ThemeIcon("folder");
      this.tooltip = MASKED_TOOLTIP_TEXT;
      return;
    }
    if (this.isProxySuspended) {
      this.iconPath = new vscode.ThemeIcon("debug-disconnect", new vscode.ThemeColor("charts.yellow"));
      const rawProxyStr = this.proxyUrlHint || `127.0.0.1:${DEFAULT_PROXY_PORT}`;
      // 一律剥离凭据与查询串：stripProxyCredentials 只保留 origin，
      // 查询参数里的 token 同样不得进 Tooltip（旧实现只在含 @ 时才剥离）。
      const proxyStr = stripProxyCredentials(rawProxyStr) || "****";
      const md = new vscode.MarkdownString(
        `### ${escapeMarkdownInline(this.groupName)}\n\n` +
        `- **状态**：⚠️ 代理连接不可达，已自动暂停轮询\n` +
        `- **当前配置**：${toMarkdownCodeSpan(proxyStr)}\n\n` +
        `---\n\n` +
        `💡 **操作指引**：\n` +
        `1. 请确保本地代理客户端（如 Clash / v2rayN 等）已开启；\n` +
        `2. 启动后，点击本分组右侧的 **🔄 (刷新)** 按钮即可立即重连；\n` +
        `3. 如使用了其他端口，可在插件设置中调整代理地址。`
      );
      md.supportHtml = false;
      this.tooltip = md;
    } else {
      this.iconPath = new vscode.ThemeIcon("folder");
      this.tooltip = undefined;
    }
  }

  public setProxySuspended(suspended: boolean, proxyUrlHint?: string): void {
    this.isProxySuspended = !!suspended;
    if (proxyUrlHint !== undefined) {
      this.proxyUrlHint = proxyUrlHint;
    }
    this.updateDescription();
    this.updateAppearance();
  }
}

/** 单只股票 / 代币节点 */
export class StockItem extends vscode.TreeItem {
  // 构造与 refresh 总会写入这四个字段，缺省时写入的是 `undefined` 而非「键不存在」；
  // `exactOptionalPropertyTypes` 下如实声明为可空必需属性，禁止用 `?` 掩盖真实赋值语义。
  public alertRule: PriceAlertItem | undefined;
  public confName: string | undefined;
  public colorScheme: ColorScheme;
  public item: MarketItem;
  public groupName: string;
  public readonly confSymbol: string;
  /** 该条目在配置分组数组中的下标（-1=未知）；拖拽定位同组同代码多笔条目用 */
  public readonly confIndex: number;
  public cost: number | undefined;
  public shares: number | undefined;
  public showInStatusBar: boolean | undefined;
  public alias: string | undefined;
  private colorNeutral: boolean;

  constructor(
    item: MarketItem,
    groupName: string,
    confSymbol: string,
    maskMode: boolean,
    colorNeutral: boolean = false,
    alertRule?: PriceAlertItem,
    confName?: string,
    colorScheme: ColorScheme = "redUpGreenDown",
    cost?: number,
    shares?: number,
    showInStatusBar?: boolean,
    alias?: string,
    occurrence: number = 0,
    confIndex: number = -1
  ) {
    super(resolveItemDisplayName(confName, confSymbol, item, alias), vscode.TreeItemCollapsibleState.None);
    this.item = item;
    this.groupName = groupName;
    this.confSymbol = confSymbol;
    this.confIndex = confIndex;
    this.colorNeutral = colorNeutral;
    this.confName = confName;
    this.colorScheme = colorScheme;
    this.cost = cost;
    this.shares = shares;
    this.showInStatusBar = showInStatusBar;
    this.alias = alias;
    this.id = occurrence > 0 ? `${groupName}_${confSymbol}#${occurrence}` : `${groupName}_${confSymbol}`;
    this.contextValue = "stockItem";
    this.alertRule = alertRule;
    this.refresh(item, maskMode, colorNeutral, alertRule, confName, colorScheme, cost, shares, showInStatusBar, alias);
  }

  /** 更新显示内容与悬停详细信息 */
  refresh(
    item: MarketItem,
    maskMode: boolean,
    colorNeutral: boolean = false,
    // undefined = 未提供（保留现值）；null = 已删除/清空（必须清除旧值）
    alertRule?: PriceAlertItem | null,
    confName?: string | null,
    colorScheme?: ColorScheme,
    cost?: number | null,
    shares?: number | null,
    showInStatusBar?: boolean | null,
    alias?: string | null
  ): void {
    this.item = item;
    if (alertRule !== undefined) {
      this.alertRule = alertRule ?? undefined;
    }
    if (confName !== undefined) {
      this.confName = confName ?? undefined;
    }
    if (colorScheme !== undefined) {
      this.colorScheme = colorScheme;
    }
    if (cost !== undefined) {
      this.cost = cost ?? undefined;
    }
    if (shares !== undefined) {
      this.shares = shares ?? undefined;
    }
    if (showInStatusBar !== undefined) {
      this.showInStatusBar = showInStatusBar ?? undefined;
    }
    if (alias !== undefined) {
      this.alias = alias ?? undefined;
    }
    const currentAlert = this.alertRule;
    const hasAlert = !!(
      currentAlert &&
      currentAlert.enabled !== false &&
      ((currentAlert.above !== undefined && Number.isFinite(currentAlert.above)) ||
       (currentAlert.below !== undefined && Number.isFinite(currentAlert.below)) ||
       (currentAlert.changePercent !== undefined && Number.isFinite(currentAlert.changePercent)) ||
       (currentAlert.rapidMove !== undefined && Number.isFinite(currentAlert.rapidMove)))
    );

    const currency = resolveQuoteCurrency(item);
    const currSym = currencyPrefix(currency);
    const currSuf = currencySuffix(currency);

    const hasQuote = item.price !== undefined && item.price > 0;
    const priceStr = maskMode ? "****" : formatPrice(item.price, currency);
    const sign = item.changePercent >= 0 ? "+" : "";
    const pctStr = maskMode ? "**" : `${sign}${item.changePercent.toFixed(2)}%`;
    const arrow = item.changePercent >= 0 ? "▲" : "▼";
    const { colorHint, themeColor } = resolveTrendColors(item.changePercent, colorNeutral, this.colorScheme);

    const hasHolding =
      this.cost !== undefined &&
      Number.isFinite(this.cost) &&
      this.cost > 0 &&
      this.shares !== undefined &&
      Number.isFinite(this.shares) &&
      this.shares > 0;

    let holdingBadge = "";
    if (hasHolding) {
      if (maskMode) {
        holdingBadge = " [***]";
      } else if (hasQuote) {
        const profit = (item.price - this.cost!) * this.shares!;
        const profitRate = ((item.price - this.cost!) / this.cost!) * 100;
        const isLoss = profit < 0;
        const absProfit = Math.abs(profit);
        const absRate = Math.abs(profitRate);
        const pSign = isLoss ? "-" : "+";
        const profitFormatted =
          absProfit >= 1e4
            ? `${(absProfit / 1e4).toFixed(2)}万`
            : absProfit.toFixed(item.price < 1 ? 4 : 2);
        holdingBadge = ` [${pSign}${currSym}${profitFormatted}${currSuf} (${pSign}${absRate.toFixed(1)}%)]`;
      }
    }

    // 预警铃铛本身就是一个可见的「该标的设有到价预警」信号，脱敏态下与价格同等对待：
    // 只遮价格却留着 🔔，等同于向旁观者交代了关注范围与预警存在（§5.4 只在 UI 上遮挡不算完整防护）。
    const alertSuffix = hasAlert && !maskMode ? " 🔔" : "";
    // 脱敏态下 label 是比 description 更彻底的暴露面：树视图每一行都以 label 为主体，
    // 只遮价格/涨跌幅而留着「贵州茅台」，等于把持仓清单原样摆在屏幕上。
    // 唯一允许放行的例外是用户自己设置的别名——别名本就是为摸鱼防窥而生的伪装名
    //（README「标的自定义展示简称 / 别名」），它不含真实标的信息。
    // 没有别名时一律收敛为占位符，不回退到行情接口返回的官方名称。
    const maskedLabel = this.alias?.trim() || "****";
    const displayName = maskMode ? maskedLabel : resolveItemDisplayName(this.confName, this.confSymbol, item, this.alias);
    this.label = displayName;
    this.description = maskMode
      ? `****  **${holdingBadge}${alertSuffix}`
      : (hasQuote ? `${priceStr}  ${arrow} ${pctStr}${holdingBadge}${alertSuffix}` : `获取行情中…${holdingBadge}${alertSuffix}`);

    // ── 差异化构建 Tooltip ──
    this.tooltip = resolveStockTooltip(maskMode, () => {
      const isAlpha = item.type === "ALPHA_TOKEN" || item.type === "BSC_TOKEN";

      let mdText = "";
      if (isAlpha) {
        // 链上 Alpha 专属卡片（计价口径与 resolveQuoteCurrency 同源，加密标的为 U 本位）
        const alphaCur = resolveQuoteCurrency(item);
        const alphaSym = currencyPrefix(alphaCur);
        const alphaSuf = currencySuffix(alphaCur);
        const chainBadge = item.chain ? toMarkdownCodeSpan(item.chain) : "`DEX`";
        const dexBadge = item.dex ? toMarkdownCodeSpan(item.dex) : "`DEX`";
        const liqStr = formatLargeNumber(item.liquidity, false, alphaCur);
        const liqWarn =
          item.liquidity !== undefined && item.liquidity < 1000
            ? " &nbsp;🚨 极低流动性"
            : item.liquidity !== undefined && item.liquidity < 10_000
              ? " &nbsp;⚠️ 低流动性 (<$10K)"
              : "";
        const turnoverStr = formatLargeNumber(item.turnover, false, alphaCur);
        const openStr = item.open ? formatPrice(item.open, alphaCur) : "--";

        let changeAmtStr = "--";
        if (item.price && item.changePercent !== undefined) {
          const approxChange = item.price * (item.changePercent / 100);
          const cSign = approxChange >= 0 ? "+" : "";
          changeAmtStr = `${cSign}${alphaSym}${Math.abs(approxChange).toFixed(item.price < 1 ? 6 : 2)}${alphaSuf}`;
        }

        const copyTokenUri = `command:marketlens.copyCode?${encodeURIComponent(JSON.stringify(item.symbol))}`;
        const copyContractUri = `command:marketlens.copyCode?${encodeURIComponent(JSON.stringify(item.id))}`;

        let multiChangeRow = "";
        if (item.priceChangeMulti) {
          const formatPct = (val?: number) => {
            if (val === undefined || Number.isNaN(val)) return "--";
            const s = val > 0 ? "+" : "";
            return `${s}${val.toFixed(2)}%`;
          };
          const m5 = formatPct(item.priceChangeMulti.m5);
          const h1 = formatPct(item.priceChangeMulti.h1);
          const h6 = formatPct(item.priceChangeMulti.h6);
          multiChangeRow = `| **多周期涨跌** | 5m: **${m5}** &nbsp; 1h: **${h1}** &nbsp; 6h: **${h6}** |\n`;
        }

        const holdingSection = this._buildHoldingTooltipSection(item, alphaCur, alphaSym, alphaSuf);

        mdText =
          `### ${escapeMarkdownInline(item.name)} (${toMarkdownCodeSpan(item.symbol)}) [📋 复制](${copyTokenUri})\n` +
          `公链网络：${chainBadge} &nbsp;|&nbsp; 交易池：${dexBadge}\n\n` +
          `| 核心指标 | 实时行情 |\n` +
          `| :--- | :--- |\n` +
          `| **最新价格** | ${colorHint} **${priceStr}** |\n` +
          `| **24h 涨跌幅** | **${pctStr}** |\n` +
          multiChangeRow +
          `| **24h 涨跌额** | **${changeAmtStr}** |\n` +
          `| **开盘参考价** | ${openStr} |\n` +
          `| **流动性池 (Liquidity)** | **${liqStr}**${liqWarn} |\n` +
          `| **24h 成交额** | **${turnoverStr}** |\n` +
          `| **合约地址** | ${toMarkdownCodeSpan(item.id)} &nbsp;[📋 复制合约](${copyContractUri}) |\n` +
          holdingSection +
          `\n_数据源: DexScreener · ${new Date().toLocaleTimeString()}_`;
      } else {
        // A 股与 Binance 传统金融卡片
        // 估值与涨跌停字段只存在于股票板块，按 type 收窄后再读取（§5.5 字段存在性与板块绑定）
        const stock =
          item.type === "A_SHARE" || item.type === "HK_STOCK" || item.type === "US_STOCK"
            ? item
            : undefined;
        const openStr = item.open !== undefined && item.open > 0 ? formatPrice(item.open, currency) : "--";
        const prevCloseStr = item.prevClose !== undefined && item.prevClose > 0 ? formatPrice(item.prevClose, currency) : "--";
        const highStr = item.high !== undefined && item.high > 0 ? formatPrice(item.high, currency) : "--";
        const lowStr = item.low !== undefined && item.low > 0 ? formatPrice(item.low, currency) : "--";

        let changeAmtStr = "--";
        if (item.change !== undefined) {
          const cSign = item.change >= 0 ? "+" : "";
          changeAmtStr = `${cSign}${currSym}${Math.abs(item.change).toFixed(item.price > 0 && item.price < 1 ? 4 : 2)}${currSuf}`;
        } else if (item.price > 0 && item.changePercent !== undefined) {
          const approxChange = item.price * (item.changePercent / 100);
          const cSign = approxChange >= 0 ? "+" : "";
          changeAmtStr = `${cSign}${currSym}${Math.abs(approxChange).toFixed(item.price < 1 ? 4 : 2)}${currSuf}`;
        }

        const volStr = formatLargeNumber(item.volume, true, currency);
        const turnoverStr = formatLargeNumber(item.turnover, false, currency);
        const currencyLabel =
          currency === "CNY" ? "人民币 (¥ CNY)" :
          currency === "HKD" ? "港币 (HK$ HKD)" :
          currency === "BTC" ? "BTC 本位 (BTC)" :
          currency === "ETH" ? "ETH 本位 (ETH)" : "美元 ($ USD)";

        const tableRows: string[] = [
          `| **最新价格** | ${colorHint} **${priceStr}** |`,
          `| **涨跌百分比** | **${pctStr}** |`,
          `| **涨跌额** | **${changeAmtStr}** |`,
          `| **最高 / 最低** | ${highStr} / ${lowStr} |`,
          `| **今开 / 昨收** | ${openStr} / ${prevCloseStr} |`,
          `| **成交量 / 额** | ${volStr} / ${turnoverStr} |`,
        ];

        // 均价与振幅
        if (stock && (stock.avgPrice !== undefined || stock.amplitude !== undefined)) {
          const avgStr = stock.avgPrice !== undefined ? formatPrice(stock.avgPrice, currency) : "--";
          const ampStr = stock.amplitude !== undefined ? `${stock.amplitude.toFixed(2)}%` : "--";
          tableRows.push(`| **均价 / 振幅** | ${avgStr} / ${ampStr} |`);
        }

        // 换手率与量比
        if (stock && (stock.turnoverRate !== undefined || (stock.type === "A_SHARE" && stock.volumeRatio !== undefined))) {
          const toStr = stock.turnoverRate !== undefined ? `${stock.turnoverRate.toFixed(2)}%` : "--";
          const vrStr = stock.type === "A_SHARE" && stock.volumeRatio !== undefined ? stock.volumeRatio.toFixed(2) : "--";
          tableRows.push(`| **换手 / 量比** | ${toStr} / ${vrStr} |`);
        }

        // 涨跌停价（打板关键线，仅 A 股）
        if (stock?.type === "A_SHARE" && (stock.limitUp !== undefined || stock.limitDown !== undefined)) {
          const upStr = stock.limitUp !== undefined ? formatPrice(stock.limitUp, currency) : "--";
          const downStr = stock.limitDown !== undefined ? formatPrice(stock.limitDown, currency) : "--";
          tableRows.push(`| **涨停 / 跌停** | ${upStr} / ${downStr} |`);
        }

        // 估值（市盈率 TTM / 市净率 PB）
        if (stock && (stock.peTtm !== undefined || stock.pb !== undefined)) {
          const peStr = stock.peTtm !== undefined ? `${stock.peTtm.toFixed(2)}` : "--";
          const pbStr = stock.pb !== undefined ? stock.pb.toFixed(2) : "--";
          tableRows.push(`| **市盈 / 市净** | ${peStr} / ${pbStr} |`);
        }

        // 体量（流通市值 / 总市值）
        if (stock && (stock.circulationMarketValue !== undefined || stock.totalMarketValue !== undefined)) {
          const circStr = formatLargeNumber(stock.circulationMarketValue, false, currency);
          const totStr = formatLargeNumber(stock.totalMarketValue, false, currency);
          tableRows.push(`| **流通 / 总市值** | ${circStr} / ${totStr} |`);
        }

        // 场内 ETF 实时参考净值 (IOPV) 与溢价率（仅 A 股/基金）
        if (stock?.type === "A_SHARE" && stock.iopv !== undefined) {
          const iopvStr = formatPrice(stock.iopv, currency);
          const premStr = stock.premiumRate !== undefined
            ? `${stock.premiumRate >= 0 ? "+" : ""}${stock.premiumRate.toFixed(2)}%`
            : "--";
          tableRows.push(`| **ETF 估值 / 溢价** | ${iopvStr} / **${premStr}** |`);
        }

        const copyCmdUri = `command:marketlens.copyCode?${encodeURIComponent(JSON.stringify(item.symbol))}`;
        const holdingSection = this._buildHoldingTooltipSection(item, currency, currSym, currSuf);

        mdText =
          `### ${escapeMarkdownInline(item.name)} (${toMarkdownCodeSpan(item.symbol)}) [📋 复制](${copyCmdUri})\n` +
          `计价货币：**${currencyLabel}**\n\n` +
          `| 核心指标 | 实时行情 |\n` +
          `| :--- | :--- |\n` +
          `${tableRows.join("\n")}\n` +
          holdingSection;
      }

      if (!hasQuote) {
        const proxyStatus = getProxyStatus();
        const proxyHint = proxyStatus.inCooldown
          ? `当前本地代理探测处于熔断冷却中（${proxyStatus.cooldownRemainingSeconds}s 后自动重试），请确认代理客户端已启动。`
          : proxyStatus.activePort
            ? `当前已连接本地代理端口（127.0.0.1:${proxyStatus.activePort}），若仍无法拉取请检查代理节点连通性。`
            : proxyStatus.isGatewayProxy
              ? `当前已识别软路由/网关透明代理，若仍无法拉取请检查软路由分流规则与节点地区（币安不支持美国节点）。`
              : `建议在插件设置中开启代理模式（自动探测 ${DEFAULT_PROXY_PORT}/7890 等主流本地端口），或暂时关闭该分组。`;
        mdText += `\n\n> 💡 **提示**：若长期处于“获取行情中”，可能是当前网络或内网拦截了该接口。${proxyHint}`;
      }

      if (hasAlert && currentAlert) {
        const parts: string[] = [];
        if (currentAlert.above !== undefined && Number.isFinite(currentAlert.above)) {
          parts.push(`突破上限 ≥ ${currentAlert.above} ${currSym || currency}`);
        }
        if (currentAlert.below !== undefined && Number.isFinite(currentAlert.below)) {
          parts.push(`跌破下限 ≤ ${currentAlert.below} ${currSym || currency}`);
        }
        if (currentAlert.changePercent !== undefined && Number.isFinite(currentAlert.changePercent)) {
          parts.push(`单日剧烈波动 ≥ ±${currentAlert.changePercent}%`);
        }
        if (currentAlert.rapidMove !== undefined && Number.isFinite(currentAlert.rapidMove)) {
          parts.push(`短时急拉/跳水 ≥ ±${currentAlert.rapidMove}%`);
        }
        mdText += `\n\n---\n🔔 **到价与波动预警（已生效）**\n• ${parts.join("\n• ")}`;
      }

      const sourceStr =
        item.dataSource ||
        (item.symbol.toLowerCase().startsWith("safetrade:")
          ? "SafeTrade"
          : item.type === "CRYPTO"
            ? "Binance"
            : item.type === "ALPHA_TOKEN"
              ? item.dex ? `${item.dex} (DEX)` : "DexScreener"
              : "腾讯财经");

      const safeSourceStr = escapeMarkdownInline(sourceStr);
      if (item.updateTime) {
        const timeStr = new Date(item.updateTime).toLocaleTimeString("zh-CN", { hour12: false });
        const diffSec = Math.max(0, Math.floor((Date.now() - item.updateTime) / 1000));
        const agoStr = diffSec < 60 ? `${diffSec}秒前` : `${Math.floor(diffSec / 60)}分钟前`;
        mdText += `\n\n---\n*📡 数据来源: ${safeSourceStr} | 🕒 行情更新: ${timeStr} (${agoStr})*`;
      } else {
        mdText += `\n\n---\n*📡 数据来源: ${safeSourceStr}*`;
      }

      const md = new vscode.MarkdownString(mdText);
      // AGENTS.md §5.4：树节点 Tooltip 一律关闭 HTML 渲染——卡片里的标的名、公链名、
      // 合约地址都来自行情接口，开启 supportHtml 等于把报文直灌进富文本渲染器（CWE-79）。
      md.supportHtml = false;
      // 精准白名单授权：仅允许执行安全无害的 copyCode 命令，一票拦截任意未知系统命令
      md.isTrusted = { enabledCommands: ["marketlens.copyCode"] };
      return md;
    });

    if (!hasQuote) {
      this.iconPath = new vscode.ThemeIcon("sync~spin");
    } else if (maskMode) {
      // 脱敏态：图标不得透露涨跌方向。arrow-up / arrow-down 本身就是一行
      // 「这只涨、那只跌」的答案，与真实数值同等敏感（§5.4）；统一收敛为中性图标。
      this.iconPath = new vscode.ThemeIcon("circle-outline");
    } else if (colorNeutral || !themeColor) {
      // 颜色脱敏：使用系统默认前景色，杜绝红绿色视觉刺激
      this.iconPath = new vscode.ThemeIcon(
        item.changePercent >= 0 ? "arrow-up" : "arrow-down"
      );
    } else {
      this.iconPath = new vscode.ThemeIcon(
        item.changePercent >= 0 ? "arrow-up" : "arrow-down",
        new vscode.ThemeColor(themeColor)
      );
    }
  }

  /**
   * 构建悬停 Tooltip 详情卡片中的持仓盈亏对账独立专区
   */
  private _buildHoldingTooltipSection(
    item: MarketItem,
    currency: MarketItem["currency"],
    currSym: string,
    currSuf: string
  ): string {
    if (
      this.cost === undefined ||
      !Number.isFinite(this.cost) ||
      this.cost <= 0 ||
      this.shares === undefined ||
      !Number.isFinite(this.shares) ||
      this.shares <= 0 ||
      item.price === undefined ||
      item.price <= 0
    ) {
      return "";
    }

    const costPriceStr = formatPrice(this.cost, currency);
    const sharesStr = this.shares.toLocaleString();
    const marketVal = item.price * this.shares;
    const costVal = this.cost * this.shares;
    const marketValStr = formatLargeNumber(marketVal, false, currency);
    const costValStr = formatLargeNumber(costVal, false, currency);

    // 1. 今日盈亏计算（公式收口于 deriveTodayProfit，§5.5）
    const todayProfit = deriveTodayProfit(item, this.shares);
    const todayRate = item.changePercent ?? 0;

    const isTodayLoss = todayProfit < 0;
    const todaySign = isTodayLoss ? "-" : "+";
    const absToday = Math.abs(todayProfit);
    const todayFormatted =
      absToday >= 1e4 && (currency === "CNY" || currency === "HKD")
        ? `${(absToday / 1e4).toFixed(2)}万`
        : absToday.toFixed(item.price < 1 ? 4 : 2);
    const todayAmtStr = `${todaySign}${currSym}${todayFormatted}${currSuf}`;
    const todayRateStr = `${todaySign}${Math.abs(todayRate).toFixed(2)}%`;
    const isClosed = isItemMarketClosed(item, this.groupName);
    const todayStatusTag = isClosed ? "收盘结算" : "盘中日内";
    const todayColor = resolveTrendColors(todayRate, this.colorNeutral, this.colorScheme).colorHint;

    // 2. 累计浮盈计算
    const totalProfit = (item.price - this.cost) * this.shares;
    const totalRate = ((item.price - this.cost) / this.cost) * 100;
    const isTotalLoss = totalProfit < 0;
    const totalSign = isTotalLoss ? "-" : "+";
    const absTotal = Math.abs(totalProfit);
    const absTotalRate = Math.abs(totalRate);
    const totalFormatted =
      absTotal >= 1e4 && (currency === "CNY" || currency === "HKD")
        ? `${(absTotal / 1e4).toFixed(2)}万`
        : absTotal.toFixed(item.price < 1 ? 4 : 2);
    const totalAmtStr = `${totalSign}${currSym}${totalFormatted}${currSuf}`;
    const totalRateStr = `${totalSign}${absTotalRate.toFixed(2)}%`;
    const totalColor = resolveTrendColors(totalRate, this.colorNeutral, this.colorScheme).colorHint;

    return (
      `\n\n| 💼 持仓盈亏对账 | 详情 |\n` +
      `| :--- | :--- |\n` +
      `| **持仓均价 / 数量** | ${costPriceStr} &nbsp;\\|&nbsp; ${sharesStr} |\n` +
      `| **当前市值 / 本金** | ${marketValStr} &nbsp;\\|&nbsp; ${costValStr} |\n` +
      `| **今日盈亏** | ${todayColor} **${todayAmtStr}** (${todayRateStr}) &nbsp;\`[${todayStatusTag}]\` |\n` +
      `| **累计浮盈** | ${totalColor} **${totalAmtStr}** (${totalRateStr}) &nbsp;\`[从买入建仓至今]\` |\n`
    );
  }
}

/** 总览组下的板块明细行节点（只读展示，不参与拖拽/菜单） */
export class PortfolioSummaryRowItem extends vscode.TreeItem {
  constructor(label: string, description: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.contextValue = "portfolioSummaryRow";
  }
}

/** 树视图元素联合类型（provider / TreeView / 事件签名单一出口） */
export type WatchlistTreeElement =
  | GroupItem
  | StockItem
  | PortfolioSummaryItem
  | PortfolioSummaryRowItem;

/**
 * 侧边栏顶部常驻「💼 持仓总资产总览」节点。
 *
 * 独立于 GroupItem：使用稳定常量 id，不参与休市折叠会话失效机制——
 * VS Code 对本节点记住的用户手动展开/折叠是期望行为（§5.6）；
 * contextValue 不匹配任何 `viewItem ==` 菜单子句，天然无右键/inline 菜单，
 * 拖拽目标落入 handleDrop 的 instanceof 链之外被默认拒绝。
 * 数据由 scheduler 经 portfolio.ts 单一计算出口推送，本类只做展示。
 */
export class PortfolioSummaryItem extends vscode.TreeItem {
  public static readonly NODE_ID = "portfolio-summary-root";

  /** 子节点：各板块只读明细行（随 refresh 重建） */
  public summaryChildren: PortfolioSummaryRowItem[] = [];

  constructor() {
    super("💼 持仓总资产", vscode.TreeItemCollapsibleState.Expanded);
    this.id = PortfolioSummaryItem.NODE_ID;
    this.contextValue = "portfolioSummaryItem";
    this.iconPath = new vscode.ThemeIcon("briefcase");
  }

  /** 按最新总账与脱敏态刷新节点展示（masked 一票否决，只留收敛文案） */
  refresh(summary: PortfolioSummary, masked: boolean): void {
    if (masked) {
      this.label = "💼 总资产 ****";
      this.description = "";
      this.tooltip = MASKED_TOOLTIP_TEXT;
      this.summaryChildren = [];
      this.collapsibleState = vscode.TreeItemCollapsibleState.None;
      return;
    }

    const bSym = summary.base === "CNY" ? "¥" : "$";
    const todayRate = deriveTodayProfitRate(summary.total);
    const tSign = summary.total.todayProfit >= 0 ? "+" : "-";
    const rSign = todayRate >= 0 ? "+" : "-";

    this.label = `💼 总资产: ${bSym}${formatPortfolioAmount(summary.total.marketVal)} (${rSign}${Math.abs(todayRate).toFixed(2)}%)`;
    this.description = `今日 ${tSign}${bSym}${formatPortfolioAmount(summary.total.todayProfit)}`;
    this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;

    // ── 子节点：板块分布明细行 ──
    const totalMarketVal = summary.total.marketVal;
    const children: PortfolioSummaryRowItem[] = [];
    for (const sec of Object.keys(summary.bySection) as MarketSection[]) {
      const bucket = summary.bySection[sec];
      if (!bucket || bucket.count === 0) continue;
      const share = totalMarketVal > 0 ? (bucket.marketVal / totalMarketVal) * 100 : 0;
      const sSign = bucket.todayProfit >= 0 ? "+" : "-";
      const fSign = bucket.totalProfit >= 0 ? "+" : "-";
      children.push(
        new PortfolioSummaryRowItem(
          `${SECTION_DEFAULT_GROUP_NAMES[sec]}  ${bSym}${formatPortfolioAmount(bucket.marketVal)} (${share.toFixed(1)}%)`,
          `今日 ${sSign}${bSym}${formatPortfolioAmount(bucket.todayProfit)} · 浮盈 ${fSign}${bSym}${formatPortfolioAmount(bucket.totalProfit)}`
        )
      );
    }
    this.summaryChildren = children;

    // ── Tooltip：板块分桶 + 原生币种对账（Markdown，不可信 HTML，外控文本走转义出口） ──
    const md = new vscode.MarkdownString();
    md.isTrusted = false;
    md.supportHtml = false;
    md.appendMarkdown(`### 💼 持仓总资产总账（基准 ${summary.base === "CNY" ? "人民币 ¥" : "美元 $"}）\n\n`);
    md.appendMarkdown(`| 板块 | 市值 | 占比 | 今日盈亏 | 累计浮盈 |\n| :--- | :--- | :--- | :--- | :--- |\n`);
    for (const sec of Object.keys(summary.bySection) as MarketSection[]) {
      const bucket = summary.bySection[sec];
      if (!bucket) continue;
      const share = totalMarketVal > 0 ? (bucket.marketVal / totalMarketVal) * 100 : 0;
      const sSign = bucket.todayProfit >= 0 ? "+" : "-";
      const fSign = bucket.totalProfit >= 0 ? "+" : "-";
      md.appendMarkdown(`| ${SECTION_DEFAULT_GROUP_NAMES[sec]} | ${bSym}${formatPortfolioAmount(bucket.marketVal)} | ${share.toFixed(1)}% | ${sSign}${bSym}${formatPortfolioAmount(bucket.todayProfit)} | ${fSign}${bSym}${formatPortfolioAmount(bucket.totalProfit)} |\n`);
    }
    const curEntries = Object.entries(summary.byCurrency);
    if (curEntries.length > 1) {
      md.appendMarkdown(`\n**原生币种对账**：\n\n`);
      for (const [cur, d] of curEntries) {
        const s = currencyPrefix(cur);
        const suf = currencySuffix(cur);
        const fSign = d.totalProfit >= 0 ? "+" : "-";
        md.appendMarkdown(`- ${escapeMarkdownInline(cur)}: 市值 ${s}${formatPortfolioAmount(d.marketVal)}${suf} · 浮盈 ${fSign}${s}${formatPortfolioAmount(d.totalProfit)}${suf}\n`);
      }
    }
    md.appendMarkdown(`\n> 汇率：${formatFxSourceNote(summary.fx)}（${formatFxDetailNote(summary.fx)}）。`);
    this.tooltip = md;
  }
}

export class WatchlistProvider
  implements
    vscode.TreeDataProvider<WatchlistTreeElement>,
    vscode.TreeDragAndDropController<WatchlistTreeElement>
{
  readonly dropMimeTypes = ["application/vnd.code.tree.marketlens.watchlist"];
  readonly dragMimeTypes = ["application/vnd.code.tree.marketlens.watchlist"];

  public onBatchReorderCallback?: (
    items: Array<{ sourceGroup: string; sourceSymbol: string; sourceIndex?: number }>,
    targetGroup: string,
    targetSymbol?: string
  ) => void | Promise<void>;

  private _onDidChangeTreeData = new vscode.EventEmitter<
    WatchlistTreeElement | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private groups: GroupItem[] = [];
  private stockMap = new Map<string, StockItem[]>();
  /** 顶部常驻持仓总览节点（scheduler 推送总账时创建，开关关闭或无持仓时移除） */
  private portfolioSummaryItem: PortfolioSummaryItem | undefined;
  /** 最近一次推送的总账（脱敏态切换时用于重渲染总览节点） */
  private lastPortfolioSummary: PortfolioSummary | undefined;
  private alertsConfig: AlertsConfig = {};
  private groupSortModes = new Map<string, GroupSortMode>();
  public autoCollapseClosedGroups: boolean = true;

  /**
   * 折叠会话序号：扩展激活后的首次构建为 0，此后每次「侧边栏视图由隐藏转为可见」递增。
   * 与模块级 ACTIVATION_TAG 共同构成 collapseSessionTag，用于让休市分组的节点 id 失效。
   */
  private collapseSessionSeq = 0;

  /**
   * 用户是否通过「全部展开」命令临时覆盖了休市自动折叠。
   * 仅在当前视图会话内有效：视图由隐藏转为可见（beginCollapseSession）时复位，
   * 重新回到「休市分组默认折叠」的语义。
   */
  private forceExpandAll = false;

  public onGroupSortModeChangeCallback?: (
    groupName: string,
    mode: GroupSortMode
  ) => void | Promise<void>;

  private maskMode: boolean;
  private colorNeutral: boolean;
  private colorScheme: ColorScheme;

  constructor(
    maskMode: boolean,
    colorNeutral: boolean = false,
    colorScheme: ColorScheme = "redUpGreenDown"
  ) {
    this.maskMode = maskMode;
    this.colorNeutral = colorNeutral;
    this.colorScheme = colorScheme;
  }

  public setAutoCollapseClosedGroups(enabled: boolean): void {
    const next = !!enabled;
    if (this.autoCollapseClosedGroups === next) {
      return;
    }
    this.autoCollapseClosedGroups = next;
    // 开关变更需立即重算各分组的折叠态：此前若处于关闭状态，applyQuotes 会跳过休市判定，
    // group.isClosed 可能已过期，必须在此重算后统一刷新
    this.syncGroupsCollapseState();
  }

  /** 当前折叠会话标识（激活标识 + 会话序号），语义见 buildGroupNodeId */
  private get collapseSessionTag(): string {
    return `${ACTIVATION_TAG}-${this.collapseSessionSeq}`;
  }

  /**
   * 触发树视图轻量变更通知（用于操作完成后快速关闭已激活的 Hover 浮层，消除焦点残留）
   */
  public notifyChange(): void {
    this._onDidChangeTreeData.fire();
  }

  /**
   * 开启一次新的折叠会话：让所有休市分组的节点 id 失效，
   * 从而绕过 VS Code 对「用户上一次手动展开」的记忆，恢复「休市默认折叠」的语义。
   * 调用时机：侧边栏视图每次由隐藏转为可见时。
   */
  public beginCollapseSession(): void {
    this.collapseSessionSeq += 1;
    this.forceExpandAll = false;
    this.syncGroupsCollapseState();
  }

  /**
   * 展开全部分组（视图标题栏「全部展开」按钮，与 VS Code 内置的「全部折叠」配对）。
   * 同时覆盖休市自动折叠，直到下一次视图由隐藏转为可见时自动复位。
   */
  public expandAllGroups(): void {
    this.forceExpandAll = true;
    // 换一批节点 id：VS Code 会记住「用户上一次折叠过某分组」，
    // 只改 collapsibleState 会被该记忆覆盖，换 id 才能让它按全新节点处理
    this.collapseSessionSeq += 1;
    this.syncGroupsCollapseState();
  }

  /** 按当前会话标识与最新休市判定，重新推导全部分组的 id、折叠态与描述 */
  private syncGroupsCollapseState(): void {
    if (this.groups.length === 0) {
      return;
    }
    const now = new Date();
    for (const group of this.groups) {
      group.isClosed = isGroupMarketClosed(
        group.groupName,
        group.children.map((c) => ({ symbol: c.confSymbol, type: c.item?.type })),
        now
      );
      group.applyCollapseState(
        this.autoCollapseClosedGroups,
        this.collapseSessionTag,
        this.forceExpandAll
      );
      group.updateDescription();
    }
    this._onDidChangeTreeData.fire();
  }

  public getGroups(): GroupItem[] {
    return this.groups;
  }

  public getGroup(groupName: string): GroupItem | undefined {
    return this.groups.find((g) => g.groupName === groupName);
  }

  public getGroupSortMode(groupName: string): GroupSortMode {
    return this.groupSortModes.get(groupName) || "default";
  }

  /**
   * 通知后端分组排序方式已变更，并收敛回调的 rejection。
   *
   * 注入的回调是 async 写 VS Code 配置，磁盘/权限失败会 reject；
   * 直接 `void callback()` 只丢弃返回值，rejected Promise 仍会冒成未处理异常（§5.6 异步与生命周期）。
   */
  private fireGroupSortModeCallback(groupName: string, mode: GroupSortMode): void {
    const callback = this.onGroupSortModeChangeCallback;
    if (!callback) {
      return;
    }
    void Promise.resolve(callback(groupName, mode)).catch((err) => {
      logger.warn("[WatchlistProvider] 分组排序落盘回调失败", err);
    });
  }

  public setGroupSortMode(groupName: string, mode: GroupSortMode): void {
    this.groupSortModes.set(groupName, mode);
    const group = this.getGroup(groupName);
    if (group) {
      group.sortMode = mode;
      const sorted = this.sortStockItems(group.children, mode);
      group.children.length = 0;
      group.children.push(...sorted);
      group.updateDescription();
    }
    this._onDidChangeTreeData.fire();
    this.fireGroupSortModeCallback(groupName, mode);
  }

  public setAllGroupSortModes(modes?: Record<string, GroupSortMode>): void {
    this.groupSortModes.clear();
    if (modes) {
      for (const [k, v] of Object.entries(modes)) {
        if (v) {
          this.groupSortModes.set(k, v);
        }
      }
    }
  }

  public getAllGroupSortModes(): Record<string, GroupSortMode> {
    const res: Record<string, GroupSortMode> = {};
    for (const [k, v] of this.groupSortModes.entries()) {
      res[k] = v;
    }
    return res;
  }

  public sortStockItems(items: StockItem[], mode: GroupSortMode): StockItem[] {
    if (mode === "default" || items.length <= 1) {
      return items;
    }
    const copy = [...items];
    switch (mode) {
      case "changeDesc":
        // 涨跌幅从高到低（涨幅优先）
        return copy.sort((a, b) => {
          const diff = (b.item.changePercent ?? 0) - (a.item.changePercent ?? 0);
          if (diff !== 0) return diff;
          const nameA = a.confName || a.item.name || a.confSymbol;
          const nameB = b.confName || b.item.name || b.confSymbol;
          return nameA.localeCompare(nameB, "zh-Hans-CN", { numeric: true });
        });
      case "changeAsc":
        // 涨跌幅从低到高（跌幅优先）
        return copy.sort((a, b) => {
          const diff = (a.item.changePercent ?? 0) - (b.item.changePercent ?? 0);
          if (diff !== 0) return diff;
          const nameA = a.confName || a.item.name || a.confSymbol;
          const nameB = b.confName || b.item.name || b.confSymbol;
          return nameA.localeCompare(nameB, "zh-Hans-CN", { numeric: true });
        });
      case "nameAsc":
        // 按股票名称拼音排序
        return copy.sort((a, b) => {
          const nameA = a.confName || a.item.name || a.confSymbol;
          const nameB = b.confName || b.item.name || b.confSymbol;
          return nameA.localeCompare(nameB, "zh-Hans-CN", { numeric: true });
        });
      case "priceDesc":
        // 按当前价格从高到低
        return copy.sort((a, b) => {
          const diff = (b.item.price ?? 0) - (a.item.price ?? 0);
          if (diff !== 0) return diff;
          const nameA = a.confName || a.item.name || a.confSymbol;
          const nameB = b.confName || b.item.name || b.confSymbol;
          return nameA.localeCompare(nameB, "zh-Hans-CN", { numeric: true });
        });
      default:
        return copy;
    }
  }

  public setColorScheme(colorScheme: ColorScheme): void {
    this.colorScheme = colorScheme || "redUpGreenDown";
    for (const node of this.getAllUniqueNodes()) {
      node.refresh(node.item, this.isMasked(), this.colorNeutral, undefined, undefined, this.colorScheme);
    }
    this._onDidChangeTreeData.fire();
  }

  public setAlerts(alerts: AlertsConfig): void {
    this.alertsConfig = alerts || {};
    for (const node of this.getAllUniqueNodes()) {
      const alertRule = this.getAlertRule(node.confSymbol, node.item);
      node.refresh(node.item, this.isMasked(), this.colorNeutral, alertRule ?? null, undefined, this.colorScheme);
    }
    this._onDidChangeTreeData.fire();
  }

  public getAlertRule(confSymbol: string, item?: MarketItem): PriceAlertItem | undefined {
    const alerts = this.alertsConfig;
    if (!alerts || Object.keys(alerts).length === 0) return undefined;
    const normKey = normalizeSymbolKey(confSymbol);
    const idKey = item?.id ? normalizeSymbolKey(item.id) : undefined;
    const symKey = item?.symbol ? normalizeSymbolKey(item.symbol) : undefined;
    const rawTicker = stripMarketPrefix(confSymbol);

    return (
      (normKey && alerts[normKey] ? alerts[normKey] : undefined) ||
      (idKey && alerts[idKey] ? alerts[idKey] : undefined) ||
      (symKey && alerts[symKey] ? alerts[symKey] : undefined) ||
      alerts[confSymbol] ||
      alerts[confSymbol.toLowerCase()] ||
      (rawTicker && alerts[rawTicker] ? alerts[rawTicker] : undefined) ||
      (item?.symbol && alerts[item.symbol] ? alerts[item.symbol] : undefined) ||
      (item?.symbol && alerts[item.symbol.toLowerCase()] ? alerts[item.symbol.toLowerCase()] : undefined)
    );
  }

  handleDrag(
    source: readonly WatchlistTreeElement[],
    treeDataTransfer: vscode.DataTransfer,
    _token: vscode.CancellationToken
  ): void | Thenable<void> {
    if (this.isMasked()) {
      return;
    }
    const stockItems = source.filter(
      (item): item is StockItem => item instanceof StockItem
    );
    if (stockItems.length > 0) {
      // 最小 payload：只带定位所需的分组与配置代码，不带名称/id 等不必要身份信息。
      // 附带配置下标 sourceIndex 以区分同组同代码多笔条目（与视图排序无关）。
      const payload = stockItems.map((it) => ({
        groupName: it.groupName,
        confSymbol: it.confSymbol,
        ...(it.confIndex >= 0 ? { sourceIndex: it.confIndex } : {}),
      }));
      treeDataTransfer.set(
        "application/vnd.code.tree.marketlens.watchlist",
        new vscode.DataTransferItem(payload)
      );
    }
  }

  async handleDrop(
    target: WatchlistTreeElement | undefined,
    dataTransfer: vscode.DataTransfer,
    _token: vscode.CancellationToken
  ): Promise<void> {
    if (this.isMasked()) {
      return;
    }
    const transferItem = dataTransfer.get(
      "application/vnd.code.tree.marketlens.watchlist"
    );
    if (!transferItem) {
      return;
    }

    interface WatchlistDragPayload {
      groupName?: unknown;
      confSymbol?: unknown;
      sourceIndex?: unknown;
    }

    let rawList: WatchlistDragPayload[] = [];
    if (Array.isArray(transferItem.value)) {
      rawList = transferItem.value as WatchlistDragPayload[];
    } else if (typeof transferItem.value === "string") {
      try {
        rawList = JSON.parse(transferItem.value) as WatchlistDragPayload[];
      } catch (err) {
        // 刻意不带 err 明细：JSON 解析错误会把被拖拽的整幅自选清单原文回显进日志
        logger.warn(`拖拽数据 JSON 解析失败 (value) ${describeErrorNameForLog(err)}`);
      }
    } else {
      try {
        const str = await transferItem.asString();
        rawList = JSON.parse(str) as WatchlistDragPayload[];
      } catch (err) {
        logger.warn(`拖拽数据 JSON 解析失败 (asString) ${describeErrorNameForLog(err)}`);
      }
    }

    if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > 500) {
      return;
    }

    let targetGroup: string | undefined;
    let targetSymbol: string | undefined;

    if (target instanceof GroupItem) {
      targetGroup = target.groupName;
      targetSymbol = undefined;
    } else if (target instanceof StockItem) {
      targetGroup = target.groupName;
      targetSymbol =
        target.confSymbol ||
        target.item?.symbol ||
        target.item?.id;
    }

    if (!targetGroup) {
      return;
    }

    if (!this.onBatchReorderCallback) {
      return;
    }

    // 提取所有拖拽选中的有效标的列表：payload 是外部可控输入，逐项校验类型/长度/危险键，
    // 且标的必须真实存在于目标分组，伪造 payload 不能搬动任意条目。
    const dangerous = new Set(["__proto__", "constructor", "prototype"]);
    if (dangerous.has(targetGroup)) {
      return;
    }
    const targetGroupNode = this.getGroup(targetGroup);
    const existingSymbols = new Set(
      (targetGroupNode?.children ?? []).map((c) => c.confSymbol)
    );
    const itemsToMove: Array<{ sourceGroup: string; sourceSymbol: string; sourceIndex?: number }> = [];
    for (const dragged of rawList) {
      if (!dragged || typeof dragged !== "object") {
        continue;
      }
      const sourceGroup = dragged.groupName;
      const sourceSymbol = dragged.confSymbol;
      if (
        typeof sourceGroup === "string" &&
        sourceGroup.length > 0 &&
        sourceGroup.length <= 200 &&
        !dangerous.has(sourceGroup) &&
        typeof sourceSymbol === "string" &&
        sourceSymbol.length > 0 &&
        sourceSymbol.length <= 200 &&
        existingSymbols.has(sourceSymbol)
      ) {
        const sourceIndex =
          typeof dragged.sourceIndex === "number" &&
          Number.isInteger(dragged.sourceIndex) &&
          dragged.sourceIndex >= 0 &&
          dragged.sourceIndex <= 10000
            ? dragged.sourceIndex
            : undefined;
        itemsToMove.push({
          sourceGroup,
          sourceSymbol,
          ...(sourceIndex !== undefined ? { sourceIndex } : {}),
        });
      }
    }

    if (itemsToMove.length === 0) {
      return;
    }

    // 严格限制：只能在当前分组内移动，禁止跨分组拖拽
    if (itemsToMove.some((item) => item.sourceGroup !== targetGroup)) {
      return;
    }

    // 若当前分组之前处于非默认排序（如涨幅/跌幅），拖拽意味着用户正在进行手动排列，自动重置为默认顺序
    if (this.getGroupSortMode(targetGroup) !== "default") {
      this.groupSortModes.set(targetGroup, "default");
      const group = this.getGroup(targetGroup);
      if (group) {
        group.sortMode = "default";
        group.updateDescription();
      }
      this.fireGroupSortModeCallback(targetGroup, "default");
    }

    // 使用原子化批量重排（单次落盘与重绘）
    if (this.onBatchReorderCallback) {
      await this.onBatchReorderCallback(itemsToMove, targetGroup, targetSymbol);
    }
  }

  isEmpty(): boolean {
    return this.groups.length === 0;
  }

  getTreeItem(element: WatchlistTreeElement): vscode.TreeItem {
    return element;
  }

  getChildren(
    element?: WatchlistTreeElement
  ): vscode.ProviderResult<WatchlistTreeElement[]> {
    if (!element) {
      return this.portfolioSummaryItem ? [this.portfolioSummaryItem, ...this.groups] : this.groups;
    }
    if (element instanceof GroupItem) {
      return element.children;
    }
    if (element instanceof PortfolioSummaryItem) {
      return element.summaryChildren;
    }
    return [];
  }

  /**
   * 更新顶部持仓总览组：scheduler 每轮刷新后推送统一折算总账。
   * enabled 关闭或无有效持仓（summary 为 undefined）时移除节点。
   */
  setPortfolioSummary(summary: PortfolioSummary | undefined, enabled: boolean): void {
    this.lastPortfolioSummary = summary;
    const shouldShow = !!summary && summary.total.count > 0 && enabled;
    if (shouldShow) {
      if (!this.portfolioSummaryItem) {
        this.portfolioSummaryItem = new PortfolioSummaryItem();
      }
      this.portfolioSummaryItem.refresh(summary, this.isMasked());
    } else {
      this.portfolioSummaryItem = undefined;
    }
    this._onDidChangeTreeData.fire();
  }

  /** 老板键/脱敏态切换时，按最近一次推送的总账重渲染总览节点的遮蔽形态 */
  private refreshPortfolioSummaryMask(): void {
    if (this.portfolioSummaryItem && this.lastPortfolioSummary) {
      this.portfolioSummaryItem.refresh(this.lastPortfolioSummary, this.isMasked());
    }
  }

  buildTree(
    config: WatchlistConfig,
    quoteMap: Map<string, MarketItem>,
    enabledSections: Partial<Record<MarketSection, boolean>> = {
      fund: true,
      aShare: true,
      hkStock: true,
      usStock: true,
      binance: true,
      alpha: true,
    },
    autoCollapseClosedGroups?: boolean,
    suspendedSections?: Set<string>,
    proxyUrlHints?: Partial<Record<string, string>>
  ): void {
    if (autoCollapseClosedGroups !== undefined) {
      this.autoCollapseClosedGroups = autoCollapseClosedGroups;
    }
    this.stockMap.clear();

    const isSectionEnabled = (section?: MarketSection): boolean => {
      // 中立分组不归属任何单一板块，默认保持展示
      if (!section) return true;
      return enabledSections[section] !== false;
    };

    const isGroupEnabled = (groupName: string, items?: WatchConfigItem[]): boolean => {
      // 基金板块没有独立 AssetType，只能由分组名门控；条目级过滤走 resolveItemSection 同一判定源，
      // 避免「分组因基金开关展示、条目却按 aShare 开关被全部过滤」的分支漂移（AGENTS.md §5.3）。
      if (isFundGroupName(groupName)) {
        return enabledSections.fund !== false;
      }
      if (items && items.length > 0) {
        // 先看组内 item 的真实板块：只要组内至少存在一个处于启用板块的标的，该组即保持展示
        return items.some((item) => item && item.symbol && isSectionEnabled(resolveItemSection(item, groupName)));
      }
      // 组内为空时，按组名关键词推导所属板块进行兜底；若为中立组（如 "自选"）推导为 undefined，返回 true 保持展示
      return isSectionEnabled(resolveItemSection({ symbol: "" }, groupName));
    };

    const filteredEntries = Object.entries(config).filter(([groupName, items]) => {
      return isGroupEnabled(groupName, items);
    });

    const getGroupWeight = (name: string, items?: WatchConfigItem[]): number => {
      // 组名显式包含“基金”或“ETF”时，置于最顶层（排在 A 股上方，权重为 0）
      if (isFundGroupName(name)) {
        return 0;
      }
      // 组权重优先看组内标的主流类型，空组或无标的时按组名关键词兜底
      let dominantType: string | undefined;
      const firstValid = items?.find((it) => it && typeof it.symbol === "string" && it.symbol.trim() !== "");
      if (firstValid) {
        dominantType = resolveItemAssetType(firstValid, name);
      } else {
        dominantType = resolveItemAssetType({ symbol: "" }, name);
      }
      switch (dominantType) {
        case "A_SHARE": return 1;
        case "HK_STOCK": return 2;
        case "US_STOCK": return 3;
        case "CRYPTO": return 4;
        case "ALPHA_TOKEN":
        case "BSC_TOKEN": return 5;
        default: return 100; // 中立空组排在最后
      }
    };

    filteredEntries.sort((a, b) => getGroupWeight(a[0], a[1]) - getGroupWeight(b[0], b[1]));

    // P1-2：清理已删除分组在 groupSortModes 中的残留 key（双源存储，watchlist 侧删除后此处同步回收）
    // 以全部配置分组为准：板块被禁用只是不展示，其排序模式不得被内存清理
    const validGroupNames = new Set(Object.keys(config));
    for (const key of this.groupSortModes.keys()) {
      if (!validGroupNames.has(key)) this.groupSortModes.delete(key);
    }

    this.groups = filteredEntries.map(([groupName, items]) => {
      const activeItems = (items || [])
        .map((conf, confIndex) => ({ conf, confIndex }))
        .filter(({ conf }) =>
          conf && typeof conf.symbol === "string" && conf.symbol.trim() !== "" &&
          isSectionEnabled(resolveItemSection(conf, groupName))
        );
      const occurrenceBySymbol = new Map<string, number>();
      const children = activeItems.map(({ conf, confIndex }) => {
        const normKey = normalizeSymbolKey(conf.symbol);
        const rawTicker = stripMarketPrefix(conf.symbol);
        const found =
          quoteMap.get(normKey) ||
          quoteMap.get(conf.symbol) ||
          quoteMap.get(conf.symbol.toLowerCase()) ||
          quoteMap.get(rawTicker) || {
            id: conf.symbol,
            name: conf.name || conf.symbol,
            symbol: conf.symbol,
            type: conf.type,
            price: 0,
            changePercent: 0,
          };

        const alertRule = this.getAlertRule(conf.symbol, found);
        const occurrence = occurrenceBySymbol.get(conf.symbol) ?? 0;
        occurrenceBySymbol.set(conf.symbol, occurrence + 1);
        const node = new StockItem(
          found,
          groupName,
          conf.symbol,
          this.isMasked(),
          this.colorNeutral,
          alertRule,
          conf.name,
          this.colorScheme,
          conf.cost,
          conf.shares,
          conf.showInStatusBar,
          conf.alias,
          occurrence,
          confIndex
        );
        // 使用规范化 key 存储，辅以原始 conf.symbol 索引，支持同一标的在不同分组中均能刷新
        const registerKey = (k?: string) => {
          if (!k) return;
          if (!this.stockMap.has(k)) {
            this.stockMap.set(k, []);
          }
          this.stockMap.get(k)!.push(node);
        };

        registerKey(normKey);
        if (conf.symbol !== normKey) {
          registerKey(conf.symbol);
          registerKey(conf.symbol.toLowerCase());
        }
        if (found.id && found.id !== conf.symbol) {
          registerKey(normalizeSymbolKey(found.id));
        }
        return node;
      });
      const sortMode = this.getGroupSortMode(groupName);
      const sortedChildren = this.sortStockItems(children, sortMode);
      const isClosed = isGroupMarketClosed(groupName, items, new Date());
      const groupSection = resolveGroupSection(groupName, items);
      const isSuspended =
        !!groupSection &&
        !!suspendedSections &&
        (suspendedSections.has(groupSection) || suspendedSections.has(groupName.toLowerCase()));
      const proxyHint = groupSection && proxyUrlHints ? proxyUrlHints[groupSection] : undefined;

      return new GroupItem(
        groupName,
        sortedChildren,
        sortMode,
        isClosed,
        this.autoCollapseClosedGroups,
        this.collapseSessionTag,
        this.forceExpandAll,
        isSuspended,
        proxyHint,
        this.isMasked()
      );
    });

    this._onDidChangeTreeData.fire();
  }

  applyQuotes(quotes: MarketItem[]): void {
    if (!quotes || quotes.length === 0) {
      return;
    }
    for (const q of quotes) {
      const candidates = [
        normalizeSymbolKey(q.symbol),
        normalizeSymbolKey(q.id),
        q.symbol,
        q.id,
        q.symbol?.toLowerCase(),
        q.id?.toLowerCase(),
      ];

      for (const key of candidates.filter(Boolean)) {
        const nodes = this.stockMap.get(key as string);
        if (nodes && nodes.length > 0) {
          for (const node of nodes) {
            const alertRule = this.getAlertRule(node.confSymbol, q);
            node.refresh(q, this.isMasked(), this.colorNeutral, alertRule ?? null, undefined, this.colorScheme);
          }
          break;
        }
      }
    }

    const now = new Date();
    for (const group of this.groups) {
      if (this.autoCollapseClosedGroups) {
        const closed = isGroupMarketClosed(
          group.groupName,
          group.children.map((c) => ({ symbol: c.confSymbol, type: c.item?.type })),
          now
        );
        if (group.isClosed !== closed) {
          group.isClosed = closed;
          group.applyCollapseState(
            this.autoCollapseClosedGroups,
            this.collapseSessionTag,
            this.forceExpandAll
          );
          group.updateDescription();
        }
      }
      // 针对处于非 default 排序模式（如涨幅、跌幅、现价）的分组，根据最新行情重新排序
      if (group.sortMode && group.sortMode !== "default" && group.children.length > 1) {
        const sorted = this.sortStockItems(group.children, group.sortMode);
        group.children.length = 0;
        group.children.push(...sorted);
        group.updateDescription();
      }
    }
    // 性能优化：循环内不逐个触发 49 次 IPC 重绘，统一在批量刷新完成后原子性触发 1 次刷新
    this._onDidChangeTreeData.fire();
  }

  private getAllUniqueNodes(): StockItem[] {
    const set = new Set<StockItem>();
    for (const list of this.stockMap.values()) {
      for (const node of list) {
        set.add(node);
      }
    }
    return Array.from(set);
  }

  private bossKeyActive = false;

  setBossKey(active: boolean): void {
    this.bossKeyActive = active;
    for (const group of this.groups) {
      group.setMasked(this.isMasked());
    }
    for (const node of this.getAllUniqueNodes()) {
      node.refresh(node.item, this.isMasked(), this.colorNeutral, undefined, undefined, this.colorScheme);
    }
    this.refreshPortfolioSummaryMask();
    this._onDidChangeTreeData.fire();
  }

  isBossKeyActive(): boolean {
    return this.bossKeyActive;
  }

  private isMasked(): boolean {
    return isDisplayMasked(this.bossKeyActive, this.maskMode);
  }

  setMaskMode(enabled: boolean): void {
    this.maskMode = enabled;
    for (const group of this.groups) {
      group.setMasked(this.isMasked());
    }
    for (const node of this.getAllUniqueNodes()) {
      node.refresh(node.item, this.isMasked(), this.colorNeutral, undefined, undefined, this.colorScheme);
    }
    this.refreshPortfolioSummaryMask();
    this._onDidChangeTreeData.fire();
  }

  setColorNeutral(enabled: boolean): void {
    this.colorNeutral = enabled;
    for (const node of this.getAllUniqueNodes()) {
      node.refresh(node.item, this.isMasked(), this.colorNeutral, undefined, undefined, this.colorScheme);
    }
    this._onDidChangeTreeData.fire();
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}