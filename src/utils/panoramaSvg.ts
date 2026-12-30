// src/utils/panoramaSvg.ts
// 纯原生 SVG 渲染工具：负责直方图（涨跌分布）、比例条与情绪仪表盘。
// 0 外部图表库依赖，体积轻量（< 2KB），支持自适应色彩与深浅主题。

import type { ColorScheme } from "../types/index.ts";

export interface MarketDistributionBins {
  readonly available?: boolean; // false = 真实分布取数失败，整块不可用（不得用估算数字冒充）
  readonly upLimit: number | null; // 涨停（null = 涨跌停池不可用/日期不符，显示 --）
  readonly upHigh: number; // >5%
  readonly upMid: number; // 2%~5%
  readonly upLow: number; // 0%~2%
  readonly flat: number; // 平盘
  readonly downLow: number; // 0%~-2%
  readonly downMid: number; // -2%~-5%
  readonly downHigh: number; // <-5%
  readonly downLimit: number | null; // 跌停（null = 不可用，显示 --）
  readonly upTotal: number; // 上涨合计
  readonly downTotal: number; // 下跌合计
  readonly turnover?: string; // 成交额格式化文本（如 "1.06万亿"）
}

export interface FearGreedData {
  readonly score: number | null; // 0 ~ 100；null = 取数失败/数据非法，整块不可用（禁止假兜底 50）
  readonly classification: string; // "Extreme Fear" | "Fear" | "Neutral" | "Greed" | "Extreme Greed"
  readonly timestamp?: number | undefined;
  readonly previousClose?: number | undefined;
  readonly oneWeekAgo?: number | undefined;
  readonly oneMonthAgo?: number | undefined;
}

/**
 * 生成 A 股涨跌分布梯队直方图与比例条 SVG
 */
export function renderDistributionSvg(
  data: MarketDistributionBins,
  width: number = 360,
  height: number = 180,
  colorScheme: ColorScheme = "redUpGreenDown"
): string {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 360;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 180;
  if (data.available === false) {
    return `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${safeWidth} ${safeHeight}" width="100%" height="100%" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
      <text x="${safeWidth / 2}" y="${safeHeight / 2}" text-anchor="middle" font-size="13" fill="var(--vscode-descriptionForeground, #888)">涨跌分布数据暂不可用</text>
    </svg>
  `.trim();
  }
  const cleanCount = (v: number | null): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  const isRedUp = colorScheme === "redUpGreenDown";
  const upColor = isRedUp ? "#eb445a" : "#2dd36f";
  const downColor = isRedUp ? "#2dd36f" : "#eb445a";
  const bins = [
    { label: "涨停", count: cleanCount(data.upLimit), color: upColor },
    { label: "&gt;5%", count: cleanCount(data.upHigh) ?? 0, color: upColor },
    { label: "2~5%", count: cleanCount(data.upMid) ?? 0, color: upColor },
    { label: "0~2%", count: cleanCount(data.upLow) ?? 0, color: upColor },
    { label: "平", count: cleanCount(data.flat) ?? 0, color: "#8a919e" },
    { label: "0~-2%", count: cleanCount(data.downLow) ?? 0, color: downColor },
    { label: "-2~-5%", count: cleanCount(data.downMid) ?? 0, color: downColor },
    { label: "&lt;-5%", count: cleanCount(data.downHigh) ?? 0, color: downColor },
    { label: "跌停", count: cleanCount(data.downLimit), color: downColor },
  ];

  const maxCount = Math.max(...bins.map((b) => b.count ?? 0), 1);
  const chartHeight = 110;
  const barWidth = 26;
  // 9 个 bin 若宽度不足，gap 会被算成负值，导致柱子向左回叠、坐标错乱。
  // 这里把 gap 钳到 >= 0：宁可柱子紧贴，也不允许出现反向间距。
  const gap = Math.max(0, (safeWidth - 20 - barWidth * bins.length) / (bins.length - 1));

  let barsSvg = "";
  for (let i = 0; i < bins.length; i++) {
    const b = bins[i]!;
    const barH = Math.max(Math.round(((b.count ?? 0) / maxCount) * (chartHeight - 30)), (b.count ?? 0) > 0 ? 3 : 1);
    const x = 10 + i * (barWidth + gap);
    const y = chartHeight - barH;

    barsSvg += `
      <g class="bar-group">
        <text x="${x + barWidth / 2}" y="${y - 4}" text-anchor="middle" font-size="10" fill="var(--vscode-foreground, #ccc)">${b.count === null ? "--" : b.count}</text>
        <rect x="${x}" y="${y}" width="${barWidth}" height="${barH}" rx="2" fill="${b.color}" opacity="0.9" />
        <text x="${x + barWidth / 2}" y="${chartHeight + 14}" text-anchor="middle" font-size="9" fill="var(--vscode-descriptionForeground, #888)">${b.label}</text>
      </g>
    `;
  }

  // 底部比例条计算
  const upTotal = cleanCount(data.upTotal) ?? 0;
  const downTotal = cleanCount(data.downTotal) ?? 0;
  const flatTotal = cleanCount(data.flat) ?? 0;
  const total = upTotal + downTotal + flatTotal;
  const upPct = total > 0 ? (upTotal / total) * 100 : 0;
  const flatPct = total > 0 ? (flatTotal / total) * 100 : 0;
  const downPct = total > 0 ? (downTotal / total) * 100 : 0;

  const barY = safeHeight - 25;
  const barW = Math.max(0, safeWidth - 20);

  const upW = Math.max(1, (upPct / 100) * barW);
  const flatW = (flatPct / 100) * barW;
  const downW = Math.max(1, (downPct / 100) * barW);

  return `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${safeWidth} ${safeHeight}" width="100%" height="100%" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
      ${barsSvg}
      <!-- 底部比例分布条 -->
      <g transform="translate(10, ${barY})">
        <rect x="0" y="0" width="${upW}" height="7" rx="3" fill="${upColor}" />
        ${flatW > 0 ? `<rect x="${upW + 2}" y="0" width="${Math.max(1, flatW - 4)}" height="7" rx="1" fill="#8a919e" />` : ""}
        <rect x="${upW + flatW}" y="0" width="${downW}" height="7" rx="3" fill="${downColor}" />
      </g>
      <text x="10" y="${safeHeight - 4}" font-size="11" font-weight="600" fill="${upColor}">上涨 ${upTotal} 只</text>
      <text x="${safeWidth - 10}" y="${safeHeight - 4}" text-anchor="end" font-size="11" font-weight="600" fill="${downColor}">${downTotal} 只 下跌</text>
    </svg>
  `.trim();
}

