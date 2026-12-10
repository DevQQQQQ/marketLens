// src/types/index.ts

export type AssetType = "A_SHARE" | "HK_STOCK" | "US_STOCK" | "CRYPTO" | "BSC_TOKEN" | "ALPHA_TOKEN";

/**
 * 板块六项枚举的**唯一真相源**（AGENTS.md §5.3）。
 *
 * 类型 `MarketSection` 直接由这份值列表下标派生，杜绝旧版在 `types` 与 `utils/config`
 * 各写一份导致的「新增板块漏改其一，typecheck 不红但运行时集合漏项」双写风险。
 * `utils/config.ts` 再导出本常量，既有调用点的导入路径不变。
 */
export const MARKET_SECTIONS = ["fund", "aShare", "hkStock", "usStock", "binance", "alpha"] as const;
export type MarketSection = (typeof MARKET_SECTIONS)[number];
export type MarketType = MarketSection;

/**
 * 「有休市概念的板块子集」的唯一定义点。Binance / Alpha 为 7×24 市场，
 * 不得为其合成 `stopOnMarketClosed`（§5.3）；休市键白名单与导入落盘守卫一律取自此。
 */
export const MARKET_CLOSING_SECTIONS = ["fund", "aShare", "hkStock", "usStock"] as const;
export type MarketClosingSection = (typeof MARKET_CLOSING_SECTIONS)[number];

/**
 * 所有板块共有的身份与基础行情字段。
 *
 * 可选数值位一律显式允许 `undefined`：解析层（§5.5）对「上游未供数」的语义就是产出
 * `undefined`（如恒发 `"0"` 的换手率、指数的 `-1` 占位），而不是省略键。
 * 在 `exactOptionalPropertyTypes` 下，省略键与存 `undefined` 是两种类型，
 * 契约必须如实描述后者，否则各抓取服务只能靠类型断言绕过。
 */
export interface QuoteBase {
  id: string;
  name: string;
  symbol: string;
  price: number;
  changePercent: number;

  // ── 通用扩展行情字段 ──
  open?: number | undefined;       // 今日开盘价 / 24h 前参考价
  prevClose?: number | undefined;  // 昨日收盘价
  high?: number | undefined;       // 今日最高价
  low?: number | undefined;        // 今日最低价
  change?: number | undefined;     // 涨跌额
  volume?: number | undefined;     // 成交量
  turnover?: number | undefined;   // 成交额 (USD / CNY / HKD)
  currency?: "CNY" | "USD" | "HKD" | "USDT" | "BTC" | "ETH" | undefined; // 计价货币（稳定币计价对统一 U 本位；BTC/ETH 计价对如实标注计价资产，见 AGENTS.md §5.5）

  // ── 数据新鲜度与展示扩展 ──
  updateTime?: number | undefined; // 行情最后拉取成功时间戳（毫秒）
  alias?: string | undefined;      // 标的自定义展示简称 / 别名
  dataSource?: string | undefined; // 行情数据来源，如 "SafeTrade" | "Binance" | "DexScreener" | "腾讯财经"
}

/** 沪深北股票与场内基金：唯一具备涨跌停价、IOPV 与溢价率的板块 */
export interface AShareQuote extends QuoteBase {
  type: "A_SHARE";
  turnoverRate?: number | undefined;           // 换手率 %
  peTtm?: number | undefined;                  // 市盈率 (TTM)
  pb?: number | undefined;                     // 市净率
  amplitude?: number | undefined;              // 振幅 %
  circulationMarketValue?: number | undefined; // 流通市值 (基准货币单位：元)
  totalMarketValue?: number | undefined;       // 总市值 (基准货币单位：元)
  limitUp?: number | undefined;                // 涨停价
  limitDown?: number | undefined;              // 跌停价
  volumeRatio?: number | undefined;            // 量比
  avgPrice?: number | undefined;               // 日内成交均价
  iopv?: number | undefined;                   // 场内 ETF 实时参考净值 (IOPV)
  premiumRate?: number | undefined;            // 场内 ETF 溢价率 %
}

/** 港股：无涨跌停价、无 IOPV/溢价率 */
export interface HKStockQuote extends QuoteBase {
  type: "HK_STOCK";
  turnoverRate?: number | undefined;
  peTtm?: number | undefined;
  pb?: number | undefined;
  amplitude?: number | undefined;
  circulationMarketValue?: number | undefined;
  totalMarketValue?: number | undefined;
  avgPrice?: number | undefined;
}

/** 美股：字段集与港股一致 */
export interface USStockQuote extends QuoteBase {
  type: "US_STOCK";
  turnoverRate?: number | undefined;
  peTtm?: number | undefined;
  pb?: number | undefined;
  amplitude?: number | undefined;
  circulationMarketValue?: number | undefined;
  totalMarketValue?: number | undefined;
  avgPrice?: number | undefined;
}

/** 中心化交易所加密货币：只有基础行情，无估值与链上字段 */
export interface CryptoQuote extends QuoteBase {
  type: "CRYPTO";
}

/** 链上代币：唯一具备链、DEX、流动性与多周期涨跌幅的板块 */
export interface AlphaQuote extends QuoteBase {
  type: "BSC_TOKEN" | "ALPHA_TOKEN";
  chain?: string | undefined;      // 公链标识，如 "bsc", "solana", "base", "ethereum"
  dex?: string | undefined;        // 所在 DEX，如 "pancakeswap", "raydium", "uniswap", "pumpfun"
  liquidity?: number | undefined;  // 流动性池资金 (USD)
  priceChangeMulti?: {             // 链上多周期涨跌幅 %
    m5?: number | undefined;       // 5 分钟涨跌幅 %
    h1?: number | undefined;       // 1 小时涨跌幅 %
    h6?: number | undefined;       // 6 小时涨跌幅 %
    h24?: number | undefined;      // 24 小时涨跌幅 %
  } | undefined;
}

