// src/ui/panoramaWebview.ts
// 市场全景行情中心 WebviewPanel 单例控制器。
// 按需懒加载，关闭即销毁定时器，保证 0 后台资源常驻开销。

import * as vscode from "vscode";
import * as crypto from "crypto";
import { getPanoramaHtml } from "./panoramaHtml.ts";
import { computeSquarifiedTreemap } from "../utils/treemap.ts";
import { renderDistributionSvg, renderFearGreedGaugeSvg } from "../utils/panoramaSvg.ts";
import {
  fetchASharePanorama,
  fetchCryptoPanorama,
  fetchGlobalPanorama,
  fetchHkPanorama,
  fetchUsPanorama,
  fetchFundPanorama,
} from "../services/panoramaService.ts";
import { fetchThemeComparison } from "../services/themeService.ts";
import { logger } from "../utils/logger.ts";
import type { ColorScheme } from "../types/index.ts";
import { readConfig } from "../utils/config.ts";

type MessageListener = Parameters<vscode.Webview["onDidReceiveMessage"]>[0];
type WebviewMessage = Parameters<MessageListener>[0];

/** 收敛 panorama Webview 消息处理器的 rejection（与 settingsWebview 对称） */
function guardPanoramaHandler(
  handler: (message: WebviewMessage) => Promise<void>
): (message: WebviewMessage) => void {
  return (message) => {
    handler(message).catch((err) => {
      logger.error("[MarketPanorama] 消息处理异常，已收敛为日志", err);
    });
  };
}

// 与 panoramaHtml.ts 的 data-tab 集合一致；Webview 消息按不可信输入处理
const PANORAMA_TABS: ReadonlySet<string> = new Set(["ashare", "crypto", "global", "hk", "us", "fund", "theme"]);

export class MarketPanoramaWebviewPanel {
  public static currentPanel: MarketPanoramaWebviewPanel | undefined;
  private static readonly TAB_CACHE_TTL_MS = 15_000;
  private static readonly _tabCache = new Map<string, { data: Record<string, unknown>; fetchedAt: number }>();
  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private _activeTab: string = "ashare";
  private _pollTimer: NodeJS.Timeout | undefined;
  private _isDisposed: boolean = false;
  private _containerWidth: number = 600;
  private _fullWidth: number = 1000;
  private _containerHeight: number = 420;
  private _colorScheme: ColorScheme = "redUpGreenDown";
  private readonly _tabRefreshSeq = new Map<string, number>();

  public static createOrShow(extensionUri: vscode.Uri): void {
    const column = vscode.window.activeTextEditor ? vscode.window.activeTextEditor.viewColumn : undefined;

    if (MarketPanoramaWebviewPanel.currentPanel) {
      MarketPanoramaWebviewPanel.currentPanel._panel.reveal(column);
      void MarketPanoramaWebviewPanel.currentPanel.refreshCurrentTab();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "marketlensPanorama",
      "⚡ MarketLens 行情中心",
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      }
    );