/**
 * 映射恐慌贪婪分级到中文与颜色
 */
export function getFearGreedMeta(score: number): { labelZh: string; labelEn: string; color: string } {
  if (!Number.isFinite(score)) {
    return { labelZh: "暂不可用", labelEn: "Unavailable", color: "#8a919e" };
  }
  if (score <= 25) {
    return { labelZh: "极度恐慌", labelEn: "Extreme Fear", color: "#eb445a" };
  } else if (score <= 45) {
    return { labelZh: "恐慌", labelEn: "Fear", color: "#ff8c00" };
  } else if (score <= 55) {
    return { labelZh: "中立", labelEn: "Neutral", color: "#e0ac00" };
  } else if (score <= 75) {
    return { labelZh: "贪婪", labelEn: "Greed", color: "#2dd36f" };
  } else {
    return { labelZh: "极度贪婪", labelEn: "Extreme Greed", color: "#10dc60" };
  }
}

/**
 * 生成类似 CoinMarketCap 的恐慌贪婪半圆仪表盘 SVG
 */
export function renderFearGreedGaugeSvg(data: FearGreedData, width: number = 240, height: number = 150): string {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 240;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 150;
  if (typeof data.score !== "number" || !Number.isFinite(data.score)) {
    return `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${safeWidth} ${safeHeight}" width="100%" height="100%" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
      <text x="${safeWidth / 2}" y="${safeHeight / 2}" text-anchor="middle" font-size="13" fill="var(--vscode-descriptionForeground, #888)">恐慌贪婪指数暂不可用</text>
    </svg>
  `.trim();
  }
  const score = Math.min(100, Math.max(0, data.score));
  const meta = getFearGreedMeta(score);

  // 180度半圆弧，从 -180° 到 0° (在 SVG 坐标系中从 180° 到 360°)
  const cx = safeWidth / 2;
  const cy = safeHeight - 25;
  const r = Math.min(cx - 25, cy - 20);

  // 指针角度：0 分对应 -180°，100 分对应 0°
  const angleDeg = -180 + (score / 100) * 180;
  const angleRad = (angleDeg * Math.PI) / 180;
  const needleLen = r - 12;
  const nx = cx + needleLen * Math.cos(angleRad);
  const ny = cy + needleLen * Math.sin(angleRad);

  return `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${safeWidth} ${safeHeight}" width="100%" height="100%" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
      <defs>
        <linearGradient id="gaugeGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#eb445a" />
          <stop offset="25%" stop-color="#ff8c00" />
          <stop offset="50%" stop-color="#e0ac00" />
          <stop offset="75%" stop-color="#2dd36f" />
          <stop offset="100%" stop-color="#10dc60" />
        </linearGradient>
      </defs>
      <!-- 刻度底弧 -->
      <path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}" fill="none" stroke="url(#gaugeGrad)" stroke-width="12" stroke-linecap="round" />
      <!-- 指针 -->
      <line x1="${cx}" y1="${cy}" x2="${nx}" y2="${ny}" stroke="${meta.color}" stroke-width="3" stroke-linecap="round" />
      <circle cx="${cx}" cy="${cy}" r="5" fill="${meta.color}" />
      <!-- 读数与分级 -->
      <text x="${cx}" y="${cy - 20}" text-anchor="middle" font-size="28" font-weight="bold" fill="${meta.color}">${score}</text>
      <text x="${cx}" y="${cy + 18}" text-anchor="middle" font-size="13" font-weight="600" fill="var(--vscode-foreground, #ccc)">${meta.labelZh} (${meta.labelEn})</text>
    </svg>
  `.trim();
}
