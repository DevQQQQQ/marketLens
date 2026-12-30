// src/ui/statusBar.ts
// 极致摸鱼状态栏：伪装模式 / 老板键 / 颜色脱敏 / 轮播展示

import * as vscode from "vscode";
import type { MarketItem } from "../types/index.ts";
import { getProxyStatus } from "../services/network.ts";
import type { HoldingItemQuote } from "../utils/holdingQuotes.ts";
import { normalizeSymbolKey } from "../utils/symbolIdentity.ts";
import { escapeMarkdownInline, toMarkdownCodeSpan, currencyPrefix, currencySuffix } from "../utils/format.ts";
import { isDisplayMasked } from "../utils/maskState.ts";
import { getHolidayCalendarStatus, getUSSession, getUSSessionLabel } from "../utils/marketHours.ts";
import { isAssetTypeMarketOpen } from "../utils/marketClosed.ts";
import { closePortfolioHud } from "./portfolioHud.ts";
import { MarketPanoramaWebviewPanel } from "./panoramaWebview.ts";
import {
  aggregateHoldingsByCurrency,
  formatFxSourceNote,
  formatFxDetailNote,
  formatPortfolioAmount,
  deriveTodayProfitRate,
  deriveTotalProfitRate,
  type HoldingCurrencyBucket,
  type PortfolioSummary,
} from "../utils/portfolio.ts";

/**
 * 盈亏展示符号（L-15）：|v| < 0.005 时 toFixed(2) 会舍入为 0.00，
 * 负值也归一为 "+" 号，避免 "-0.00" 的负零显示伪影。
 */
function roundedSign(v: number): "+" | "-" {
  return v < 0 && Math.abs(v) >= 0.005 ? "-" : "+";
}

// ────────────────────────────────────────────────────────────────
//  常量与工具函数
// ────────────────────────────────────────────────────────────────

const CAMO_BRANCHES = ["main", "dev", "feat/ui", "fix/perf", "release/v2"];
const CAMO_LABELS = [
  "build", "dep", "pkg", "lint", "test",
  "dist", "chunk", "mod", "lib", "src",
];

/** 把价格伪装成文件大小/构建产物体积 */
function toCamoPrice(price: number): string {
  // 非有限价格（NaN / ±Infinity）不得渲染成 "NaN"，否则伪装态会自曝数据异常。
  // 上游已尽量保证 price 有限，这里做最后一道兜底：非法值显示为占位 0.0。
  if (!Number.isFinite(price) || price === 0) return "0.0";
  if (price < 0.001) return `${(price * 1_000_000).toFixed(0)}n`;
  if (price < 1)     return `${(price * 1000).toFixed(1)}m`;
  if (price >= 1e6)  return `${(price / 1e6).toFixed(2)}M`;
  if (price >= 1000) return `${(price / 1000).toFixed(1)}k`;
  return price.toFixed(1);
}

/** 把实际价格格式化用于正常显示（方案 A：小于 1 按最多 8 位小数去尾零并至少保留 4 位，小于 1e-8 回退科学计数法） */
export function toDisplayPrice(price: number): string {
  if (!Number.isFinite(price) || price === 0) return "0.00";
  const prefix = price < 0 ? "-" : "";
  const abs = Math.abs(price);
  if (abs < 1e-8) return `${prefix}${abs.toExponential(3)}`;
  if (abs < 1) {
    const parts = abs.toFixed(8).split(".");
    const trimmed = parts[1]!.replace(/0+$/, "");
    const dec = trimmed.length >= 4 ? trimmed : trimmed.padEnd(4, "0");
    return `${prefix}${parts[0]}.${dec}`;
  }
  if (abs < 10)  return `${prefix}${abs.toFixed(3)}`;
  return `${prefix}${abs.toFixed(2)}`;
}

/** 确定性 hash，用于把 symbol 稳定映射到伪装标签（不随机，保证同一资产标签一致） */
function symbolHash(str: string): number {
  let h = 0;
  for (const c of str) { h = (h * 31 + c.charCodeAt(0)) & 0xffff; }
  return h;
}

function camoLabel(item: MarketItem): string {
  return CAMO_LABELS[symbolHash(item.id ?? item.symbol) % CAMO_LABELS.length]!;
}

function camoBranch(item: MarketItem): string {
  return CAMO_BRANCHES[symbolHash(item.symbol) % CAMO_BRANCHES.length]!;
}

/**
 * 截断过长的状态栏展示名称（按显示宽度估算：非 ASCII 计 2、ASCII 计 1），
 * 减少轮播切换时状态栏左右宽度剧烈波动。
 */
function truncateStatusName(name: string, maxUnits: number = 14): string {
  let units = 0;
  let out = "";
  for (const ch of name) {
    const w = ch.charCodeAt(0) > 0x7f ? 2 : 1;
    if (units + w > maxUnits) {
      return `${out}…`;
    }
    units += w;
    out += ch;
  }
  return name;
}

const STALE_THRESHOLD_MS = 180_000;

function isQuoteMarketOpen(q: MarketItem, now: Date): boolean {
  // 休市口径统一委托 marketClosed.ts 的穷尽映射，禁止在 UI 层另写 type switch 造成与预警/树视图漂移
  return isAssetTypeMarketOpen(q.type, now);
}

// ────────────────────────────────────────────────────────────────
//  StatusBar 主类
// ────────────────────────────────────────────────────────────────

export interface StatusBarOptions {
  maskMode: boolean;
  colorNeutral: boolean;
  colorScheme?: "greenUpRedDown" | "redUpGreenDown";
}

export class StatusBar implements vscode.Disposable {
  private readonly barItem: vscode.StatusBarItem;
  private readonly holdingBarItem: vscode.StatusBarItem;

  // 行情数据
  private quotes: MarketItem[] = [];

