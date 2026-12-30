// src/scheduler.ts
import * as vscode from "vscode";
import { MarketManager } from "./services/marketManager.ts";
import { WatchlistProvider, GroupItem } from "./ui/watchlistProvider.ts";
import type { WatchlistTreeElement } from "./ui/watchlistProvider.ts";
import { StatusBar } from "./ui/statusBar.ts";
import type { MarketLensConfig, MarketItem, WatchlistConfig, AssetType, MarketSection, Market24hSection, MarketClosingSection, SectionToggleOptions } from "./types/index.ts";
import { GLOBAL_STATE_QUOTE_CACHE_KEY, MARKET_SECTIONS, MARKET_CLOSING_SECTIONS, MARKET_24H_SECTIONS, isMarket24hSection } from "./types/index.ts";
import { isFundGroupName, resolveGroupSection, resolveItemSection } from "./utils/sectionResolve.ts";
import { extractTargetsFromWatchlist } from "./utils/targetExtract.ts";
import { extractStatusBarQuotes } from "./utils/statusBarQuotes.ts";
import { pruneQuoteCache } from "./utils/quoteCache.ts";
import { extractHoldingQuotes } from "./utils/holdingQuotes.ts";
import { normalizeSymbolKey } from "./utils/symbolIdentity.ts";
import { logger, describeForLog } from "./utils/logger.ts";
import { isAShareMarketOpen, isHKMarketOpen, isUSMarketOpen, evaluateAdaptiveThrottle, shouldSkipMarketPolling, isHolidayCalendarReliable } from "./utils/marketHours.ts";
import { getWatchlistContentFingerprint, readConfig } from "./utils/config.ts";


import { computePortfolioSummary, setLiveFxRates, type PortfolioSummary, type LiveFxRates } from "./utils/portfolio.ts";
import { refreshPortfolioHudIfVisible } from "./ui/portfolioHud.ts";
import { AlertManager } from "./services/alertManager.ts";
import { isDisplayMasked } from "./utils/maskState.ts";
import { stripProxyCredentials } from "./utils/proxyUrl.ts";
import { checkAndTriggerIpoReminder } from "./services/ipoService.ts";

/**
 * 休市板块的开市判定出口：穷尽性由 `Record<MarketClosingSection, …>` 保证，
 * 新增休市板块必须显式给出开市判定，漏写即 typecheck 红。
 */
const CLOSING_SECTION_OPEN_CHECKERS: Record<MarketClosingSection, () => boolean> = {
  fund: isAShareMarketOpen,
  aShare: isAShareMarketOpen,
  hkStock: isHKMarketOpen,
  usStock: isUSMarketOpen,
};

/** 由 `MARKET_SECTIONS` 派生的板块开关选项：新增板块自动覆盖，无需逐板块手写。 */
function buildSectionToggles(config: MarketLensConfig): SectionToggleOptions {
  const toggles: SectionToggleOptions = {};
  for (const section of MARKET_SECTIONS) {
    toggles[section] = config[section];
  }
  return toggles;
}

export interface SchedulerContext {
  marketManager: MarketManager;
  treeProvider: WatchlistProvider;
  statusBar: StatusBar;
  treeView: vscode.TreeView<WatchlistTreeElement>;
  globalState?: vscode.Memento | undefined;
  /**
   * 在线实时汇率拉取出口（可选注入；测试环境不注入即保持封闭）。
   * 由 fxRateService 提供；未注入或拉取失败时，总账自动沿用 portfolio.ts 静态参考值。
   */
  fxRateFetcher?: (() => Promise<LiveFxRates | undefined>) | undefined;
}