    MarketPanoramaWebviewPanel.currentPanel = new MarketPanoramaWebviewPanel(panel, extensionUri);
  }

  /**
   * 老板键或扩展退出时主动关闭行情中心面板
   */
  public static closeIfVisible(): void {
    if (MarketPanoramaWebviewPanel.currentPanel) {
      MarketPanoramaWebviewPanel.currentPanel.dispose();
    }
  }

  /**
   * 实时同步涨跌配色方案到已打开的行情中心面板
   */
  public static setColorScheme(colorScheme: ColorScheme): void {
    MarketPanoramaWebviewPanel._tabCache.delete("ashare");
    const panel = MarketPanoramaWebviewPanel.currentPanel;
    if (!panel || panel._isDisposed) return;
    panel._colorScheme = colorScheme === "greenUpRedDown" ? "greenUpRedDown" : "redUpGreenDown";
    void panel._panel.webview.postMessage({ type: "colorScheme", colorScheme: panel._colorScheme }).then(undefined, () => {});
    if (panel._activeTab === "ashare") {
      void panel.refreshCurrentTab(true);
    }
  }

  private constructor(panel: vscode.WebviewPanel, _extensionUri: vscode.Uri) {
    this._panel = panel;
    this._colorScheme = readConfig().colorScheme;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    const nonce = crypto.randomBytes(16).toString("base64");
    const cspSource = this._panel.webview.cspSource;
    this._panel.webview.html = getPanoramaHtml({ nonce, cspSource, colorScheme: this._colorScheme });

    this._panel.webview.onDidReceiveMessage(
      guardPanoramaHandler(async (message) => {
        if (!message || typeof message !== "object") return;
        switch (message.command) {
          case "ready":
            void this.refreshCurrentTab();
            this.setupPolling();
            break;
          case "switchTab":
            if (typeof message.tab === "string" && PANORAMA_TABS.has(message.tab)) {
              this._activeTab = message.tab;
              void this.refreshCurrentTab();
              this.setupPolling();
            }
            break;
          case "refresh":
            if (typeof message.tab === "string" && PANORAMA_TABS.has(message.tab)) {
              this._activeTab = message.tab;
            }
            void this.refreshCurrentTab(true);
            this.setupPolling();
            break;
          case "resize":
            if (typeof message.width === "number" && Number.isFinite(message.width) && message.width > 200) {
              this._containerWidth = Math.max(300, message.width * 0.5);
              this._fullWidth = Math.max(400, message.width - 80);
            }
            void this.refreshCurrentTab();
            break;
        }
      }),
      null,
      this._disposables
    );

    // retainContextWhenHidden 只保留 DOM，不会停掉后端定时器；
    // 面板切到后台/被遮挡时停止轮询，回到前台立即刷新一次并恢复轮询
    this._panel.onDidChangeViewState(
      () => {
        if (this._isDisposed) return;
        if (this._panel.visible) {
          void this.refreshCurrentTab();
          this.setupPolling();
        } else if (this._pollTimer) {
          clearInterval(this._pollTimer);
          this._pollTimer = undefined;
        }
      },
      null,
      this._disposables
    );
  }

  private setupPolling(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = undefined;
    }
    if (this._isDisposed || !this._panel.visible) return;

    // A 股 20 秒轮询，加密 15 秒轮询，非活动页面不轮询
    const interval = this._activeTab === "crypto" ? 15_000 : 20_000;
    this._pollTimer = setInterval(() => {
      void this.refreshCurrentTab();
    }, interval);
  }

  private postTabData(tab: string, data: Record<string, unknown>, skipCache: boolean = false): void {
    if (!skipCache) {
      MarketPanoramaWebviewPanel._tabCache.set(tab, { data, fetchedAt: Date.now() });
    }
    void this._panel.webview.postMessage({ type: tab, data }).then(undefined, () => {});
  }

  public async refreshCurrentTab(force: boolean = false): Promise<void> {
    if (this._isDisposed) return;

    const tab = this._activeTab;
    const cached = MarketPanoramaWebviewPanel._tabCache.get(tab);
    if (cached) {
      // 缓存命中且未过期：直接回放缓存并结束，避免多余的网络请求。
      // 只有真正「新鲜」才 postMessage；过期/强制刷新时不要先把旧数据推给 webview，
      // 否则用户会先看到一闪而过的旧图，再被新数据覆盖（旧版先 post 再判 TTL 的缺陷）。
      if (!force && Date.now() - cached.fetchedAt < MarketPanoramaWebviewPanel.TAB_CACHE_TTL_MS) {
        void this._panel.webview.postMessage({ type: tab, data: cached.data }).then(undefined, () => {});
        return;
      }
    }

    const seq = (this._tabRefreshSeq.get(tab) ?? 0) + 1;
    this._tabRefreshSeq.set(tab, seq);
    const isStale = () => this._isDisposed || this._tabRefreshSeq.get(tab) !== seq;

    try {
      const cfg = readConfig();
      if (tab === "ashare") {
        const raw = await fetchASharePanorama({ mode: cfg.aShare.networkMode, proxyUrl: cfg.aShare.proxyUrl });
        if (isStale()) return;

        // 计算 SVG 直方图与 Treemap 几何布局
        const distributionSvg = renderDistributionSvg(raw.distribution, 310, 160, this._colorScheme);
        const sectorRects = computeSquarifiedTreemap(raw.sectors, this._containerWidth, this._containerHeight);

        this.postTabData("ashare", {
          distribution: raw.distribution,
          distributionSvg,
          sectors: sectorRects,
          topInflows: raw.topInflows,
          topOutflows: raw.topOutflows,
          indices: raw.indices,
          topSectors: raw.topSectors,
        });
      } else if (tab === "crypto") {
        const raw = await fetchCryptoPanorama({ mode: cfg.binance.networkMode, proxyUrl: cfg.binance.proxyUrl });
        if (isStale()) return;

        const fearGreedSvg = renderFearGreedGaugeSvg(raw.fearGreed, 240, 140);
        const cryptoRects = computeSquarifiedTreemap(raw.heatmap, this._fullWidth, this._containerHeight);

        this.postTabData(
          "crypto",
          {
            fearGreed: raw.fearGreed,
            fearGreedSvg,
            heatmap: cryptoRects,
            topGainers: raw.topGainers,
            topLosers: raw.topLosers,
            topVolume: raw.topVolume,
          },
          raw.heatmap.length === 0 && raw.topVolume.length === 0
        );
      } else if (tab === "global") {
        const raw = await fetchGlobalPanorama({ mode: cfg.usStock.networkMode, proxyUrl: cfg.usStock.proxyUrl });
        if (isStale()) return;

        this.postTabData("global", {
          indices: raw.indices,
          commodities: raw.commodities,
          fxRates: raw.fxRates,
          marketStatuses: raw.marketStatuses,
        });
      } else if (tab === "hk") {
        const raw = await fetchHkPanorama({ mode: cfg.hkStock.networkMode, proxyUrl: cfg.hkStock.proxyUrl });
        if (isStale()) return;

        const leaderRects = computeSquarifiedTreemap(raw.leaders, this._fullWidth, this._containerHeight);
        this.postTabData("hk", {
          indices: raw.indices,
          leaders: leaderRects,
          topTurnover: raw.topTurnover,
        });
      } else if (tab === "us") {
        const raw = await fetchUsPanorama({ mode: cfg.usStock.networkMode, proxyUrl: cfg.usStock.proxyUrl });
        if (isStale()) return;

        const mag7Rects = computeSquarifiedTreemap(raw.mag7, this._fullWidth, this._containerHeight);
        this.postTabData("us", {
          indices: raw.indices,
          mag7: mag7Rects,
          topMarketCap: raw.topMarketCap,
        });
      } else if (tab === "fund") {
        const raw = await fetchFundPanorama({ mode: cfg.fund.networkMode, proxyUrl: cfg.fund.proxyUrl });
        if (isStale()) return;

        const etfRects = computeSquarifiedTreemap(raw.popularEtfs, this._fullWidth, this._containerHeight);
        this.postTabData("fund", {
          benchmarkEtfs: raw.benchmarkEtfs,
          popularEtfs: etfRects,
          topTurnover: raw.topTurnover,
        });
      } else if (tab === "theme") {
        const raw = await fetchThemeComparison({
          aShare: { mode: cfg.aShare.networkMode, proxyUrl: cfg.aShare.proxyUrl },
          usStock: { mode: cfg.usStock.networkMode, proxyUrl: cfg.usStock.proxyUrl },
        });
        if (isStale()) return;

        this.postTabData("theme", { rows: raw.rows }, raw.rows.every((r) => !r.aShare && !r.us));
      }
    } catch (err) {
      logger.warn(`[MarketPanorama] 刷新 ${tab} 数据失败: ${String((err as Error)?.message || err)}`);
    }
  }

  public dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    MarketPanoramaWebviewPanel.currentPanel = undefined;

    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = undefined;
    }

    // 静态 tab 缓存随面板销毁一并清空：缓存内容跨面板实例复用本意是「同一次打开期间」快速切 tab，
    // 若面板关闭后不清，下次快速重开会在 TTL 内先回放上一次会话的旧数据，造成短暂陈旧展示。
    MarketPanoramaWebviewPanel._tabCache.clear();

    try {
      this._panel.dispose();
    } catch {
      // 避免重复销毁报错
    }

    while (this._disposables.length) {
      const d = this._disposables.pop();
      if (d) d.dispose();
    }
  }
}
