// src/ui/panoramaHtml.ts
// 市场全景行情中心 Webview HTML 模版（Phase 2 全市场 6 Tab 完整落地）。
// 零外部依赖，严格遵循 VS Code 主题变量与 CSP 安全规范。

import type { ColorScheme } from "../types/index.ts";

export interface PanoramaHtmlOptions {
  readonly nonce: string;
  readonly cspSource: string;
  readonly colorScheme?: ColorScheme;
}

export function getPanoramaHtml(options: PanoramaHtmlOptions): string {
  const { nonce, cspSource } = options;
  const colorScheme: ColorScheme = options.colorScheme === "greenUpRedDown" ? "greenUpRedDown" : "redUpGreenDown";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:; font-src ${cspSource}; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none';">
  <title>MarketLens 行情中心</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background, #1e1e1e);
      --fg: var(--vscode-foreground, #cccccc);
      --border: var(--vscode-panel-border, #333333);
      --card-bg: var(--vscode-editorWidget-background, #252526);
      --up-color: #eb445a;
      --down-color: #2dd36f;
      --up-bg: rgba(235, 68, 90, 0.15);
      --down-bg: rgba(45, 211, 111, 0.15);
      --neutral-color: #8a919e;
      --accent: var(--vscode-focusBorder, #007acc);
    }
    body[data-color-scheme="greenUpRedDown"] {
      --up-color: #2dd36f;
      --down-color: #eb445a;
      --up-bg: rgba(45, 211, 111, 0.15);
      --down-bg: rgba(235, 68, 90, 0.15);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      padding: 16px 20px;
      overflow-x: hidden;
      user-select: none;
    }
    /* 顶部导航与 Tab 栏 */
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    .header-title {
      font-size: 16px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .tabs {
      display: flex;
      gap: 6px;
      background: var(--card-bg);
      padding: 3px;
      border-radius: 6px;
      border: 1px solid var(--border);
    }
    .tab-btn {
      background: transparent;
      border: none;
      color: var(--fg);
      padding: 6px 14px;
      font-size: 13px;
      cursor: pointer;
      border-radius: 4px;
      transition: all 0.15s ease;
      opacity: 0.75;
    }
    .tab-btn:hover { opacity: 1; background: rgba(255, 255, 255, 0.05); }
    .tab-btn.active {
      background: var(--accent);
      color: #ffffff;
      opacity: 1;
      font-weight: 500;
    }
    .refresh-info {
      font-size: 11px;
      color: var(--vscode-descriptionForeground, #888);
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .refresh-btn {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--fg);
      border-radius: 4px;
      padding: 3px 8px;
      cursor: pointer;
      font-size: 11px;
    }
    .refresh-btn:hover { background: rgba(255, 255, 255, 0.08); }

    /* 内容区栅格布局 */
    .tab-content { display: none; }
    .tab-content.active { display: block; }

    .grid-row {
      display: grid;
      grid-template-columns: 340px 1fr 240px;
      gap: 16px;
      align-items: stretch;
      min-height: 480px;
    }
    @media (max-width: 960px) {
      .grid-row { grid-template-columns: 1fr; }
    }
    .crypto-grid {
      display: grid;
      grid-template-columns: 300px 1fr;
      gap: 16px;
      min-height: 480px;
    }
    @media (max-width: 800px) {
      .crypto-grid { grid-template-columns: 1fr; }
    }

    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
      display: flex;
      flex-direction: column;
    }
    .card-title {
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      color: var(--fg);
    }
    .card-title .badge {
      font-size: 11px;
      font-weight: normal;
      color: var(--vscode-descriptionForeground, #888);
    }

    /* 指数卡片网格 */
    .index-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .index-card {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      transition: background 0.15s ease;
    }
    .index-card:hover { background: rgba(255, 255, 255, 0.06); }
    .index-card .card-head {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: var(--vscode-descriptionForeground, #888);
    }
    .index-card .card-price {
      font-size: 20px;
      font-weight: 700;
      margin: 4px 0 2px 0;
    }
    .index-card .card-chg {
      font-size: 12px;
      font-weight: 600;
      display: flex;
      gap: 8px;
    }

    /* Treemap 热力图容器 */
    .treemap-container {
      position: relative;
      flex: 1;
      min-height: 420px;
      border-radius: 4px;
      overflow: hidden;
      background: rgba(0, 0, 0, 0.2);
    }
    .treemap-node {
      position: absolute;
      box-sizing: border-box;
      border: 1px solid rgba(0, 0, 0, 0.35);
      border-radius: 3px;
      padding: 4px 6px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      text-align: center;
      cursor: pointer;
      transition: transform 0.1s ease, filter 0.1s ease;
    }
    .treemap-node:hover {
      transform: scale(1.02);
      z-index: 10;
      filter: brightness(1.15);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
    }
    .node-name {
      font-size: 12px;
      font-weight: 600;
      color: #ffffff;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 100%;
      text-shadow: 0 1px 2px rgba(0,0,0,0.6);
    }
    .node-change {
      font-size: 11px;
      color: #ffffff;
      margin-top: 2px;
      font-weight: 500;
      text-shadow: 0 1px 2px rgba(0,0,0,0.6);
    }

    /* 资金流向排行列表 */
    .flow-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .flow-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12px;
      padding: 6px 8px;
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.03);
    }
    .flow-tag {
      font-weight: 600;
      border-radius: 3px;
      padding: 2px 6px;
      font-size: 11px;
    }
    .tag-up { background: var(--up-bg); color: var(--up-color); }
    .tag-down { background: var(--down-bg); color: var(--down-color); }
    .theme-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .theme-table th { text-align: left; font-weight: 600; color: var(--muted-color); padding: 6px 8px; border-bottom: 1px solid rgba(255, 255, 255, 0.12); }
    .theme-table th.num, .theme-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .theme-table td { padding: 7px 8px; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }
    .theme-table tr:hover td { background: rgba(255, 255, 255, 0.04); }
    .theme-name { font-weight: 600; }
    .theme-sub { color: var(--muted-color); font-size: 10px; margin-top: 2px; }
    .market-status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 700;
      margin-bottom: 4px;
    }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
    }
    .status-dot-open { background: #26a69a; box-shadow: 0 0 6px rgba(38, 166, 154, 0.55); }
    .status-dot-closed { background: #78909c; }
  </style>
</head>
<body data-color-scheme="${colorScheme}">
  <div class="header">
    <div class="header-title">
      <span>⚡ MarketLens 行情中心</span>
    </div>
    <div class="tabs" role="tablist" aria-label="行情板块切换">
      <button class="tab-btn" role="tab" id="tab-btn-global" aria-controls="tab-global" aria-selected="false" data-tab="global">全球</button>
      <button class="tab-btn active" role="tab" id="tab-btn-ashare" aria-controls="tab-ashare" aria-selected="true" data-tab="ashare">A 股</button>
      <button class="tab-btn" role="tab" id="tab-btn-hk" aria-controls="tab-hk" aria-selected="false" data-tab="hk">港股</button>
      <button class="tab-btn" role="tab" id="tab-btn-us" aria-controls="tab-us" aria-selected="false" data-tab="us">美股</button>
      <button class="tab-btn" role="tab" id="tab-btn-fund" aria-controls="tab-fund" aria-selected="false" data-tab="fund">基金</button>
      <button class="tab-btn" role="tab" id="tab-btn-crypto" aria-controls="tab-crypto" aria-selected="false" data-tab="crypto">加密货币</button>
      <button class="tab-btn" role="tab" id="tab-btn-theme" aria-controls="tab-theme" aria-selected="false" data-tab="theme">主题对照</button>
    </div>
    <div class="refresh-info">
      <span id="updateTime">正在同步最新行情...</span>
      <button class="refresh-btn" id="refreshBtn">刷新</button>
    </div>
  </div>

  <!-- A 股 Tab -->
  <div id="tab-ashare" class="tab-content active" role="tabpanel" aria-labelledby="tab-btn-ashare" tabindex="0">
    <div class="grid-row">
      <!-- 涨跌分布 -->
      <div class="card">
        <div class="card-title">
          <span>A 股涨跌分布</span>
          <span class="badge" id="ashareTurnover">两市成交 --</span>
        </div>
        <div id="distributionSvgBox" role="img" aria-label="A股涨跌分布图" style="flex:1; display:flex; align-items:center;">
          <div style="text-align:center; width:100%; color:#888; font-size:12px;">加载涨跌梯度中...</div>
        </div>
      </div>
      <!-- 行业热力图 -->
      <div class="card">
        <div class="card-title">
          <span>行业板块热力图</span>
          <span class="badge">面积: 成交额 ｜ 颜色: 涨跌幅</span>
        </div>
        <div class="treemap-container" id="ashareTreemapBox"></div>
      </div>
      <!-- 主力资金流向 -->
      <div class="card">
        <div class="card-title">
          <span>主力资金流向</span>
          <span class="badge">行业净流入/出</span>
        </div>
        <div style="font-size:11px; color:var(--up-color); margin-bottom:4px; font-weight:600;">净流入 Top 5</div>
        <div class="flow-list" id="inflowList" style="margin-bottom:12px;"></div>
        <div style="font-size:11px; color:var(--down-color); margin-bottom:4px; font-weight:600;">净流出 Top 5</div>
        <div class="flow-list" id="outflowList"></div>
      </div>
    </div>
    <div class="card" style="margin-top:16px; margin-bottom:16px;">
      <div class="card-title">
        <span>📈 A 股核心宽基指数</span>
        <span class="badge">沪深京主要指数</span>
      </div>
      <div class="index-grid" id="ashareIndexGrid"></div>
    </div>
    <div class="card">
      <div class="card-title">
        <span>🔥 行业板块领涨 Top 6</span>
        <span class="badge">按板块涨幅排序</span>
      </div>
      <div class="index-grid" id="ashareRankGrid"></div>
    </div>
  </div>

  <!-- 全球 Tab -->
  <div id="tab-global" class="tab-content" role="tabpanel" aria-labelledby="tab-btn-global" tabindex="0">
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>🌐 全球核心股指概览</span>
        <span class="badge">亚太 ｜ 美欧大盘</span>
      </div>
      <div class="index-grid" id="globalIndexGrid"></div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>🪙 宏观大宗商品与外汇</span>
        <span class="badge">黄金 ｜ 白银 ｜ 原油 ｜ 美元</span>
      </div>
      <div class="index-grid" id="globalCommodityGrid"></div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>💱 全球主要外汇汇率</span>
        <span class="badge">直盘 ｜ 人民币交叉盘</span>
      </div>
      <div class="index-grid" id="globalFxGrid"></div>
    </div>
    <div class="card">
      <div class="card-title">
        <span>🕒 全球市场开闭市状态</span>
        <span class="badge">当地时间 ｜ 节假日日历同步</span>
      </div>
      <div class="index-grid" id="globalStatusGrid"></div>
    </div>
  </div>

  <!-- 港股 Tab -->
  <div id="tab-hk" class="tab-content" role="tabpanel" aria-labelledby="tab-btn-hk" tabindex="0">
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>🇭🇰 港股核心宽基指数</span>
        <span class="badge">免费延迟行情</span>
      </div>
      <div class="index-grid" id="hkIndexGrid"></div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>港股核心重仓龙头资产热力图</span>
        <span class="badge">面积: 交易体量 ｜ 颜色: 涨跌幅</span>
      </div>
      <div class="treemap-container" id="hkTreemapBox"></div>
    </div>
    <div class="card">
      <div class="card-title">
        <span>🔥 港股成交额活跃 Top 6</span>
        <span class="badge">实时成交榜</span>
      </div>
      <div class="index-grid" id="hkRankGrid"></div>
    </div>
  </div>

  <!-- 美股 Tab -->
  <div id="tab-us" class="tab-content" role="tabpanel" aria-labelledby="tab-btn-us" tabindex="0">
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>🇺🇸 美股核心基准指数</span>
        <span class="badge">纽约证券交易所 ｜ 纳斯达克（免费延迟）</span>
      </div>
      <div class="index-grid" id="usIndexGrid"></div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>美股核心权重龙头热力图</span>
        <span class="badge">面积: 市值 (万亿美元) ｜ 颜色: 涨跌幅</span>
      </div>
      <div class="treemap-container" id="usTreemapBox"></div>
    </div>
    <div class="card">
      <div class="card-title">
        <span>🏆 美股市值榜 Top 6</span>
        <span class="badge">核心权重巨头</span>
      </div>
      <div class="index-grid" id="usRankGrid"></div>
    </div>
  </div>

  <!-- 基金 Tab -->
  <div id="tab-fund" class="tab-content" role="tabpanel" aria-labelledby="tab-btn-fund" tabindex="0">
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>🧭 核心宽基与主题 ETF 速览</span>
        <span class="badge">主流指数追踪</span>
      </div>
      <div class="index-grid" id="fundBenchmarkGrid"></div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-title">
        <span>📊 全市场核心热门 ETF 榜单</span>
        <span class="badge">宽基与主流主题 ｜ 面积: 成交活跃度</span>
      </div>
      <div class="treemap-container" id="fundTreemapBox"></div>
    </div>
    <div class="card">
      <div class="card-title">
        <span>🔥 热门 ETF 成交额 Top 6</span>
        <span class="badge">全市场交投最活跃</span>
      </div>
      <div class="index-grid" id="fundRankGrid"></div>
    </div>
  </div>

  <!-- 加密货币 Tab -->
  <div id="tab-crypto" class="tab-content" role="tabpanel" aria-labelledby="tab-btn-crypto" tabindex="0">
    <div class="grid-row" style="margin-bottom:16px;">
      <!-- 恐慌与贪婪仪表盘 -->
      <div class="card">
        <div class="card-title">
          <span>加密市场宏观情绪</span>
          <span class="badge">Alternative.me</span>
        </div>
        <div id="fearGreedSvgBox" role="img" aria-label="加密市场恐慌与贪婪指数仪表盘" style="flex:1; display:flex; flex-direction:column; justify-content:center; align-items:center;">
          <div style="color:#888; font-size:12px;">加载情绪指数中...</div>
        </div>
        <div id="fearGreedHistory" style="margin-top:10px; font-size:11px; color:#888; line-height:1.6; border-top:1px solid var(--border); padding-top:8px;"></div>
      </div>
      <!-- 24h 涨跌排行榜 -->
      <div class="card">
        <div class="card-title">
          <span>24h 涨跌排行榜</span>
          <span class="badge">成交额 > 50万 U</span>
        </div>
        <div style="font-size:11px; color:var(--up-color); margin-bottom:4px; font-weight:600;">24h 领涨 Top 5</div>
        <div class="flow-list" id="cryptoGainersList" style="margin-bottom:12px;">
          <div style="color:#888; font-size:12px; padding:8px 0;">正在拉取币安行情...</div>
        </div>
        <div style="font-size:11px; color:var(--down-color); margin-bottom:4px; font-weight:600;">24h 领跌 Top 5</div>
        <div class="flow-list" id="cryptoLosersList">
          <div style="color:#888; font-size:12px; padding:8px 0;">正在拉取币安行情...</div>
        </div>
      </div>
      <!-- 24h 成交额活跃榜 -->
      <div class="card">
        <div class="card-title">
          <span>24h 成交额活跃榜</span>
          <span class="badge">USDT 现货 Top 10</span>
        </div>
        <div class="flow-list" id="cryptoVolumeList" style="flex:1;">
          <div style="color:#888; font-size:12px; padding:12px 0;">正在拉取币安行情...</div>
        </div>
        <div style="margin-top:8px; font-size:11px; color:#888; border-top:1px solid var(--border); padding-top:8px;">💡 统计范围：Binance 现货 USDT 交易对，按 24h 成交额降序</div>
      </div>
    </div>
    <!-- 全宽主流币热力图 -->
    <div class="card">
      <div class="card-title">
        <span>主流资产 24h 涨跌热力图</span>
        <span class="badge">Binance 现货 ｜ 面积: 成交额</span>
      </div>
      <div class="treemap-container" id="cryptoTreemapBox">
        <div style="display:flex; height:100%; align-items:center; justify-content:center; color:#888; font-size:12px;">正在加载主流币热力图...</div>
      </div>
    </div>
  </div>

  <!-- 主题对照 Tab -->
  <div id="tab-theme" class="tab-content" role="tabpanel" aria-labelledby="tab-btn-theme" tabindex="0">
    <div class="card">
      <div class="card-title">
        <span>A 股 – 美股 同主题涨跌对照</span>
        <span class="badge">A 股: 行业板块指数 ｜ 美股: 代表股总市值加权</span>
      </div>
      <table class="theme-table">
        <thead>
          <tr>
            <th>主题</th>
            <th class="num">A 股</th>
            <th class="num">美股</th>
            <th class="num">差值 (A − 美)</th>
          </tr>
        </thead>
        <tbody id="themeTableBody">
          <tr><td colspan="4" style="color:#888; padding:12px 8px;">正在拉取两地主题行情...</td></tr>
        </tbody>
      </table>
      <div style="margin-top:10px; font-size:11px; color:#888; border-top:1px solid var(--border); padding-top:8px;">💡 美股侧由该主题 4~5 只代表股按总市值加权合成；任一侧数据缺失时不计算差值，不以 0 代替。</div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    let currentTab = 'ashare';
    let currentColorScheme = '${colorScheme}';
    let tabDataStore = {};

    // Tab 切换逻辑（ARIA tabs 模式：roving tabindex + 方向键导航）
    const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));

    function activateTab(tab, btn) {
      if (tab === currentTab && btn) {
        // 已激活的 tab 被再次点击时仅聚焦，不重复发消息
        btn.focus();
        return;
      }
      currentTab = tab;

      tabButtons.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
        b.tabIndex = active ? 0 : -1;
      });

      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
      const target = document.getElementById('tab-' + tab);
      if (target) target.classList.add('active');

      // 发送通知给后端按需拉取
      vscode.postMessage({ command: 'switchTab', tab });
      renderCurrentTab();
      if (btn) btn.focus();
    }

    // 初始化：仅激活 tab 保留在 Tab 序，其余移除，符合 ARIA tabs 键盘模式
    tabButtons.forEach((b) => {
      const active = b.classList.contains('active');
      b.setAttribute('aria-selected', active ? 'true' : 'false');
      b.tabIndex = active ? 0 : -1;
    });

    const tabList = document.querySelector('.tabs');
    tabList.addEventListener('click', (e) => {
      const el = e.target instanceof Element ? e.target : null;
      const btn = el ? el.closest('.tab-btn') : null;
      if (!btn) return;
      activateTab(btn.getAttribute('data-tab'), btn);
    });

    tabList.addEventListener('keydown', (e) => {
      const currentIndex = tabButtons.findIndex((b) => b.classList.contains('active'));
      let nextIndex = -1;
      if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIndex = 0;
      else if (e.key === 'End') nextIndex = tabButtons.length - 1;
      else return;
      e.preventDefault();
      const nextBtn = tabButtons[nextIndex];
      nextBtn.focus();
      activateTab(nextBtn.getAttribute('data-tab'), nextBtn);
    });

    const refreshBtnEl = document.getElementById('refreshBtn');
    let refreshResetTimer = null;
    function finishRefreshFeedback() {
      if (refreshResetTimer) {
        clearTimeout(refreshResetTimer);
        refreshResetTimer = null;
      }
      if (refreshBtnEl) {
        refreshBtnEl.disabled = false;
        refreshBtnEl.innerText = '刷新';
      }
    }

    refreshBtnEl.addEventListener('click', () => {
      refreshBtnEl.disabled = true;
      refreshBtnEl.innerText = '刷新中...';
      if (refreshResetTimer) clearTimeout(refreshResetTimer);
      refreshResetTimer = setTimeout(finishRefreshFeedback, 6000);
      vscode.postMessage({ command: 'refresh', tab: currentTab });
    });

    // 监听后端消息
    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === 'colorScheme') {
        currentColorScheme = msg.colorScheme === 'greenUpRedDown' ? 'greenUpRedDown' : 'redUpGreenDown';
        document.body.setAttribute('data-color-scheme', currentColorScheme);
        renderCurrentTab();
        return;
      }

      tabDataStore[msg.type] = msg.data;
      if (msg.type === currentTab) {
        renderCurrentTab();
        finishRefreshFeedback();
      }
      updateTimestamp();
    });

    function updateTimestamp() {
      const now = new Date();
      const timeStr = now.toTimeString().split(' ')[0];
      document.getElementById('updateTime').innerText = '已更新 ' + timeStr;
    }

    function getChangeColor(change) {
      if (change === 0) return '#546e7a';
      if (currentColorScheme === 'greenUpRedDown') {
        if (change > 5) return '#1b5e20';
        if (change > 2) return '#2e7d32';
        if (change > 0) return '#43a047';
        if (change > -2) return '#ef5350';
        if (change > -5) return '#e53935';
        return '#d32f2f';
      }
      if (change > 5) return '#d32f2f';
      if (change > 2) return '#e53935';
      if (change > 0) return '#ef5350';
      if (change > -2) return '#43a047';
      if (change > -5) return '#2e7d32';
      return '#1b5e20';
    }

    function escapeHtml(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }

    function renderIndexCards(containerId, items) {
      const container = document.getElementById(containerId);
      if (!container || !items) return;

      container.innerHTML = items.map(it => {
        const isUp = it.change >= 0;
        const color = isUp ? 'var(--up-color)' : 'var(--down-color)';
        const sign = isUp ? '+' : '';
        const decimals = Math.abs(it.price) < 20 ? 4 : 2;
        return \`
          <div class="index-card">
            <div class="card-head">
              <span>\${escapeHtml(it.name)}</span>
              <span>\${escapeHtml(it.symbol)}</span>
            </div>
            <div class="card-price" style="color:\${color}">\${it.price.toLocaleString(undefined, {minimumFractionDigits: decimals, maximumFractionDigits: decimals})}</div>
            <div class="card-chg" style="color:\${color}">
              <span>\${sign}\${it.change.toFixed(2)}%</span>
              <span>\${sign}\${it.changeAmount.toFixed(decimals)}</span>
            </div>
          </div>
        \`;
      }).join('');
    }

    function renderMarketStatuses(containerId, items) {
      const container = document.getElementById(containerId);
      if (!container || !items) return;

      container.innerHTML = items.map(it => {
        const dotClass = it.isOpen ? 'status-dot-open' : 'status-dot-closed';
        const textColor = it.isOpen ? '#26a69a' : 'var(--muted-color)';
        return \`
          <div class="index-card">
            <div class="card-head">
              <span>\${escapeHtml(it.name)}</span>
              <span>\${escapeHtml(it.region)}</span>
            </div>
            <div class="market-status-pill" style="color:\${textColor}">
              <span class="status-dot \${dotClass}"></span>
              <span>\${escapeHtml(it.statusText)}</span>
            </div>
            <div class="card-chg" style="color:var(--muted-color)">
              <span>\${escapeHtml(it.localTime)}</span>
            </div>
          </div>
        \`;
      }).join('');
    }

    // 渲染 A 股视图
    function renderAShare() {
      const data = tabDataStore['ashare'];
      if (!data) return;
      const { distribution, sectors, topInflows, topOutflows, distributionSvg, indices, topSectors } = data;

      if (distribution?.turnover) {
        document.getElementById('ashareTurnover').innerText = '两市成交 ' + distribution.turnover;
      }
      if (distributionSvg) {
        document.getElementById('distributionSvgBox').innerHTML = distributionSvg;
      }

      const inBox = document.getElementById('inflowList');
      inBox.innerHTML = (topInflows || []).map(item => \`
        <div class="flow-item">
          <span>\${escapeHtml(item.name)}</span>
          <span class="flow-tag tag-up">\${escapeHtml(item.extra || '')}</span>
        </div>
      \`).join('');

      const outBox = document.getElementById('outflowList');
      outBox.innerHTML = (topOutflows || []).map(item => \`
        <div class="flow-item">
          <span>\${escapeHtml(item.name)}</span>
          <span class="flow-tag tag-down">\${escapeHtml(item.extra || '')}</span>
        </div>
      \`).join('');

      renderTreemap('ashareTreemapBox', sectors);
      renderIndexCards('ashareIndexGrid', indices);
      renderRankCards('ashareRankGrid', topSectors, '');
    }

    // 渲染全球视图
    function renderGlobal() {
      const data = tabDataStore['global'];
      if (!data) return;
      renderIndexCards('globalIndexGrid', data.indices);
      renderIndexCards('globalCommodityGrid', data.commodities);
      renderIndexCards('globalFxGrid', data.fxRates);
      renderMarketStatuses('globalStatusGrid', data.marketStatuses);
    }

    function renderRankCards(containerId, items, pricePrefix) {
      const container = document.getElementById(containerId);
      if (!container || !items) return;

      container.innerHTML = items.map((it, idx) => {
        const isUp = it.change >= 0;
        const color = isUp ? 'var(--up-color)' : 'var(--down-color)';
        const sign = isUp ? '+' : '';
        const decimals = Math.abs(it.price) < 10 ? 3 : 2;
        return \`
          <div class="index-card">
            <div class="card-head">
              <span>#\${idx + 1} \${escapeHtml(it.name)}</span>
              <span>\${escapeHtml(it.symbol)}</span>
            </div>
            <div class="card-price" style="color:\${color}">\${escapeHtml(pricePrefix || '')}\${it.price.toLocaleString(undefined, {minimumFractionDigits: decimals, maximumFractionDigits: decimals})}</div>
            <div class="card-chg" style="color:\${color}">
              <span>\${sign}\${it.change.toFixed(2)}%</span>
              <span style="color:var(--muted-color)">\${escapeHtml(it.metricLabel)}</span>
            </div>
          </div>
        \`;
      }).join('');
    }

    // 渲染港股视图
    function renderHk() {
      const data = tabDataStore['hk'];
      if (!data) return;
      renderIndexCards('hkIndexGrid', data.indices);
      renderTreemap('hkTreemapBox', data.leaders);
      renderRankCards('hkRankGrid', data.topTurnover, 'HK$');
    }

    // 渲染美股视图
    function renderUs() {
      const data = tabDataStore['us'];
      if (!data) return;
      renderIndexCards('usIndexGrid', data.indices);
      renderTreemap('usTreemapBox', data.mag7);
      renderRankCards('usRankGrid', data.topMarketCap, '$');
    }

    // 渲染基金视图
    function renderFund() {
      const data = tabDataStore['fund'];
      if (!data) return;
      renderIndexCards('fundBenchmarkGrid', data.benchmarkEtfs);
      renderTreemap('fundTreemapBox', data.popularEtfs);
      renderRankCards('fundRankGrid', data.topTurnover, '¥');
    }

    // 渲染加密货币视图
    function renderCrypto() {
      const data = tabDataStore['crypto'];
      if (!data) return;
      const { fearGreedSvg, fearGreed, heatmap, topGainers, topLosers, topVolume } = data;

      if (fearGreedSvg) {
        document.getElementById('fearGreedSvgBox').innerHTML = fearGreedSvg;
      }

      if (fearGreed) {
        const histBox = document.getElementById('fearGreedHistory');
        const pClose = fearGreed.previousClose !== undefined ? fearGreed.previousClose : '--';
        const wClose = fearGreed.oneWeekAgo !== undefined ? fearGreed.oneWeekAgo : '--';
        histBox.innerHTML = \`
          <div>• 昨收读数: <b>\${pClose}</b> ｜ 上周基准: <b>\${wClose}</b></div>
          <div style="margin-top:2px; opacity:0.8;">💡 评级 < 25 为极度恐慌超卖区；> 75 为极端亢奋过热区</div>
        \`;
      }

      const gBox = document.getElementById('cryptoGainersList');
      if (gBox) {
        gBox.innerHTML = (topGainers || []).map(item => \`
          <div class="flow-item">
            <span>\${escapeHtml(item.name)} <span style="font-size:10px; color:#888;">$\${item.price < 0.01 ? item.price.toFixed(4) : item.price.toFixed(2)}</span></span>
            <span class="flow-tag tag-up">+\${item.change.toFixed(2)}%</span>
          </div>
        \`).join('');
      }

      const lBox = document.getElementById('cryptoLosersList');
      if (lBox) {
        lBox.innerHTML = (topLosers || []).map(item => \`
          <div class="flow-item">
            <span>\${escapeHtml(item.name)} <span style="font-size:10px; color:#888;">$\${item.price < 0.01 ? item.price.toFixed(4) : item.price.toFixed(2)}</span></span>
            <span class="flow-tag tag-down">\${item.change.toFixed(2)}%</span>
          </div>
        \`).join('');
      }

      const vBox = document.getElementById('cryptoVolumeList');
      if (vBox) {
        if (!topVolume || topVolume.length === 0) {
          vBox.innerHTML = '<div style="color:var(--muted-color); font-size:12px; padding:12px 0;">暂无币安榜单数据（若网络无法直连，请在设置中为加密货币配置代理）</div>';
        } else {
          vBox.innerHTML = topVolume.map(item => {
            const vol = item.volume || 0;
            const volStr = vol >= 1e9 ? (vol / 1e9).toFixed(2) + 'B' : vol >= 1e6 ? (vol / 1e6).toFixed(1) + 'M' : (vol / 1e3).toFixed(0) + 'K';
            const cls = item.change >= 0 ? 'tag-up' : 'tag-down';
            const sign = item.change >= 0 ? '+' : '';
            return \`
              <div class="flow-item">
                <span>\${escapeHtml(item.name)} <span style="font-size:10px; color:#888;">$\${item.price < 0.01 ? item.price.toFixed(4) : item.price.toFixed(2)} ｜ \${volStr}</span></span>
                <span class="flow-tag \${cls}">\${sign}\${item.change.toFixed(2)}%</span>
              </div>
            \`;
          }).join('');
        }
      }

      renderTreemap('cryptoTreemapBox', heatmap);
    }

    // 原生 Treemap 渲染（使用相对百分比铺满容器，兼容半宽多列与全宽单列卡片）
    function renderTreemap(containerId, items) {
      const container = document.getElementById(containerId);
      if (!container || !items || items.length === 0) return;

      let totalW = 0;
      let totalH = 0;
      for (const node of items) {
        if (node.x + node.w > totalW) totalW = node.x + node.w;
        if (node.y + node.h > totalH) totalH = node.y + node.h;
      }
      if (totalW <= 0 || totalH <= 0) return;

      container.innerHTML = items.map(node => {
        const bg = getChangeColor(node.change);
        const changeSign = node.change >= 0 ? '+' : '';
        const titleText = escapeHtml((node.name || '') + ' (' + changeSign + node.change.toFixed(2) + '%)' + (node.extra ? ' ' + node.extra : ''));
        const leftPct = (node.x / totalW * 100).toFixed(4);
        const topPct = (node.y / totalH * 100).toFixed(4);
        const wPct = (node.w / totalW * 100).toFixed(4);
        const hPct = (node.h / totalH * 100).toFixed(4);
        return \`
          <div class="treemap-node" role="img" tabindex="0" aria-label="\${titleText}" title="\${titleText}" style="left:\${leftPct}%; top:\${topPct}%; width:\${wPct}%; height:\${hPct}%; background:\${bg};">
            <span class="node-name">\${escapeHtml(node.name)}</span>
            <span class="node-change">\${changeSign}\${node.change.toFixed(2)}%</span>
          </div>
        \`;
      }).join('');
    }

    function renderTheme() {
      const tbody = document.getElementById('themeTableBody');
      const rows = tabDataStore['theme'] && tabDataStore['theme'].rows;
      if (!tbody || !rows) return;

      if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="color:#888; padding:12px 8px;">暂无主题对照数据</td></tr>';
        return;
      }

      // 缺失侧一律显示「—」，不以 0 代替：把「上游没给数」画成 0% 会被误读成「平盘」
      function pctCell(v) {
        if (v === null || v === undefined || !isFinite(v)) {
          return '<span style="color:var(--muted-color)">—</span>';
        }
        const color = v >= 0 ? 'var(--up-color)' : 'var(--down-color)';
        const sign = v >= 0 ? '+' : '';
        return '<span style="color:' + color + '">' + sign + v.toFixed(2) + '%</span>';
      }

      tbody.innerHTML = rows.map(row => {
        const a = row.aShare;
        const us = row.us;
        const usSub = us && us.constituents
          ? us.constituents.map(c => escapeHtml(c.symbol)).join(' / ')
          : '';
        return \`
          <tr>
            <td>
              <div class="theme-name">\${escapeHtml(row.name)}</div>
              \${a ? '<div class="theme-sub">' + escapeHtml(a.name) + '</div>' : ''}
            </td>
            <td class="num">\${pctCell(a ? a.change : null)}</td>
            <td class="num">
              \${pctCell(us ? us.change : null)}
              \${usSub ? '<div class="theme-sub">' + usSub + '</div>' : ''}
            </td>
            <td class="num">\${pctCell(row.spread === undefined ? null : row.spread)}</td>
          </tr>
        \`;
      }).join('');
    }

    function renderCurrentTab() {
      switch (currentTab) {
        case 'ashare': renderAShare(); break;
        case 'global': renderGlobal(); break;
        case 'hk': renderHk(); break;
        case 'us': renderUs(); break;
        case 'fund': renderFund(); break;
        case 'crypto': renderCrypto(); break;
        case 'theme': renderTheme(); break;
      }
    }

    // resize 高频触发（拖动窗口边缘每帧都发），不节流会把几十上百条 resize 消息
    // 灌给扩展进程，每次都触发一次完整取数与 treemap 重算。这里做 150ms 防抖：
    // 停止拖动后才上报最终尺寸，避免中途反复刷新。
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        vscode.postMessage({ command: 'resize', width: window.innerWidth, height: window.innerHeight });
      }, 150);
    });

    vscode.postMessage({ command: 'ready' });
  </script>
</body>
</html>`;
}