/**
 * 统一行情数据结构：按 `type` 判别的联合。
 *
 * 字段存在性与板块绑定——`iopv` 只可能出现在 A 股/基金，`chain` 只可能出现在链上代币。
 * 消费方必须先按 `type` 收窄再读取板块专属字段，避免在错误板块上读取恒为 `undefined` 的字段
 * 并误以为「上游没给」与「该板块本就没有」是同一件事。
 */
export type MarketItem = AShareQuote | HKStockQuote | USStockQuote | CryptoQuote | AlphaQuote;

// 兼容别名
export type Quote = MarketItem;

export interface WatchConfigItem {
  symbol: string;
  name?: string;
  type: AssetType;
  cost?: number;   // 持仓买入成本单价
  shares?: number; // 持仓数量/股数/币数
  showInStatusBar?: boolean | undefined; // 已不再影响底部轮播（组内全部标的均参与），仅保留以兼容旧配置
  alias?: string | undefined;           // 标的自定义展示简称 / 别名
}

export interface WatchlistConfig {
  [group: string]: WatchConfigItem[];
}

// ── 价格预警与剧烈波动类型 ──
export interface PriceAlertItem {
  symbol: string;
  name?: string | undefined;
  above?: number | undefined;          // 突破上限价格 (> X)
  below?: number | undefined;          // 跌破下限价格 (< X)
  changePercent?: number | undefined;  // 单日涨跌幅突破绝对值 (|%| >= X)
  rapidMove?: number | undefined;      // 盘中短时急拉/跳水快速异动阈值 (|%| >= X)
  enabled: boolean;        // 是否启用预警
}

export type AlertsConfig = Record<string, PriceAlertItem>;

export type ColorScheme = "greenUpRedDown" | "redUpGreenDown";

/**
 * 分组排序模式候选值：运行时白名单与类型的唯一来源（与 `MARKET_SECTIONS` 同源思路）。
 * 外部输入（备份 JSON、globalState 残留）必须按本列表校验，禁止 `as GroupSortMode` 盲转。
 */
export const GROUP_SORT_MODES = [
  "default",     // 默认顺序（手动排列）
  "changeDesc",  // 按涨幅排序（涨跌幅从高到低）
  "changeAsc",   // 按跌幅排序（涨跌幅从低到高）
  "nameAsc",     // 按名称排序（按股票名称拼音排序）
  "priceDesc",   // 按现价排序（按当前价格从高到低）
] as const;

/** 分组排序模式 */
export type GroupSortMode = (typeof GROUP_SORT_MODES)[number];

export interface MarketLensConfig {
  // ── 全局设置 ──
  autoRefresh: boolean;
  refreshInterval: number;
  maskMode: boolean;
  colorNeutral: boolean;
  colorScheme: ColorScheme;
  statusBar: {
    enabled: boolean;
    holdingEnabled?: boolean;
    holdingInterval?: number;
    carouselInterval?: number;
    inlineMax?: number;
    compact?: boolean | undefined;
  };
  autoCollapseClosedGroups?: boolean;
  proxyPort?: number;
  proxyUrl?: string;

  // ── 分板块独立设置 ──
  fund:    { enabled: boolean; networkMode: "proxy" | "direct"; proxyUrl: string; stopOnMarketClosed: boolean; statusBar: boolean };
  aShare:  { enabled: boolean; networkMode: "proxy" | "direct"; proxyUrl: string; stopOnMarketClosed: boolean; statusBar: boolean };
  hkStock: { enabled: boolean; networkMode: "proxy" | "direct"; proxyUrl: string; stopOnMarketClosed: boolean; statusBar: boolean };
  usStock: { enabled: boolean; networkMode: "proxy" | "direct"; proxyUrl: string; stopOnMarketClosed: boolean; statusBar: boolean };
  binance: { enabled: boolean; networkMode: "proxy" | "direct"; proxyUrl: string; statusBar: boolean };
  alpha:   { enabled: boolean; networkMode: "proxy" | "direct"; proxyUrl: string; statusBar: boolean };

  // ── 自选列表 ──
  watchlist: WatchlistConfig;

  // ── 预警配置 ──
  alerts: AlertsConfig;
  alertNotificationMode: "notification" | "statusBarOnly" | "both";
  alertCooldownMinutes: number;
  autoVolatilityAlert?: boolean;

  // ── 今日打新与申购提醒 ──
  ipoReminder: IpoReminderConfig;

  // ── 持仓总账 ──
  portfolio: { baseCurrency: "CNY" | "USD"; sidebarSummaryEnabled: boolean };
}

export type IpoType = "A_SHARE" | "CONVERTIBLE_BOND" | "HK_STOCK";

export interface IpoItem {
  type: IpoType;
  code: string;
  name: string;
  applyCode?: string | undefined;
  price?: number | string | undefined;
  applyDate?: string | undefined;
  limitOrLots?: string | undefined;
  detail?: string | undefined;
}

export interface IpoReminderConfig {
  enabled: boolean;
  includeAShare: boolean;
  includeConvertibleBond: boolean;
  includeHkShare: boolean;
}

/**
 * 离线行情缓存持久化键名（存放在 VS Code context.globalState 中）
 */
export const GLOBAL_STATE_QUOTE_CACHE_KEY = "marketlens.quoteCache.v1";