  // 持仓数据
  private holdings: HoldingItemQuote[] = [];
  private holdingEnabled = true;
  private holdingInterval = 3;
  private holdingIndex = 0;
  // 持仓总账（跨币种统一折算，由 scheduler 经单一计算出口推送）
  private portfolioSummary: PortfolioSummary | undefined;
  private holdingTimer: ReturnType<typeof setInterval> | undefined;
  /** 当前定时器采用的轮播间隔；间隔变化时必须重建，否则用户调整间隔不生效 */
  private holdingTimerInterval: number | undefined;

  // 状态开关
  private maskMode: boolean;
  private colorNeutral: boolean;
  private colorScheme: "greenUpRedDown" | "redUpGreenDown";
  private bossKeyActive = false;
  private compactMode = false;
  /** hide() 显式隐藏后为 true：闪光/轮播不得自行把状态栏重新 show 出来 */
  private barHidden = false;
  private lastFetchTimestamp: number | undefined;

  // 网络退避状态（用于状态栏 Tooltip 提示）
  private networkBackoffFailures = 0;
  private networkBackoffSeconds = 0;
  private tencentFailures = 0;
  private tencentFailedSections: string[] = [];
  private cryptoFailures = 0;
  private cryptoFailedSections: string[] = [];

  // 轮播
  private carouselIndex = 0;
  private carouselTimer: ReturnType<typeof setInterval> | undefined;
  private carouselIntervalSeconds = 3;
  private carouselTimerIntervalSeconds: number | undefined;
  private inlineMax = 3; // ≤inlineMax 个时全部显示，>inlineMax 时轮播

  // ── 构造 ────────────────────────────────────────────────────────

  constructor(options: StatusBarOptions) {
    this.maskMode    = options.maskMode;
    this.colorNeutral = options.colorNeutral;
    this.colorScheme  = options.colorScheme || "redUpGreenDown";

    // 1. 行情条 (priority 100)
    this.barItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100
    );
    if (this.maskMode) {
      // 初始即脱敏时不得先闪现插件名再等首轮渲染收敛
      this.barItem.command = undefined;
      this.barItem.text = "";
      this.barItem.tooltip = undefined;
      this.barItem.hide();
    } else {
      this.barItem.command = "marketlens.watchlist.focus";
      this.barItem.text    = "$(graph-line) MarketLens…";
      this.barItem.show();
    }