export class RefreshScheduler implements vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryIsForce = false;
  private retryCount = 0;
  private readonly MAX_RETRY_COUNT = 2;
  private readonly RETRY_DELAY_MS = 300;
  // 强制刷新意图的持久载体：在飞轮询期间收到强刷请求时置位，当前轮结束后由 finally 补跑。
  // 与「仅 300ms×2 的 retryTimer 窗口」不同，它不会因窗口耗尽而静默丢弃用户意图（P2-3）。
  private pendingForceRefresh = false;
  private pendingForceCustomWatchlist: WatchlistConfig | undefined;
  private readonly pendingGroupRefreshes = new Map<string, GroupItem>();
  private hasLoadedInitialQuotes = false;
  private readonly loadedClosingSections = new Set<MarketClosingSection>();
  private isRefreshing = false;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * 行情快照「最晚必须落盘」的截止时刻。`schedulePersistQuoteCache` 采用 3s 去抖，
   * 但 7×24 加密标的持续变动会反复重置 timer、使 3s 永远不触发，快照只在 dispose 兜底落盘，
   * 进程崩溃即丢失整段会话快照。这里锁定一个首次进入防抖窗口时的截止时刻，
   * 到点后即使仍在高频刷新也强制落盘一次，把「崩溃损失」钳制在一个有界窗口内（P3-1）。
   */
  private persistDeadline = 0;
  private static readonly MAX_PERSIST_DELAY_MS = 15000;
  /**
   * 终止标志：dispose() 之后永久为 true。
   *
   * 与 stop() 的区别：stop() 是「暂停」（扩展仍在使用中，仅清理当前定时器），
   * dispose() 是「终点」——此后不得再有任何新定时器被挂出。
   */
  private disposed = false;
  /**
   * 暂停标志：stop() 之后为 true，start() 之后复位。
   *
   * stop() 只清定时器、不置 disposed，因此一次在飞的 refresh 会在 stop() 之后进入 finally，
   * 把刚被清掉的 timer 重新挂回来（轮询复活）。dispose() 因先置 disposed 而免疫，
   * 纯 stop 路径（关闭自动刷新）则需要本标志兜底。
   */
  private paused = false;

  // 休市与无行情变动自适应降频
  private consecutiveUnchangedCount = 0;
  private isThrottled = false;
  public readonly THROTTLED_INTERVAL_MS = 60000;
  public readonly UNCHANGED_THRESHOLD = 3;

  // 网络持续故障自适应退避计数
  private consecutiveNetworkFailures = 0;
  public readonly MAX_BACKOFF_INTERVAL_MS = 60000;

  // 代理不可达板块挂起管理
  private readonly proxySuspendedSections = new Set<Market24hSection>();
  private readonly consecutiveProxyFailures: Record<Market24hSection, number> = { binance: 0, alpha: 0 };
  // 挂起必须带 TTL（§5.5 禁止永久黑名单）：代理故障通常是临时的，无限期挂起会让板块在
  // 用户修好代理后仍被永久跳过，除非手动强制刷新。TTL 到期后下一轮自动重新探活。
  private readonly proxySuspendedAt = new Map<Market24hSection, number>();
  public readonly PROXY_SUSPENSION_TTL_MS = 10 * 60 * 1000;

  // 在线实时汇率低频后台刷新（TTL 内只拉一次；失败也计入 TTL，避免离线时每次刷新都打网）
  private readonly fxRateFetcher?: (() => Promise<LiveFxRates | undefined>) | undefined;
  private lastFxFetchAt = 0;
  public readonly FX_REFRESH_TTL_MS = 30 * 60 * 1000;

  public readonly quoteCache = new Map<string, MarketItem>();
  public readonly alertManager: AlertManager;
  private consecutiveTencentFailures = 0;
  private tencentFailedSections: string[] = [];
  private consecutiveCryptoFailures = 0;
  private cryptoFailedSections: string[] = [];

  private readonly marketManager: MarketManager;
  private readonly treeProvider: WatchlistProvider;
  private readonly statusBar: StatusBar;
  private readonly treeView: vscode.TreeView<WatchlistTreeElement>;
  private readonly globalState?: vscode.Memento | undefined;

  constructor(context: SchedulerContext) {
    this.marketManager = context.marketManager;
    this.treeProvider = context.treeProvider;
    this.statusBar = context.statusBar;
    this.treeView = context.treeView;
    this.globalState = context.globalState;
    this.fxRateFetcher = context.fxRateFetcher;
    this.alertManager = new AlertManager(this.statusBar, this.globalState);
  }

  /**
   * 低频后台刷新在线实时汇率（fire-and-forget，绝不阻塞行情刷新主链路）。
   *
   * - 未注入 fetcher（测试环境）时直接返回，保持测试封闭；
   * - TTL 内只拉一次，失败也计入 TTL，避免离线时随刷新周期高频打网；
   * - 成功后注入 setLiveFxRates，并立即用新汇率重算总账展示；
   * - 任何失败静默回退静态参考值，不弹窗打断用户。
   *
   * 由三处触发（TTL 统一节流，多入口不会放大请求量）：
   * ① refresh() 开头（早于资源节流早退，保证后台周期刷新）；
   * ② getPortfolioSnapshot()（Alt+P / autoRefresh=false 时仍能刷新）；
   * ③ 汇率成功后 updateStatusBar 只重算展示，不递归触发拉取。
   */
  private maybeRefreshFxRates(): void {
    if (!this.fxRateFetcher || this.disposed) return;
    const now = Date.now();
    const elapsed = now - this.lastFxFetchAt;
    // 时钟回拨（elapsed < 0）时不节流：否则汇率停摆直到时钟追回回拨量
    if (elapsed >= 0 && elapsed < this.FX_REFRESH_TTL_MS) return;
    this.lastFxFetchAt = now;

    void this.fxRateFetcher()
      .then((rates) => {
        if (!rates || this.disposed) return;
        setLiveFxRates(rates);
        // 新汇率生效后立即重算总账，不等下一个刷新周期
        try {
          this.updateStatusBar(readConfig());
          // Alt+P 浮窗可能已在静态兜底牌价下打开；原地刷新其 items，避免用户看到过期汇率。
          // 未打开 / 未注册重建器时为空操作，HUD 未打开不会反向触发任何取数。
          refreshPortfolioHudIfVisible();
        } catch (err) {
          logger.warn("[RefreshScheduler] 汇率刷新后重算总账失败", err);
        }
      })
      .catch((err) => {
        logger.warn("[RefreshScheduler] 在线汇率后台刷新失败，沿用既有汇率回退", err);
      });
  }

  public isProxySuspended(section: Market24hSection): boolean {
    if (!this.proxySuspendedSections.has(section)) {
      return false;
    }
    if (this.hasProxySuspensionExpired(section)) {
      // TTL 到期惰性清理：清掉 set 与时间戳，下一轮探活恢复自动轮询。
      this.proxySuspendedSections.delete(section);
      this.proxySuspendedAt.delete(section);
      return false;
    }
    return true;
  }

  /** 挂起是否已过 TTL：过期的挂起在下一次 isProxySuspended 探测时被惰性清除 */
  private hasProxySuspensionExpired(section: Market24hSection): boolean {
    const suspendedAt = this.proxySuspendedAt.get(section);
    if (suspendedAt === undefined) return true;
    return Date.now() - suspendedAt >= this.PROXY_SUSPENSION_TTL_MS;
  }

  public setProxySuspended(section: Market24hSection, suspended: boolean): void {
    if (suspended) {
      this.proxySuspendedSections.add(section);
      this.proxySuspendedAt.set(section, Date.now());
    } else {
      this.proxySuspendedSections.delete(section);
      this.proxySuspendedAt.delete(section);
      this.consecutiveProxyFailures[section] = 0;
    }
  }

  public clearProxySuspensions(): void {
    this.proxySuspendedSections.clear();
    this.proxySuspendedAt.clear();
    this.consecutiveProxyFailures.binance = 0;
    this.consecutiveProxyFailures.alpha = 0;
  }

  /**
   * 将 watchlist 配置分类为五种抓取目标（受板块启用状态控制）
   */
  public extractTargets(
    config: MarketLensConfig,
    specificGroupName?: string,
    forceAll: boolean = false
  ) {
    // 每轮只算一次日历可靠性并显式透传：shouldSkipMarketPolling 的默认值虽能自算，
    // 但四个板块各算一遍会重复走时区格式化；更重要的是让「日历越界时一律不跳过」
    // 成为调度层的显式决策，可被契约测试直接验证。
    const holidayCalendarReliable = isHolidayCalendarReliable();

    // 板块开关与跳过判定按 MARKET_SECTIONS 派生：新增板块自动纳入，无需逐板块手写
    const enabled: Partial<Record<MarketSection, boolean>> = {};
    const skip: Partial<Record<MarketSection, boolean>> = {};
    for (const section of MARKET_SECTIONS) {
      enabled[section] = config[section]?.enabled ?? true;
      skip[section] = isMarket24hSection(section)
        ? !forceAll && !specificGroupName && this.isProxySuspended(section)
        : shouldSkipMarketPolling({
            stopOnMarketClosed: config[section]?.stopOnMarketClosed ?? true,
            isMarketOpen: CLOSING_SECTION_OPEN_CHECKERS[section](),
            hasLoadedInitialQuotes: this.loadedClosingSections.has(section as MarketClosingSection),
            forceAll,
            specificGroupName,
            holidayCalendarReliable,
          });
    }

    return extractTargetsFromWatchlist(config.watchlist, { enabled, skip, specificGroupName });
  }

  private async pollTargets(config: MarketLensConfig, targets: ReturnType<typeof extractTargetsFromWatchlist>) {
    const net = (section: MarketSection) => ({ mode: config[section].networkMode, proxyUrl: config[section].proxyUrl });
    return this.marketManager.pollAll(targets, net("aShare"), net("hkStock"), net("usStock"), net("binance"), net("alpha"),
      { mode: config.fund?.networkMode ?? "direct", proxyUrl: config.fund?.proxyUrl });
  }

  public saveToQuoteCache(q: MarketItem, updateTimestamp: boolean = true): void {
    if (!q || typeof q.symbol !== "string") return;
    const incoming = typeof q.updateTime === "number" && Number.isFinite(q.updateTime) && q.updateTime > 0 ? q.updateTime : undefined;
    const existing = this.quoteCache.get(normalizeSymbolKey(q.symbol)) || this.quoteCache.get(q.symbol);
    if (existing && typeof existing.updateTime === "number" && incoming !== undefined && existing.updateTime > incoming) return;
    if (updateTimestamp && incoming === undefined) q.updateTime = Date.now();
    const normSym = normalizeSymbolKey(q.symbol);
    const normId = normalizeSymbolKey(q.id);
    if (normSym) this.quoteCache.set(normSym, q);
    if (normId && normId !== normSym) this.quoteCache.set(normId, q);
    if (q.symbol) this.quoteCache.set(q.symbol, q);
    if (q.id && q.id !== q.symbol) this.quoteCache.set(q.id, q);
  }

  /**
   * 从 context.globalState 中恢复持久化的离线行情快照，实现冷启动 0 毫秒展示
   */
  public restoreQuoteCache(): void {
    if (!this.globalState) return;
    try {
      const cached = this.globalState.get<Record<string, MarketItem>>(GLOBAL_STATE_QUOTE_CACHE_KEY);
      if (!cached || typeof cached !== "object") return;

      let count = 0;
      const now = Date.now();
      for (const item of Object.values(cached)) {
        if (item && typeof item === "object" && typeof item.symbol === "string" && item.symbol.length <= 128 &&
          typeof item.price === "number" && Number.isFinite(item.price) && item.price > 0 &&
          typeof item.updateTime === "number" && Number.isFinite(item.updateTime) &&
          item.updateTime <= now + 5 * 60 * 1000 && now - item.updateTime <= 30 * 24 * 60 * 60 * 1000) {
          // 恢复历史行情，保留其原始 updateTime（不虚伪刷新为当前时间）
          this.saveToQuoteCache(item, false);
          count++;
        }
      }
      if (count > 0) {
        logger.info(`[RefreshScheduler] 已从本地离线缓存恢复 ${count} 条历史行情记录`);
      }
    } catch (err) {
      logger.error("[RefreshScheduler] 恢复本地离线行情缓存失败", err);
    }
  }

  /**
   * 去抖动（3秒）调度将当前内存中的 quoteCache 持久化到 globalState，合并高频刷新以减少频繁磁盘 I/O
   */
  public schedulePersistQuoteCache(): void {
    if (!this.globalState || this.disposed) return;
    const now = Date.now();
    if (this.persistTimer) {
      // 持续报价反复重置去抖、已逼近「最晚落盘」截止 → 立即落盘并复位窗口，
      // 避免 7×24 加密标的让 3s timer 永不触发、快照只靠 dispose 兜底（P3-1）。
      if (this.persistDeadline > 0 && now >= this.persistDeadline) {
        clearTimeout(this.persistTimer);
        this.persistTimer = undefined;
        this.persistDeadline = 0;
        void this.flushPersistQuoteCache();
        return;
      }
      clearTimeout(this.persistTimer);
    } else {
      // 首次进入防抖窗口：锁定截止时刻
      this.persistDeadline = now + RefreshScheduler.MAX_PERSIST_DELAY_MS;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistDeadline = 0;
      void this.flushPersistQuoteCache();
    }, 3000);
  }

  /**
   * 立即将内存中的 quoteCache 序列化并安全落盘至 globalState
   */
  public async flushPersistQuoteCache(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.persistDeadline = 0;
    if (!this.globalState) return;
    try {
      const serialized: Record<string, MarketItem> = {};
      for (const quote of this.quoteCache.values()) {
        if (quote && typeof quote.symbol === "string" && typeof quote.price === "number" && Number.isFinite(quote.price) && quote.price > 0) {
          const key = normalizeSymbolKey(quote.symbol) || quote.symbol;
          if (!serialized[key]) {
            serialized[key] = quote;
          }
        }
      }
      await this.globalState.update(GLOBAL_STATE_QUOTE_CACHE_KEY, serialized);
    } catch (err) {
      logger.error("[RefreshScheduler] 持久化离线行情缓存失败", err);
    }
  }

  /**
   * 即时拉取并缓存指定标的行情（用于新增标的场景，绕过全量轮询并发锁与磁盘落盘时延）
   */
  public async fetchAndCacheSymbols(
    items: { symbol: string; type: AssetType; groupName: string }[]
  ): Promise<MarketItem[]> {
    if (!items || items.length === 0 || this.disposed) return [];
    const deadline = Date.now() + 15000;
    while (this.isRefreshing && !this.disposed) {
      if (Date.now() > deadline) { this.pendingForceRefresh = true; return []; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.disposed) return [];
    this.isRefreshing = true;
    try {
      return await this.fetchAndCacheSymbolsLocked(items);
    } finally {
      this.finishRefreshCycle(true);
    }
  }

  private async fetchAndCacheSymbolsLocked(
    items: { symbol: string; type: AssetType; groupName: string }[]
  ): Promise<MarketItem[]> {
    const config = readConfig();
    const targets = {
      funds: [] as string[],
      aShares: [] as string[],
      hkStocks: [] as string[],
      usStocks: [] as string[],
      cryptos: [] as string[],
      bscTokens: [] as string[],
    };

    for (const item of items) {
      const section = resolveItemSection(item, item.groupName);
      if (section && config[section]?.enabled === false) continue;
      if (section && isMarket24hSection(section) && this.isProxySuspended(section)) continue;
      if (item.type === "A_SHARE") {
        if (isFundGroupName(item.groupName)) {
          targets.funds.push(item.symbol);
        } else {
          targets.aShares.push(item.symbol);
        }
      } else if (item.type === "HK_STOCK") {
        targets.hkStocks.push(item.symbol);
      } else if (item.type === "US_STOCK") {
        targets.usStocks.push(item.symbol);
      } else if (item.type === "CRYPTO") {
        targets.cryptos.push(item.symbol);
      } else if (item.type === "ALPHA_TOKEN" || item.type === "BSC_TOKEN") {
        targets.bscTokens.push(item.symbol);
      }
    }

    try {
      // 失效抑制 TTL 内重新添加的标的立即重试：清除这些标的的临时抑制与失败计数，
      // 避免「删标的后 10 分钟内重新添加 → 最长 10 分钟无行情、只能手动强刷」的静默卡死（P2-4）。
      this.marketManager.clearInvalidForSymbols(targets.cryptos, targets.bscTokens);

      const { quotes } = await this.pollTargets(config, targets);

      if (this.disposed) return [];
      for (const q of quotes) this.saveToQuoteCache(q);
      if (quotes.length > 0) this.schedulePersistQuoteCache();
      return quotes;
    } catch (err) {
      logger.error("[scheduler] fetchAndCacheSymbols 异常", err);
      return [];
    }
  }

  /**
   * 统一收口树视图构建，避免多处重复传递相同的 enabledSections 参数
   *
   * @param customWatchlist 可选：直接使用调用方已计算好的自选列表，跳过磁盘读取
   * @param configOverride  可选：内存中已即时更新的配置。Webview 面板的 updateSetting 是
   *                        「先同步更新内存、后异步落盘」，此时若仍从磁盘 readConfig() 会读回旧值，
   *                        导致预警 🔔 图标与板块开关出现「对 → 错 → 对」的瞬时回退。
   *                        由调用方透传内存配置即可彻底消除该时序抖动。
   */
  public rebuildTree(
    customWatchlist?: WatchlistConfig,
    configOverride?: MarketLensConfig
  ): void {
    const currentCfg = configOverride || readConfig();
    const activeWatchlist = customWatchlist || currentCfg.watchlist;
    this.treeProvider.setAlerts(currentCfg.alerts || {});
    pruneQuoteCache(activeWatchlist, this.quoteCache);
    const enabledSections: Partial<Record<MarketSection, boolean>> = {};
    for (const section of MARKET_SECTIONS) {
      enabledSections[section] = currentCfg[section]?.enabled ?? true;
    }
    const proxyUrlHints: Partial<Record<string, string>> = {};
    for (const section of MARKET_24H_SECTIONS) {
      proxyUrlHints[section] = currentCfg[section].proxyUrl || undefined;
    }

    this.treeProvider.buildTree(
      activeWatchlist,
      this.quoteCache,
      enabledSections,
      currentCfg.autoCollapseClosedGroups ?? true,
      this.proxySuspendedSections,
      proxyUrlHints
    );
  }

  /**
   * 统一更新底部状态栏行情与轮播展示
   * 聚合所有启用且开启轮播的板块标的，优先使用内存中的最新报价（含已闭市标的的收盘报价），
   * 确保闭市时状态栏不会丢失已缓存的收盘行情，并在配置开关变动时立即生效。
   */
  public updateStatusBar(currentConfig?: MarketLensConfig, forceRender: boolean = false): void {
    const config = currentConfig || readConfig();
    const isStatusBarActive = config.statusBar?.enabled !== false;
    const filterOptions = {
      statusBarEnabled: isStatusBarActive,
      autoCollapseClosedGroups: config.autoCollapseClosedGroups ?? true,
      ...buildSectionToggles(config),
    };

    const statusBarQuotes = extractStatusBarQuotes(config.watchlist, this.quoteCache, filterOptions);

    this.statusBar.setCarouselConfig?.(
      config.statusBar?.carouselInterval ?? 3,
      config.statusBar?.inlineMax ?? 3
    );
    this.statusBar.setQuotes(statusBarQuotes, forceRender);
    if (statusBarQuotes.length > 0) {
      this.statusBar.show();
    } else {
      this.statusBar.hide();
    }

    const holdingQuotes = extractHoldingQuotes(config.watchlist, this.quoteCache, filterOptions);
    this.statusBar.setHoldings?.(
      holdingQuotes,
      isStatusBarActive && (config.statusBar?.holdingEnabled ?? true),
      config.statusBar?.holdingInterval ?? 3
    );

    // ── 持仓总账：跨币种统一折算，独立于状态栏总控（侧边栏总览组不随状态栏关闭消失） ──
    const portfolioQuotes = extractHoldingQuotes(config.watchlist, this.quoteCache, {
      autoCollapseClosedGroups: config.autoCollapseClosedGroups ?? true,
      now: new Date(),
      ...buildSectionToggles(config),
      forPortfolio: true,
    });
    const summary = portfolioQuotes.length > 0
      ? computePortfolioSummary(portfolioQuotes, config.portfolio?.baseCurrency ?? "CNY")
      : undefined;
    this.statusBar.setPortfolioSummary?.(summary);
    this.treeProvider.setPortfolioSummary?.(summary, config.portfolio?.sidebarSummaryEnabled ?? true);
  }

  /**
   * 即时计算当前持仓总账快照（QuickPick 总账浮窗取数出口）。
   * 与周期推送同源：extractHoldingQuotes + computePortfolioSummary 单一计算链。
   */
  public getPortfolioSnapshot(): PortfolioSummary {
    // Alt+P 是「主动查看总账」的显式信号：即便 autoRefresh=false、状态栏关闭或侧边栏不可见，
    // 也要趁这个入口触发一次在线汇率刷新（TTL 节流、fire-and-forget，不阻塞 HUD 打开）。
    this.maybeRefreshFxRates();
    const config = readConfig();
    const holdings = extractHoldingQuotes(config.watchlist, this.quoteCache, {
      ...buildSectionToggles(config),
      forPortfolio: true,
    });
    return computePortfolioSummary(holdings, config.portfolio?.baseCurrency ?? "CNY");
  }

  public isAdaptiveThrottled(): boolean {
    return this.isThrottled;
  }

  public getConsecutiveUnchangedCount(): number {
    return this.consecutiveUnchangedCount;
  }

  // ── 全量刷新 ────────────────────────────────────────────────────

  public async refresh(forceRefreshAll: boolean = false, customWatchlist?: WatchlistConfig): Promise<void> {
    if (this.disposed) {
      return;
    }
    // 汇率刷新必须早于下方的「资源节流早退」：状态栏关闭 + 侧边栏不可见时 refresh 仍会被
    // 调度执行，若把触发点放在早退之后，在线汇率将永不更新，总账会静默停在静态兜底。
    this.maybeRefreshFxRates();
    let config = readConfig();
    const diskFingerprintAtStart = getWatchlistContentFingerprint(config.watchlist);
    if (customWatchlist) config.watchlist = customWatchlist;
    // 资源节流控制：若状态栏未开启且侧边栏视图不可见，且非显式强制唤醒刷新，暂停后台打网
    const isStatusBarActive = config.statusBar?.enabled !== false;
    const isTreeViewActive = this.treeView.visible;
    if (!isStatusBarActive && !isTreeViewActive && !forceRefreshAll) {
      this.scheduleNextTick();
      return;
    }

    if (this.isRefreshing) {
      // 强制刷新意图绝不静默丢弃：即便重试窗口（retryCount × RETRY_DELAY_MS ≈ 600ms）在长在飞
      // 轮询（弱网下 pollAll 可持续 10s+）中被耗尽，也先持久记为「待执行」，当前轮结束后由
      // finally 补跑（P2-3）。retryTimer 仅作「尽早接管」的尽力而为，不再是意图的唯一载体。
      if (forceRefreshAll) {
        this.pendingForceRefresh = true;
        if (customWatchlist) this.pendingForceCustomWatchlist = customWatchlist;
        if (this.retryCount < this.MAX_RETRY_COUNT && (!this.retryTimer || !this.retryIsForce)) {
          if (this.retryTimer) {
            clearTimeout(this.retryTimer);
          }
          this.retryCount++;
          this.retryIsForce = true;
          // 若当前已有刷新在执行，延迟 300ms 再次触发一次强制刷新
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.retryIsForce = false;
            this.runRefresh(true, customWatchlist);
          }, this.RETRY_DELAY_MS);
        }
      }
      return;
    }

    // 成功进入执行，重置重试计数
    this.retryCount = 0;
    this.isRefreshing = true;
    try {
      // 首次加载或明确要求强制刷新时，确保必定拉取并复位失效抑制黑名单
      // 当网络连续全失败 >= 3 次时，非显式强制刷新下不再强制 forceAll，允许休市市场跳过
      const forceAll = forceRefreshAll;
      if (forceRefreshAll) {
        this.clearProxySuspensions();
        this.marketManager.clearInvalidCache();
      }
      const targets = this.extractTargets(config, undefined, forceAll);
      const { quotes, failedTencentSections, failedCryptoSections } = await this.pollTargets(config, targets);

      if (this.disposed) {
        return;
      }

      // await 期间落盘的热更新（板块开关/预警删改）立即生效，避免旧快照把 UI 闪回
      config = readConfig();
      if (customWatchlist && getWatchlistContentFingerprint(config.watchlist) === diskFingerprintAtStart) {
        config.watchlist = customWatchlist;
      }

      // 修剪已从自选移除的加密/链上标的的失效抑制与失败计数，防止 Map 随历史标的无界增长。
      // 用全量 watchlist 派生（不受板块开关/休市跳过影响），板块临时停用不清空抑制状态；
      // 仅在全量刷新路径执行——分组定向刷新的目标集不完整，会误剪其他分组的标的。
      const fullTargets = extractTargetsFromWatchlist(config.watchlist);
      this.marketManager.pruneInvalidCaches(fullTargets.cryptos, fullTargets.bscTokens);

      // 评估 Binance 与 Alpha 代理健康与挂起状态
      let proxySuspensionChanged = false;
      // 只有真正请求了 Binance 币对时才评估其健康度：cryptos 里可能全是 safetrade: 标的，
      // 此时 Binance 根本没发出请求，把它算成「连续失败」会误判代理故障并挂起板块。
      const binanceTargets = targets.cryptos.filter((s) => !/^safetrade:/i.test(s));
      if (binanceTargets.length > 0) {
        // 必须按数据源判定，不能只看 type==="CRYPTO"：SafeTrade 也产出 type "CRYPTO"，
        // 当 Binance 挂掉而 SafeTrade 正常时，只看 type 会把 Binance 的失败计数清零，
        // 导致代理故障永远不会被识别为挂起（两个板块共用同一代理，却各自判定健康度）。
        //
        // 失败信号必须取 pollAll 返回的通道级失败（failedCryptoSections），不能只看「有没有 Binance 报价」：
        // 自选全部是下架/失效被临时抑制的标的时，服务返回空行情但 hadNetworkError=false，
        // 旧逻辑会连续两轮把「无有效标的」误判为代理不可达并挂起板块。
        const hasCrypto = quotes.some((q) => q.dataSource === "Binance");
        const binanceNetworkFailed = !hasCrypto && failedCryptoSections.includes("Binance");
        if (!binanceNetworkFailed) {
          this.consecutiveProxyFailures.binance = 0;
          if (this.proxySuspendedSections.delete("binance")) {
            this.proxySuspendedAt.delete("binance");
            proxySuspensionChanged = true;
          }
        } else if (config.binance.networkMode !== "direct") {
          this.consecutiveProxyFailures.binance++;
          if (this.consecutiveProxyFailures.binance >= 2 && !this.proxySuspendedSections.has("binance")) {
            this.proxySuspendedSections.add("binance");
            this.proxySuspendedAt.set("binance", Date.now());
            proxySuspensionChanged = true;
            logger.warn("[RefreshScheduler] Binance 代理连续 2 次连接不可达，已进入挂起暂停状态");
          }
        }
      }

      if (targets.bscTokens.length > 0) {
        const hasAlpha = quotes.some((q) => q.type === "ALPHA_TOKEN" || q.type === "BSC_TOKEN");
        const alphaNetworkFailed = !hasAlpha && failedCryptoSections.includes("Alpha");
        if (!alphaNetworkFailed) {
          this.consecutiveProxyFailures.alpha = 0;
          if (this.proxySuspendedSections.delete("alpha")) {
            this.proxySuspendedAt.delete("alpha");
            proxySuspensionChanged = true;
          }
        } else if (config.alpha.networkMode !== "direct") {
          this.consecutiveProxyFailures.alpha++;
          if (this.consecutiveProxyFailures.alpha >= 2 && !this.proxySuspendedSections.has("alpha")) {
            this.proxySuspendedSections.add("alpha");
            this.proxySuspendedAt.set("alpha", Date.now());
            proxySuspensionChanged = true;
            logger.warn("[RefreshScheduler] Alpha 代理连续 2 次连接不可达，已进入挂起暂停状态");
          }
        }
      }

      const hasAnyTargets =
        targets.funds.length > 0 ||
        targets.aShares.length > 0 ||
        targets.hkStocks.length > 0 ||
        targets.usStocks.length > 0 ||
        targets.cryptos.length > 0 ||
        targets.bscTokens.length > 0;

      const polledTencent =
        targets.funds.length + targets.aShares.length + targets.hkStocks.length + targets.usStocks.length > 0;
      if (failedTencentSections.length > 0) {
        this.consecutiveTencentFailures++;
        this.tencentFailedSections = failedTencentSections;
      } else if (polledTencent) {
        this.consecutiveTencentFailures = 0;
        this.tencentFailedSections = [];
      }

      // 加密/链上通道（走代理）与腾讯通道（直连）故障域不同，必须分开计数与展示：
      // 合在一起会把「代理挂了」误报成「腾讯行情通道异常」，且只挂一边时两个计数会互相清零，
      // 导致故障永远达不到告警阈值。直连模式下 Binance/Alpha 整体不可用原本完全无感知。
      const polledCrypto = targets.cryptos.length + targets.bscTokens.length > 0;
      if (failedCryptoSections.length > 0) {
        this.consecutiveCryptoFailures++;
        this.cryptoFailedSections = failedCryptoSections;
      } else if (polledCrypto) {
        this.consecutiveCryptoFailures = 0;
        this.cryptoFailedSections = [];
      }

      if (failedTencentSections.length > 0 || failedCryptoSections.length > 0) {
        this.consecutiveNetworkFailures = Math.max(
          this.consecutiveNetworkFailures + 1,
          this.consecutiveTencentFailures, this.consecutiveCryptoFailures);
      } else if (hasAnyTargets) {
        this.consecutiveNetworkFailures = 0;
      }

      const isWatchlistCompletelyEmpty =
        !config.watchlist ||
        Object.values(config.watchlist).every((list) => !Array.isArray(list) || list.length === 0);

      if (isWatchlistCompletelyEmpty) {
        this.quoteCache.clear();
        void this.flushPersistQuoteCache();
      }

      // 行情变动与休市降频评估
      let hasPriceChanged = false;
      if (forceRefreshAll || !this.hasLoadedInitialQuotes) {
        hasPriceChanged = true;
      } else if (quotes.length > 0) {
        for (const q of quotes) {
          const cached = this.quoteCache.get(normalizeSymbolKey(q.symbol)) || this.quoteCache.get(q.symbol);
          if (!cached || cached.price !== q.price || cached.changePercent !== q.changePercent ||
              cached.change !== q.change || cached.open !== q.open || cached.high !== q.high ||
              cached.low !== q.low || cached.volume !== q.volume || cached.turnover !== q.turnover) {
            hasPriceChanged = true;
            break;
          }
        }
      }
      for (const q of quotes) {
        this.saveToQuoteCache(q);
      }
      pruneQuoteCache(config.watchlist, this.quoteCache);
      if (quotes.length > 0) {
        this.schedulePersistQuoteCache();
      }

      // 评估休市与自适应降频状态
      const has24HourCrypto =
        (config.binance.enabled && targets.cryptos.length > 0) ||
        (config.alpha.enabled && targets.bscTokens.length > 0);

      const throttleResult = evaluateAdaptiveThrottle({
        fundEnabled: config.fund?.enabled ?? true,
        aShareEnabled: config.aShare.enabled,
        hkStockEnabled: config.hkStock.enabled,
        usStockEnabled: config.usStock.enabled,
        has24HourCrypto,
        hasPriceChanged,
        consecutiveUnchangedCount: this.consecutiveUnchangedCount,
        unchangedThreshold: this.UNCHANGED_THRESHOLD,
      });

      this.isThrottled = throttleResult.isThrottled;
      this.consecutiveUnchangedCount = throttleResult.consecutiveUnchangedCount;

      // 评估价格预警与剧烈波动
      this.alertManager.checkQuotes(quotes, config);

      const wasFirstLoad = !this.hasLoadedInitialQuotes;
      const closingCounts: Record<MarketClosingSection, number> = {
        fund: targets.funds.length, aShare: targets.aShares.length,
        hkStock: targets.hkStocks.length, usStock: targets.usStocks.length,
      };
      const closingNames: Record<MarketClosingSection, string> = {
        fund: "基金", aShare: "A股", hkStock: "港股", usStock: "美股",
      };
      for (const section of MARKET_CLOSING_SECTIONS) {
        if (closingCounts[section] === 0 || !failedTencentSections.includes(closingNames[section])) {
          this.loadedClosingSections.add(section);
        }
      }
      if (this.loadedClosingSections.size >= MARKET_CLOSING_SECTIONS.length) {
        this.hasLoadedInitialQuotes = true;
      }

      if (this.treeProvider.isEmpty() || wasFirstLoad || forceRefreshAll || proxySuspensionChanged) {
        this.rebuildTree(customWatchlist, config);
      } else {
        this.treeProvider.applyQuotes(quotes);
      }

      this.updateStatusBar(config, forceRefreshAll);

      if (this.globalState) {
        void checkAndTriggerIpoReminder(
          this.globalState,
          () => isDisplayMasked(this.statusBar.isBossKeyActive(), Boolean(this.statusBar.isMaskModeActive?.()))
        ).catch((err) => {
          logger.debug("[scheduler] IPO check error", err);
        });
      }
    } catch (err) {
      this.consecutiveNetworkFailures++;
      // 静默降级：仅写日志到 OutputChannel，绝不弹窗打断用户编码
      logger.error("全量刷新失败", err);
    } finally {
      this.finishRefreshCycle(false);
    }
  }

  // ── 分类刷新 ────────────────────────────────────────────────────

  public async refreshGroup(group: GroupItem): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.isRefreshing) {
      this.pendingGroupRefreshes.set(group.groupName, group);
      logger.info(`分组 ${describeForLog(group.groupName)} 刷新已排队，当前轮结束后执行`);
      return;
    }
    this.retryCount = 0;
    this.isRefreshing = true;
    try {
      let config = readConfig();
      const groupSection = resolveGroupSection(
        group.groupName,
        group.children.map((c) => ({ symbol: c.confSymbol, type: c.item?.type }))
      );
      const isProxySec = isMarket24hSection(groupSection);
      const wasSuspended = isProxySec && this.isProxySuspended(groupSection);

      if (wasSuspended) {
        // 用户主动点击挂起分组的刷新重试，先解除挂起并重置失败计数以重新探活
        this.setProxySuspended(groupSection, false);
      }

      const targets = this.extractTargets(config, group.groupName, true);
      const { quotes, failedCryptoSections } = await this.pollTargets(config, targets);

      if (this.disposed) {
        return;
      }

      // await 期间落盘的热更新立即生效，避免旧快照把 UI 闪回
      config = readConfig();

      let restoredFromSuspension = false;
      if (isProxySec) {
        const expectedCount = groupSection === "binance" ? targets.cryptos.length : targets.bscTokens.length;
        const matchedQuotes = quotes.filter((q) =>
          groupSection === "binance"
            ? q.type === "CRYPTO"
            : (q.type === "ALPHA_TOKEN" || q.type === "BSC_TOKEN")
        );
        // 与全量刷新同口径：只有通道级网络失败才视为代理不可达；
        // 空行情也可能只是自选全部处于失效抑制期（hadNetworkError=false），不得据此挂起板块。
        const failedSectionName = groupSection === "binance" ? "Binance" : "Alpha";
        const sectionNetworkFailed = failedCryptoSections.includes(failedSectionName);

        if (expectedCount > 0 && matchedQuotes.length === 0 && sectionNetworkFailed) {
          const secMode = groupSection === "binance" ? config.binance.networkMode : config.alpha.networkMode;
          if (secMode !== "direct") {
            this.setProxySuspended(groupSection, true);
            this.rebuildTree();
            const rawProxyTarget =
              (groupSection === "binance" ? config.binance.proxyUrl : config.alpha.proxyUrl) || "127.0.0.1:10808";
            // 仅在地址携带 userinfo 时剥离凭据，无凭据时保持原有显示格式不变
            const proxyTarget = rawProxyTarget.includes("@") ? stripProxyCredentials(rawProxyTarget) : rawProxyTarget;
            if (!isDisplayMasked(this.statusBar.isBossKeyActive(), Boolean(this.statusBar.isMaskModeActive?.()))) {
              void vscode.window.showWarningMessage(
                `[MarketLens] ${group.groupName} 行情通道不可达（当前配置: ${proxyTarget}），已继续暂停自动轮询。可能是代理未启动，或当前节点地区被上游拦截（如币安 451），请确认代理与节点。`
              );
            }
          }
        } else if (wasSuspended && (matchedQuotes.length > 0 || !sectionNetworkFailed)) {
          // 成功拿到行情，或网络本身可达（空行情源于失效标的被抑制）都应解除挂起
          restoredFromSuspension = true;
        }
      }

      for (const q of quotes) {
        this.saveToQuoteCache(q);
      }
      pruneQuoteCache(config.watchlist, this.quoteCache);
      if (quotes.length > 0) {
        this.schedulePersistQuoteCache();
      }

      // 失效抑制修剪：分组刷新同样要清理已删标的的抑制条目，避免 autoRefresh=false 时长期滞留。
      // 用全量 watchlist 派生目标（而非分组定向目标），避免误剪其他分组仍在自选的标的。
      const fullTargets = extractTargetsFromWatchlist(config.watchlist);
      this.marketManager.pruneInvalidCaches(fullTargets.cryptos, fullTargets.bscTokens);

      // 评估价格预警与剧烈波动
      this.alertManager.checkQuotes(quotes, config);

      if (restoredFromSuspension) {
        this.rebuildTree();
      } else {
        this.treeProvider.applyQuotes(quotes);
      }
      this.updateStatusBar(config, true);
    } catch (err) {
      logger.error(`分组 ${describeForLog(group.groupName)} 刷新失败`, err);
    } finally {
      this.finishRefreshCycle(true);
    }
  }

  /**
   * 统一收口刷新/分组刷新结束后的状态复位与后续调度，避免 pendingForceRefresh 在分组刷新期间被延迟或丢失。
   */
  private finishRefreshCycle(onlyScheduleIfTimerMissing: boolean): void {
    this.isRefreshing = false;
    if (this.disposed) {
      this.pendingForceRefresh = false;
      this.pendingForceCustomWatchlist = undefined;
      this.pendingGroupRefreshes.clear();
      return;
    }
    if (this.paused) return;
    if (this.pendingForceRefresh) {
      this.pendingForceRefresh = false;
      const custom = this.pendingForceCustomWatchlist;
      this.pendingForceCustomWatchlist = undefined;
      if (this.retryTimer !== undefined && this.retryIsForce) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.retryIsForce = false;
      }
      this.runRefresh(true, custom);
      return;
    }
    const nextGroup = this.pendingGroupRefreshes.values().next().value as GroupItem | undefined;
    if (nextGroup) {
      this.pendingGroupRefreshes.delete(nextGroup.groupName);
      void this.refreshGroup(nextGroup).catch((err) => logger.error("排队分组刷新异常", err));
      return;
    }
    if (!onlyScheduleIfTimerMissing || this.timer === undefined) this.scheduleNextTick();
  }

  /**
   * 统一触发 refresh 并兜底异常。
   *
   * refresh() 在进入 try 之前（汇率刷新 / readConfig / treeView 可见性）抛错时，既不会走
   * finally 的 finishRefreshCycle，也不会有人接住 rejection；而定时器路径的 timer 已在此前
   * 清空，于是自动轮询永久停摆且无任何提示。这里补上「记录日志 + 重新挂载下一轮」。
   */
  private runRefresh(forceRefreshAll = false, customWatchlist?: WatchlistConfig): void {
    void this.refresh(forceRefreshAll, customWatchlist).catch((err) => {
      logger.error("刷新调度异常，已重新挂载下一轮轮询", err);
      this.finishRefreshCycle(false);
    });
  }

  // ── 定时器生命周期 ──────────────────────────────────────────────

  private scheduleNextTick(forcedDelayMs?: number): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed || this.paused) {
      return;
    }
    const config = readConfig();
    const standardInterval = Math.max(1000, config.refreshInterval || 5000);
    let delay = forcedDelayMs ?? (this.isThrottled ? Math.max(this.THROTTLED_INTERVAL_MS, standardInterval) : standardInterval);

    // 网络持续故障退避策略：若连续失败 >= 2 次，引入指数退避（上限 60s），避免雪崩与上游限流
    if (forcedDelayMs === undefined && this.consecutiveNetworkFailures >= 2) {
      const backoffMultiplier = Math.pow(1.5, Math.min(this.consecutiveNetworkFailures - 1, 6));
      delay = Math.min(this.MAX_BACKOFF_INTERVAL_MS, Math.max(delay, Math.round(standardInterval * backoffMultiplier)));
    }

    // 同步退避状态到状态栏悬停提示
    this.statusBar.setNetworkBackoff?.(
      this.consecutiveNetworkFailures,
      this.consecutiveNetworkFailures >= 2 && config.autoRefresh ? Math.round(delay / 1000) : 0
    );
    this.statusBar.setTencentStatus?.(this.consecutiveTencentFailures, this.tencentFailedSections);
    this.statusBar.setCryptoStatus?.(this.consecutiveCryptoFailures, this.cryptoFailedSections);

    // 如果关闭了自动刷新，则不调度下一次轮询
    if (!config.autoRefresh) {
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.runRefresh();
    }, delay);
  }

  public getConsecutiveNetworkFailures(): number {
    return this.consecutiveNetworkFailures;
  }

  public start(): void {
    // 与 dispose() 对称：允许「停用后重新启用」的合法路径撤销终止标志
    this.disposed = false;
    const hadPending = this.pendingForceRefresh || this.pendingGroupRefreshes.size > 0;
    this.stop();
    this.paused = false;
    if (hadPending) {
      this.pendingForceRefresh = false;
      this.pendingForceCustomWatchlist = undefined;
      this.pendingGroupRefreshes.clear();
    }
    this.consecutiveUnchangedCount = 0;
    this.isThrottled = false;
    this.consecutiveNetworkFailures = 0;
    this.clearProxySuspensions();
    // 首次启动时无条件强制刷新一次，确保即使处于闭市/休市/周末也能看到最新收盘数据
    this.runRefresh(true);
  }

  public stop(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.retryCount = 0;
    this.retryIsForce = false;
    this.paused = true;
    this.isThrottled = false;
    this.consecutiveUnchangedCount = 0;
    this.consecutiveNetworkFailures = 0;
    this.consecutiveTencentFailures = 0;
    this.tencentFailedSections = [];
    this.consecutiveCryptoFailures = 0;
    this.cryptoFailedSections = [];
    this.clearProxySuspensions();
    this.statusBar.setNetworkBackoff?.(0, 0);
    this.statusBar.setTencentStatus?.(0, []);
    this.statusBar.setCryptoStatus?.(0, []);
  }

  public dispose(): void {
    // 必须先置终止标志、再 stop()：
    // 若此刻恰有一次刷新在飞行中，其 finally 会在 stop() 之后调用 scheduleNextTick()，
    // 把已经被清理的 timer 重新挂回来，导致扩展停用后仍在后台周期性发起网络请求，
    // 直至 VS Code 进程退出（轮询窗口 5s、请求最长 5s，命中概率不低）。
    this.disposed = true;
    this.stop();
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    void this.flushPersistQuoteCache();
  }

  public isDisposed(): boolean {
    return this.disposed;
  }
}