    // 2. 持仓盈亏独立轮播条 (priority 99，自然排列在行情条右侧)
    this.holdingBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      99
    );
    this.holdingBarItem.command = "marketlens.showPortfolioSummary";
    this.holdingBarItem.text    = "";
  }

  // ── 公共 API ────────────────────────────────────────────────────

  /** 同步后台网络退避状态到状态栏悬停提示 */
  setNetworkBackoff(consecutiveFailures: number, nextRetrySeconds: number = 0): void {
    const nextFailures = Math.max(0, consecutiveFailures);
    const nextSec = Math.max(0, nextRetrySeconds);
    if (this.networkBackoffFailures === nextFailures && this.networkBackoffSeconds === nextSec) {
      return;
    }
    this.networkBackoffFailures = nextFailures;
    this.networkBackoffSeconds = nextSec;
    if (!this.bossKeyActive && this.quotes.length > 0 && !this.flashAlertTimer) {
      this.render();
    }
  }

  /** 同步腾讯行情通道局部故障状态到状态栏悬停提示 */
  setTencentStatus(consecutiveFailures: number, failedSections: string[] = []): void {
    const nextFailures = Math.max(0, consecutiveFailures);
    const nextSections = failedSections.join("、");
    if (this.tencentFailures === nextFailures && this.tencentFailedSections.join("、") === nextSections) {
      return;
    }
    this.tencentFailures = nextFailures;
    this.tencentFailedSections = [...failedSections];
    if (!this.bossKeyActive && this.quotes.length > 0 && !this.flashAlertTimer) {
      this.render();
    }
  }

  /**
   * 同步加密/链上通道（Binance / SafeTrade / Alpha）故障状态。
   *
   * 与腾讯通道分开一条：两者故障域不同（走代理 vs 直连腾讯），混在一起会让用户
   * 按错误方向排查（看到「腾讯行情通道异常」去查腾讯，实际是本地代理挂了）。
   */
  setCryptoStatus(consecutiveFailures: number, failedSections: string[] = []): void {
    const nextFailures = Math.max(0, consecutiveFailures);
    const nextSections = failedSections.join("、");
    if (this.cryptoFailures === nextFailures && this.cryptoFailedSections.join("、") === nextSections) {
      return;
    }
    this.cryptoFailures = nextFailures;
    this.cryptoFailedSections = [...failedSections];
    if (!this.bossKeyActive && this.quotes.length > 0 && !this.flashAlertTimer) {
      this.render();
    }
  }

  /** 更新状态栏行情轮播间隔（秒）与平铺上限 */
  setCarouselConfig(intervalSeconds: number, inlineMax: number): void {
    const nextInterval = Number.isFinite(intervalSeconds)
      ? Math.min(60, Math.max(1, Math.round(intervalSeconds)))
      : 3;
    const nextInlineMax = Number.isFinite(inlineMax)
      ? Math.min(5, Math.max(1, Math.round(inlineMax)))
      : 3;
    if (nextInterval === this.carouselIntervalSeconds && nextInlineMax === this.inlineMax) {
      return;
    }
    this.carouselIntervalSeconds = nextInterval;
    this.inlineMax = nextInlineMax;
    if (!this.bossKeyActive && this.quotes.length > 0) {
      this.restartCarousel();
      if (!this.flashAlertTimer) {
        this.render();
      }
    }
  }

  /** 更新全量行情数据，触发显示刷新 */
  setQuotes(quotes: MarketItem[], forceRender: boolean = false): void {
    const prevCount = this.quotes.length;
    const prevCurrent = this.quotes[this.carouselIndex];
    const prevSymbolKey = prevCurrent ? normalizeSymbolKey(prevCurrent.symbol) : undefined;
    const wasCarouselRunning = this.isCarouselRunning();

    this.quotes = quotes;
    if (this.quotes.length > 0) {
      let maxUpdateTime = 0;
      for (const q of this.quotes) {
        if (typeof q.updateTime === "number" && Number.isFinite(q.updateTime) && q.updateTime > maxUpdateTime) {
          maxUpdateTime = q.updateTime;
        }
      }
      this.lastFetchTimestamp = maxUpdateTime > 0 ? maxUpdateTime : Date.now();
    }
    if (this.quotes.length === 0) {
      this.carouselIndex = 0;
      this.stopCarousel();
      this.barItem.text = "";
      this.barItem.tooltip = undefined;
      this.barItem.hide();
      return;
    }
    // 保持轮播进度连续：优先按当前正在展示的标的身份重新定位索引，
    // 避免开/休市折叠或自选数量变化时突然跳回第 1 条。
    let matchedIdx = -1;
    if (prevSymbolKey) {
      matchedIdx = this.quotes.findIndex((q) => normalizeSymbolKey(q.symbol) === prevSymbolKey);
      if (matchedIdx >= 0) {
        this.carouselIndex = matchedIdx;
      } else {
        this.carouselIndex = Math.min(this.carouselIndex, this.quotes.length - 1);
      }
    } else if (this.carouselIndex >= this.quotes.length) {
      this.carouselIndex = 0;
    }
    if (this.bossKeyActive) {
      return;
    }
    // 预警闪光期间（flashAlertTimer 未清）保持闪光文案与停轮播状态：只更新底层行情数据，
    // 不重启轮播、不渲染，避免下一轮行情刷新把 15s 预警闪光顶掉（P2-1）。
    if (this.flashAlertTimer !== undefined) {
      return;
    }
    this.restartCarousel();
    // 短间隔轮播中且当前标的仍在列表内时，交由下一次轮播 tick 自然渲染，
    // 避免后台刷新在两次轮播之间插入额外闪动；首次加载、平铺模式或标的变更时立即刷新。
    const shouldRenderNow =
      forceRender ||
      prevCount === 0 ||
      this.quotes.length <= this.inlineMax ||
      !wasCarouselRunning ||
      matchedIdx < 0 ||
      this.carouselIntervalSeconds > 5;
    if (shouldRenderNow) {
      this.render();
    }
  }

  /** 更新全量持仓数据与持仓状态栏配置，触发持仓盈亏条目刷新 */
  setHoldings(
    holdings: HoldingItemQuote[],
    enabled: boolean = true,
    intervalSeconds: number = 3
  ): void {
    const prevCount = this.holdings.length;
    this.holdings = holdings;
    this.holdingEnabled = enabled;
    this.holdingInterval = Number.isFinite(intervalSeconds)
      ? Math.min(60, Math.max(1, Math.round(intervalSeconds)))
      : 3;

    if (!this.hasHoldingContent() || !this.holdingEnabled || this.displayMasked) {
      this.holdingIndex = 0;
      this.stopHoldingCarousel();
      this.holdingBarItem.text = "";
      this.holdingBarItem.tooltip = undefined;
      this.holdingBarItem.hide();
      return;
    }

    if (this.holdings.length === 0) {
      // 轮播子集为空但全量总账非空：只保留第 0 帧，不启动定时器，也不能 hide
      this.holdingIndex = 0;
      this.stopHoldingCarousel();
      this.renderHolding();
      return;
    }

    const totalFrames = this.holdings.length + 1;
    if (prevCount !== this.holdings.length || this.holdingIndex >= totalFrames) {
      this.holdingIndex = 0;
    }

    this.restartHoldingCarousel();
    this.renderHolding();
  }

  /**
   * 是否存在可独立展示的第 0 帧「统一折算总账」。
   *
   * 总账取数口径（forPortfolio）与持仓轮播口径不同：前者忽略板块 statusBar 开关与
   * 休市折叠，只看板块 enabled。因此「轮播标的为 0、总账非空」是合法且常见的状态
   * （如关掉 A 股轮播、周末休市），此时第 0 帧仍必须显示，否则三入口缺一。
   */
  private hasPortfolioFrame(): boolean {
    return !!this.portfolioSummary && this.portfolioSummary.total.count > 0;
  }

  /** 持仓条是否有可展示内容（明细帧或总账第 0 帧） */
  private hasHoldingContent(): boolean {
    return this.holdings.length > 0 || this.hasPortfolioFrame();
  }

  /**
   * 更新持仓总账（跨币种统一折算）。scheduler 每轮刷新后推送；
   * summary 为 undefined 表示清空（如全部持仓移除）。
   */
  setPortfolioSummary(summary: PortfolioSummary | undefined): void {
    this.portfolioSummary = summary;
    if (this.holdingIndex === 0) {
      this.renderHolding();
    }
  }

  /** 显示状态栏 */
  show(): void {
    this.barHidden = false;
    if (!this.bossKeyActive && this.quotes.length > 0) {
      this.barItem.show();
      this.render();
    } else if (this.quotes.length === 0) {
      this.barItem.text = "";
      this.barItem.hide();
    }
    if (this.holdingEnabled && !this.displayMasked && this.hasHoldingContent()) {
      this.restartHoldingCarousel();
      this.renderHolding();
    }
  }

  /** 隐藏状态栏 */
  hide(): void {
    this.barHidden = true;
    this.cancelFlashAlert();
    this.barItem.hide();
    // 行情轮播定时器与持仓轮播一样必须在此停掉：否则 hide() 后定时器仍在跑，
    // 每帧还会把已隐藏的 barItem 重新 show 出来（render() 里会 show），
    // 造成「隐藏了却隔几秒又自己冒出来」的状态栏幽灵。
    this.stopCarousel();
    this.stopHoldingCarousel();
    this.holdingBarItem.hide();
  }

  /** 切换伪装模式 */
  setMaskMode(enabled: boolean): void {
    this.maskMode = enabled;
    if (this.maskMode) {
      this.cancelFlashAlert();
    }
    // 这里是 maskMode 的唯一写入口（命令 / 设置面板 / 配置变更最终都落到这里）：
    // 脱敏激活时必须同步收掉已打开的总账 HUD 与行情中心，否则真实财务数据会残留在屏幕上。
    // 行情中心没有任何脱敏渲染能力（面板打开后数据不会随 maskMode 重绘），只能整块关闭。
    if (this.maskMode) {
      closePortfolioHud();
      MarketPanoramaWebviewPanel.closeIfVisible();
    }
    this.render();
    if (this.maskMode) {
      // 模式 B：摸鱼伪装模式下一票否决彻底隐藏持仓盈亏状态栏条目
      this.stopHoldingCarousel();
      this.holdingBarItem.text = "";
      this.holdingBarItem.tooltip = undefined;
      this.holdingBarItem.hide();
    } else {
      if (this.holdingEnabled && !this.displayMasked && this.hasHoldingContent()) {
        this.restartHoldingCarousel();
        this.renderHolding();
      }
    }
  }

  /** 切换状态栏紧凑模式（省略价格，仅显示 名称+涨跌幅） */
  setCompact(enabled: boolean): void {
    this.compactMode = !!enabled;
    this.render();
  }

  /** 切换颜色脱敏模式（纯白/无红绿） */
  setColorNeutral(enabled: boolean): void {
    this.colorNeutral = enabled;
    this.render();
    if (!this.displayMasked && this.holdings.length > 0) {
      this.renderHolding();
    }
  }

  /** 切换涨跌配色方案（红涨绿跌 / 绿涨红跌） */
  setColorScheme(scheme: "greenUpRedDown" | "redUpGreenDown"): void {
    this.colorScheme = scheme || "redUpGreenDown";
    this.render();
    if (!this.displayMasked && this.holdings.length > 0) {
      this.renderHolding();
    }
  }

  /**
   * 老板键：按下后立即隐藏状态栏所有市场信息；再次按下恢复。
   * @param forceState 可选强制设置状态（true 为隐藏，false 为显示）
   */
  toggleBossKey(forceState?: boolean): boolean {
    this.bossKeyActive = forceState !== undefined ? forceState : !this.bossKeyActive;
    // 老板键一票否决所有真实数据展示：已打开的总账 HUD 必须同帧关闭。
    // 这里是 bossKeyActive 的唯一写入口，覆盖 Alt+M、设置面板自动退出等全部路径。
    if (this.bossKeyActive) {
      closePortfolioHud();
      MarketPanoramaWebviewPanel.closeIfVisible();
    }
    if (this.bossKeyActive) {
      this.cancelFlashAlert();
      this.stopCarousel();
      this.stopHoldingCarousel();
      this.barItem.text = "";
      this.barItem.tooltip = "";
      this.barItem.hide();
      this.holdingBarItem.text = "";
      this.holdingBarItem.tooltip = undefined;
      this.holdingBarItem.hide();
    } else {
      this.barItem.show();
      this.restartCarousel();
      this.render();
      if (this.holdingEnabled && !this.displayMasked && this.hasHoldingContent()) {
        this.restartHoldingCarousel();
        this.renderHolding();
      }
    }
    return this.bossKeyActive;
  }

  isHoldingCarouselRunning(): boolean {
    return this.holdingTimer !== undefined;
  }

  isBossKeyActive(): boolean {
    return this.bossKeyActive;
  }

  /** 简洁展示模式（伪装摸鱼）是否处于开启状态，供脱敏状态快照来源读取 */
  isMaskModeActive(): boolean {
    return this.maskMode;
  }

  /**
   * 当前是否处于「可见面必须脱敏」状态（老板键或简洁展示模式任一激活）。
   *
   * 状态栏内部的持仓轮播/渲染守卫必须走 maskState 的共享谓词：
   * 各处手写 `bossKeyActive || maskMode` 等价条件，一旦脱敏来源增加就必然漏项（§5.4）。
   */
  private get displayMasked(): boolean {
    return isDisplayMasked(this.bossKeyActive, this.maskMode);
  }

  /** 检查轮播定时器是否处于活跃运行状态（供单元测试和状态检查使用） */
  isCarouselRunning(): boolean {
    return this.carouselTimer !== undefined;
  }

  // ── 轮播 ────────────────────────────────────────────────────────

  private restartCarousel(): void {
    if (this.bossKeyActive) {
      this.stopCarousel();
      return;
    }
    if (this.quotes.length > this.inlineMax) {
      if (this.carouselTimer !== undefined && this.carouselTimerIntervalSeconds === this.carouselIntervalSeconds) {
        return;
      }
      this.stopCarousel();
      this.carouselTimerIntervalSeconds = this.carouselIntervalSeconds;
      this.carouselTimer = setInterval(() => {
        this.carouselIndex =
          (this.carouselIndex + 1) % this.quotes.length;
        this.render();
      }, this.carouselIntervalSeconds * 1000);
    } else {
      this.stopCarousel();
    }
  }

  private stopCarousel(): void {
    if (this.carouselTimer !== undefined) {
      clearInterval(this.carouselTimer);
      this.carouselTimer = undefined;
      this.carouselTimerIntervalSeconds = undefined;
    }
  }

  // ── 渲染 ────────────────────────────────────────────────────────

  private hasStaleActiveQuote(nowMs: number = Date.now()): boolean {
    const now = new Date(nowMs);
    for (const q of this.quotes) {
      if (
        typeof q.updateTime === "number" &&
        Number.isFinite(q.updateTime) &&
        q.updateTime > 0 &&
        isQuoteMarketOpen(q, now) &&
        nowMs - q.updateTime > STALE_THRESHOLD_MS
      ) {
        return true;
      }
    }
    return false;
  }

  private render(): void {
    if (this.barHidden) {
      this.barItem.hide();
      return;
    }
    if (this.bossKeyActive || this.quotes.length === 0) {
      this.barItem.text = "";
      this.barItem.tooltip = undefined;
      this.barItem.hide();
      return;
    }

    // 决定要显示哪些条目
    let visible: MarketItem[];
    const needCarousel = this.quotes.length > this.inlineMax;
    if (needCarousel) {
      visible = [this.quotes[this.carouselIndex]!]; // 轮播模式：一次显示 1 条
    } else {
      visible = this.quotes;                        // 内联模式：全部显示
    }

    if (this.maskMode) {
      this.renderCamouflage(visible, needCarousel);
    } else {
      this.renderNormal(visible, needCarousel);
    }
  }

  /** 正常模式：显示真实名称、价格与涨跌幅 */
  private renderNormal(visible: MarketItem[], carousel: boolean): void {
    const parts = visible.map((q) => {
      const rawName = q.alias || q.name;
      // 内联与轮播统一截断：内联模式下未截断的长名称会把状态栏撑得过宽，
      // 挤占其他条目的显示空间（§ 可用性）。轮播单条展示本就依赖截断控制宽度。
      const displayName = truncateStatusName(rawName);
      // 美股在非盘中时段拿到的可能是盘前/盘后/夜盘价，不标注会让用户误读为常规收盘价。
      // 仅在正常模式取用：伪装态出现「盘前」等于自曝这是一只美股（AGENTS.md §5.4）。
      const sessionTag = q.type === "US_STOCK" ? `·${getUSSessionLabel(getUSSession())}` : "";
      const sign   = q.changePercent >= 0 ? "+" : "";
      const arrow  = q.changePercent >= 0 ? "▲" : "▼";
      if (this.compactMode) {
        return `${displayName}${sessionTag} ${arrow}${sign}${q.changePercent.toFixed(2)}%`;
      }
      const price  = toDisplayPrice(q.price);
      return `${displayName}${sessionTag} ${price} ${arrow}${sign}${q.changePercent.toFixed(2)}%`;
    });

    const progressPrefix = carousel
      ? `(${this.carouselIndex + 1}/${this.quotes.length}) `
      : "";

    const isStale = this.hasStaleActiveQuote();
    const prefixIcon = isStale ? "$(warning)" : "$(graph-line)";
    const staleBadge = isStale ? "  ⚠ 3m+" : "";
    this.barItem.command = "marketlens.watchlist.focus";
    this.barItem.text = `${prefixIcon} ${progressPrefix}${parts.join("  |  ")}${staleBadge}`;

    let tip = "MarketLens — 点击定位自选看板";
    if (this.lastFetchTimestamp) {
      const tsDate = new Date(this.lastFetchTimestamp);
      const isSameDay = tsDate.toDateString() === new Date().toDateString();
      const timeStr = isSameDay
        ? tsDate.toLocaleTimeString("zh-CN", { hour12: false })
        : tsDate.toLocaleString("zh-CN", { hour12: false });
      tip += `\n🕒 最后刷新: ${timeStr}`;
    }
    if (isStale) {
      tip += `\n⏳ 数据陈旧：交易时段内已超过 3 分钟未更新（可能为离线缓存或网络延迟）`;
    }
    const proxyStatus = getProxyStatus();
    if (proxyStatus.inCooldown) {
      tip += `\n⚠️ 代理不可达 (冷却中 ${proxyStatus.cooldownRemainingSeconds}s)`;
    } else if (proxyStatus.activePort) {
      tip += `\n🌐 本地代理: 已连接 (127.0.0.1)`;
    } else if (proxyStatus.isGatewayProxy) {
      tip += `\n🌐 网关代理: 软路由/透明代理已生效`;
    }
    if (this.networkBackoffFailures >= 2) {
      const retryHint = this.networkBackoffSeconds > 0 ? `，${this.networkBackoffSeconds}s 后重试` : "";
      tip += `\n⚠️ 行情连接异常，已进入退避重试 (连续失败 ${this.networkBackoffFailures} 次${retryHint})`;
    } else if (this.tencentFailures >= 2 && this.tencentFailedSections.length > 0) {
      tip += `\n⚠️ 腾讯行情通道异常 (${this.tencentFailedSections.join("、")} 连续失败 ${this.tencentFailures} 次)`;
    }
    if (this.cryptoFailures >= 2 && this.cryptoFailedSections.length > 0) {
      tip += `\n⚠️ 加密行情通道异常 (${this.cryptoFailedSections.join("、")} 连续失败 ${this.cryptoFailures} 次)`;
    }
    const calStatus = getHolidayCalendarStatus();
    if (calStatus === "expired") {
      tip += `\n📅 休市日历已超出覆盖年份，请升级插件以防假日误判`;
    } else if (calStatus === "expiring") {
      tip += `\n📅 休市日历即将到期，建议年底前升级插件`;
    }
    this.barItem.tooltip = tip;
    this.applyColor(visible[0]);
  }

  /**
   * 伪装模式：把价格、名称全部替换为 git/build 风格文本，并用 diff 行数无损编码涨跌方向与幅度。
   * 示例：git:(main) build: 79.6k (+21) | dep: 2.5k (-15)  [1/5]
   */
  private renderCamouflage(visible: MarketItem[], carousel: boolean): void {
    const branch = camoBranch(visible[0]!);
    const parts = visible.map((q) => {
      const pct = Number.isFinite(q.changePercent) ? q.changePercent : 0;
      const diffLines = Math.round(Math.abs(pct) * 10);
      const diffTag = pct > 0 ? `+${diffLines}` : pct < 0 ? `-${diffLines}` : "+0";
      return `${camoLabel(q)}: ${toCamoPrice(q.price)} (${diffTag})`;
    });
    const countPart = carousel
      ? ` [${this.carouselIndex + 1}/${this.quotes.length}]`
      : "";
    this.barItem.text = `$(git-branch) ${branch}${countPart}  ${parts.join("  |  ")}`;
    // 伪装态下 tooltip 与点击命令必须一并收敛，防止悬停或误触自曝（AGENTS.md §5.4）
    this.barItem.command = undefined;
    this.barItem.tooltip = undefined;
    // 伪装模式下强制无色
    this.barItem.backgroundColor = undefined;
    this.barItem.color = undefined;
  }

  /**
   * 应用涨跌颜色
   * - colorNeutral 开启时：强制无色（白色/主题默认色），不刺眼
   * - 正常时：
   *   - redUpGreenDown (默认，国内习惯)：上涨使用状态栏红色背景，下跌恢复默认
   *   - greenUpRedDown (国际习惯)：下跌使用状态栏红色背景，上涨恢复默认
   */
  private applyColor(quote: MarketItem | undefined): void {
    if (!quote || this.colorNeutral) {
      this.barItem.backgroundColor = undefined;
      this.barItem.color = undefined;
      return;
    }
    const isRedUp = this.colorScheme === "redUpGreenDown";
    const isRed = isRedUp ? quote.changePercent > 0.01 : quote.changePercent < -0.01;
    if (isRed) {
      this.barItem.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.errorBackground"
      );
    } else {
      this.barItem.backgroundColor = undefined;
    }
    this.barItem.color = undefined;
  }

  private flashAlertTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * 临时高亮展示预警信息，并在指定时长后恢复日常轮播
   */
  /** 取消预警闪光并复位点击命令（hide/脱敏/老板键共用，防定时器到期后状态栏自行重现）。 */
  private cancelFlashAlert(): void {
    if (this.flashAlertTimer !== undefined) {
      clearTimeout(this.flashAlertTimer);
      this.flashAlertTimer = undefined;
    }
    this.barItem.command = "marketlens.watchlist.focus";
  }

  flashAlert(text: string, durationMs: number = 15000): void {
    // 简洁展示模式 / 老板键激活期间：预警闪光会顶掉伪装文本并暴露真实行情，必须静默拒绝。
    if (this.displayMasked || this.barHidden) {
      return;
    }
    if (this.flashAlertTimer !== undefined) {
      clearTimeout(this.flashAlertTimer);
      this.flashAlertTimer = undefined;
    }

    this.stopCarousel();
    this.barItem.text = text;
    this.barItem.show();
    // 预警闪光期间点击与悬停也必须收敛：不复位 command/tooltip 的话，用户点一下
    // 或悬停就会进入真实自选看板/看到真实 Tooltip，等于把「闪光」变成「放大」。
    this.barItem.command = undefined;
    this.barItem.tooltip = undefined;

    this.flashAlertTimer = setTimeout(() => {
      this.flashAlertTimer = undefined;
      this.barItem.command = "marketlens.watchlist.focus";
      if (this.barHidden || this.displayMasked) {
        this.barItem.hide();
        return;
      }
      this.restartCarousel();
      this.render();
    }, durationMs);
  }

  // ── 持仓轮播与渲染 ──────────────────────────────────────────────

  /**
   * 按币种聚合持仓——委托 `portfolio.ts` 的共享出口（AGENTS.md §5.5 禁止两处累加逻辑）。
   * 持仓条第 0 帧概览与持仓看板 Tooltip 共用本方法。
   */
  private aggregateHoldings(): Array<[string, HoldingCurrencyBucket]> {
    return Array.from(aggregateHoldingsByCurrency(this.holdings).entries());
  }

  private restartHoldingCarousel(): void {
    if (this.displayMasked || !this.holdingEnabled || this.holdings.length === 0) {
      this.stopHoldingCarousel();
      return;
    }
    // 每轮行情刷新都会走 setHoldings() → 本方法。旧实现无条件重建定时器，计时基准每次归零：
    // refreshInterval < holdingInterval 时定时器永远来不及触发，持仓条冻结在第 0 帧；
    // 即便前者更大，实际轮播周期也被拉成刷新间隔而非用户设定值。与行情轮播
    // restartCarousel() 一致：只在定时器缺失或间隔变化时重建。
    if (this.holdingTimer !== undefined && this.holdingTimerInterval === this.holdingInterval) {
      return;
    }
    this.stopHoldingCarousel();
    if (this.holdings.length + 1 > 1) {
      this.holdingTimerInterval = this.holdingInterval;
      this.holdingTimer = setInterval(() => {
        // 帧数动态取当前持仓数：持仓增减后无需重建定时器，闭包也不会残留旧 totalFrames
        const frames = this.holdings.length + 1;
        this.holdingIndex = frames > 0 ? (this.holdingIndex + 1) % frames : 0;
        this.renderHolding();
      }, this.holdingInterval * 1000);
    }
  }

  private stopHoldingCarousel(): void {
    if (this.holdingTimer !== undefined) {
      clearInterval(this.holdingTimer);
      this.holdingTimer = undefined;
    }
    this.holdingTimerInterval = undefined;
  }

  private renderHolding(): void {
    if (this.displayMasked || !this.holdingEnabled || !this.hasHoldingContent()) {
      this.holdingBarItem.text = "";
      this.holdingBarItem.tooltip = undefined;
      this.holdingBarItem.hide();
      return;
    }

    this.holdingBarItem.show();

    if (this.holdingIndex === 0) {
      // ── 第 0 帧：全账户总持仓概览（优先统一折算总账，无总账时回退原生币种格式） ──
      if (this.portfolioSummary && this.portfolioSummary.total.count > 0) {
        const sum = this.portfolioSummary;
        const bSym = sum.base === "CNY" ? "¥" : "$";
        const mFmt = formatPortfolioAmount(sum.total.marketVal);
        const todayRate = deriveTodayProfitRate(sum.total);
        const rSign = roundedSign(sum.total.todayProfit);
        // 第 0 帧升级为总账后仍保留今日盈亏金额；紧凑模式下让位给宽度
        const todayAmount = this.compactMode
          ? ""
          : ` ｜ 今日 ${rSign}${bSym}${formatPortfolioAmount(sum.total.todayProfit)}`;
        this.holdingBarItem.text = `$(briefcase) 总资产: ${bSym}${mFmt} (${rSign}${Math.abs(todayRate).toFixed(2)}%)${todayAmount}`;
        this.applyHoldingColor(sum.total.todayProfit > 0, Math.abs(sum.total.todayProfit) < 0.01);
        this.holdingBarItem.tooltip = this._buildHoldingBarTooltip();
        return;
      }

      const entries = this.aggregateHoldings().sort((a, b) => b[1].count - a[1].count);
      if (entries.length === 0) {
        // 理论上只在「总账被清空但 holdings 尚未同步」的瞬态出现，保持不渲染脏帧
        this.holdingBarItem.text = "";
        this.holdingBarItem.tooltip = undefined;
        this.holdingBarItem.hide();
        return;
      }
      const [primaryCur, primaryData] = entries[0]!;
      const pSym = currencyPrefix(primaryCur);
      const pSuf = currencySuffix(primaryCur);
      const tSign = roundedSign(primaryData.todayProfit);
      const fSign = roundedSign(primaryData.totalProfit);
      const tFmt = formatPortfolioAmount(primaryData.todayProfit);
      const fFmt = formatPortfolioAmount(primaryData.totalProfit);

      let text = `$(briefcase) 今日: ${tSign}${pSym}${tFmt}${pSuf} ｜ 浮盈: ${fSign}${pSym}${fFmt}${pSuf}`;
      if (entries.length > 1) {
        const extras = entries.slice(1).map(([c, d]) => {
          const s = currencyPrefix(c);
          const suf = currencySuffix(c);
          const sign = roundedSign(d.totalProfit);
          return `${sign}${s}${formatPortfolioAmount(d.totalProfit)}${suf}`;
        });
        text += ` (${extras.join(", ")})`;
      }

      this.holdingBarItem.text = text;
      this.applyHoldingColor(primaryData.totalProfit > 0, Math.abs(primaryData.totalProfit) < 0.01);
    } else {
      // ── 第 1..N 帧：按次序轮播已持仓的具体标的 ──
      const h = this.holdings[this.holdingIndex - 1];
      if (!h) {
        this.holdingIndex = 0;
        this.renderHolding();
        return;
      }
      const curSym = currencyPrefix(h.currency);
      const curSuf = currencySuffix(h.currency);
      const profit = (h.price - h.cost) * h.shares;
      const pSign = roundedSign(profit);
      const pFmt = formatPortfolioAmount(profit);
      const rateText = this.formatHoldingRate(h.cost, h.price, h.shares);

      this.holdingBarItem.text = `$(briefcase) ${h.name}: ${pSign}${curSym}${pFmt}${curSuf} (${rateText}) [${this.holdingIndex}/${this.holdings.length}]`;
      this.applyHoldingColor(profit > 0, Math.abs(profit) < 0.01);
    }

    this.holdingBarItem.tooltip = this._buildHoldingBarTooltip();
  }

  private _buildHoldingBarTooltip(): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.isTrusted = false;
    md.supportHtml = false;

    const entries = this.aggregateHoldings();

    md.appendMarkdown(`### 💼 持仓盈亏独立对账看板\n\n`);
    if (entries.length === 0) {
      md.appendMarkdown(`_当前没有标的参与状态栏轮播（板块轮播开关或休市折叠已过滤），本看板与下方明细为空。_\n\n`);
    } else if (entries.length === 1) {
      const [cur, d] = entries[0]!;
      const s = currencyPrefix(cur);
      const suf = currencySuffix(cur);
      const tSign = roundedSign(d.todayProfit);
      const fSign = roundedSign(d.totalProfit);
      const tFmt = formatPortfolioAmount(d.todayProfit);
      const fFmt = formatPortfolioAmount(d.totalProfit);
      const mFmt = formatPortfolioAmount(d.marketVal);
      const cFmt = formatPortfolioAmount(d.costVal);
      const totalRate = deriveTotalProfitRate(d);
      const rSign = roundedSign(totalRate);

      md.appendMarkdown(`| 统计指标 | 数值表现 |\n| :--- | :--- |\n`);
      md.appendMarkdown(`| **今日总盈亏** | **${tSign}${s}${tFmt}${suf}** |\n`);
      md.appendMarkdown(`| **累计总浮盈** | **${fSign}${s}${fFmt}${suf} (${rSign}${Math.abs(totalRate).toFixed(2)}%)** |\n`);
      md.appendMarkdown(`| **持仓总市值** | ${s}${mFmt}${suf} |\n`);
      md.appendMarkdown(`| **持仓总本金** | ${s}${cFmt}${suf} |\n\n`);
    } else {
      md.appendMarkdown(`| 币种 | 今日盈亏 | 累计浮盈 | 当前市值 | 持仓本金 |\n| :--- | :--- | :--- | :--- | :--- |\n`);
      for (const [cur, d] of entries) {
        const s = currencyPrefix(cur);
        const suf = currencySuffix(cur);
        const tSign = roundedSign(d.todayProfit);
        const fSign = roundedSign(d.totalProfit);
        const tFmt = formatPortfolioAmount(d.todayProfit);
        const fFmt = formatPortfolioAmount(d.totalProfit);
        const mFmt = formatPortfolioAmount(d.marketVal);
        const cFmt = formatPortfolioAmount(d.costVal);
        const label =
          cur === "CNY" ? "人民币 (¥)" :
          cur === "HKD" ? "港币 (HK$)" :
          cur === "USDT" ? "U 本位 (USDT $)" :
          cur === "BTC" ? "BTC 本位 (BTC)" :
          cur === "ETH" ? "ETH 本位 (ETH)" : "美元 ($)";
        md.appendMarkdown(`| **${label}** | ${tSign}${s}${tFmt}${suf} | ${fSign}${s}${fFmt}${suf} | ${s}${mFmt}${suf} | ${s}${cFmt}${suf} |\n`);
      }
      md.appendMarkdown(`\n`);
    }

    // 统一折算总账（跨币种合并为基准货币）
    if (this.portfolioSummary && this.portfolioSummary.total.count > 0) {
      const sum = this.portfolioSummary;
      const s = sum.base === "CNY" ? "¥" : "$";
      const baseLabel = sum.base === "CNY" ? "人民币 (¥)" : "美元 ($)";
      const tSign = roundedSign(sum.total.todayProfit);
      const fSign = roundedSign(sum.total.totalProfit);
      const totalRate = deriveTotalProfitRate(sum.total);
      const rSign = roundedSign(totalRate);
      md.appendMarkdown(`**🌐 统一折算总账（基准 ${baseLabel}）**\n\n`);
      md.appendMarkdown(`| 总市值 | 今日盈亏 | 累计浮盈 |\n| :--- | :--- | :--- |\n`);
      md.appendMarkdown(`| ${s}${formatPortfolioAmount(sum.total.marketVal)} | ${tSign}${s}${formatPortfolioAmount(sum.total.todayProfit)} | ${fSign}${s}${formatPortfolioAmount(sum.total.totalProfit)} (${rSign}${Math.abs(totalRate).toFixed(2)}%) |\n\n`);
      md.appendMarkdown(`> 汇率：${formatFxSourceNote(sum.fx)}（${formatFxDetailNote(sum.fx)}）。\n\n`);
      md.appendMarkdown(`> 口径说明：上方总账为**全量持仓**（忽略板块状态栏开关与休市折叠），下方对账看板与明细仅含**当前参与状态栏轮播**的标的，两项标的数量可能不一致。\n\n`);
    }

    md.appendMarkdown(`---\n**持仓明细（状态栏轮播口径 · 共 ${this.holdings.length} 只标的，当前轮播: ${this.holdingIndex === 0 ? "总览" : `${this.holdingIndex}/${this.holdings.length}`}）**：\n\n`);
    for (let i = 0; i < this.holdings.length; i++) {
      const h = this.holdings[i]!;
      const s = currencyPrefix(h.currency);
      const suf = currencySuffix(h.currency);
      const profit = (h.price - h.cost) * h.shares;
      const pSign = roundedSign(profit);
      const pFmt = formatPortfolioAmount(profit);
      const rateText = this.formatHoldingRate(h.cost, h.price, h.shares);
      const currentIndicator = this.holdingIndex === i + 1 ? " 👈" : "";
      md.appendMarkdown(`- **${escapeMarkdownInline(h.name)}** (${toMarkdownCodeSpan(h.symbol)}): 成本 ${s}${toDisplayPrice(h.cost)}${suf} ｜ 现价 ${s}${toDisplayPrice(h.price)}${suf} ｜ 浮盈: **${pSign}${s}${pFmt}${suf} (${rateText})**${currentIndicator}\n`);
    }

    md.appendMarkdown(`\n_点击查看持仓总资产总账 (Alt+P) · 轮播间隔 ${this.holdingInterval}s_`);
    return md;
  }

  /**
   * 单标的持仓累计收益率文案：cost=0（零成本赠股，isValidHoldingQuote 允许）时收益率未定义，
   * 返回 "—" 而非 `±Infinity%`；计算公式复用 deriveTotalProfitRate 唯一出口（P2-2）。
   */
  private formatHoldingRate(cost: number, price: number, shares: number): string {
    const costVal = cost * shares;
    if (!(costVal > 0)) {
      return "—";
    }
    const rate = deriveTotalProfitRate({
      marketVal: price * shares,
      costVal,
      todayProfit: 0,
      totalProfit: (price - cost) * shares,
    });
    return `${roundedSign(rate)}${Math.abs(rate).toFixed(2)}%`;
  }

  private applyHoldingColor(isProfit: boolean, isZero: boolean): void {
    if (isZero || this.colorNeutral) {
      this.holdingBarItem.backgroundColor = undefined;
      this.holdingBarItem.color = undefined;
      return;
    }
    const isRedUp = this.colorScheme === "redUpGreenDown";
    const isRed = isRedUp ? isProfit : !isProfit;
    if (isRed) {
      this.holdingBarItem.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.errorBackground"
      );
    } else {
      this.holdingBarItem.backgroundColor = undefined;
    }
    this.holdingBarItem.color = undefined;
  }

  // ── 释放 ────────────────────────────────────────────────────────

  dispose(): void {
    this.stopCarousel();
    this.stopHoldingCarousel();
    closePortfolioHud();
    MarketPanoramaWebviewPanel.closeIfVisible();
    this.cancelFlashAlert();
    this.barItem.dispose();
    this.holdingBarItem.dispose();
  }
}