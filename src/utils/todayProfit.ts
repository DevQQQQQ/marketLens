// src/utils/todayProfit.ts

/** `deriveTodayProfit` 所需的最小行情字段集（MarketItem 与持仓条目均结构兼容） */
export interface TodayProfitSource {
  price: number;
  // 入参来自 MarketItem / HoldingItemQuote，四个来源都可能「上游未供数 = undefined」，
  // 这正是 deriveTodayProfit 的降级链要逐个判定的前提，契约必须如实允许 undefined。
  change?: number | undefined;
  open?: number | undefined;
  prevClose?: number | undefined;
  changePercent?: number | undefined;
}

/**
 * 今日盈亏反推的**唯一实现**（AGENTS.md §5.5）。
 *
 * 优先级：报文真实涨跌额 > 今开价差 > 昨收价差 > 由涨跌幅反推昨收。
 * 新增展示位需要该数值时必须调用本函数，禁止就地复制公式——
 * 侧边栏卡片、状态栏持仓条、持仓看板曾各写一份，任一处口径调整就会产生两套盈亏数字。
 */
export function deriveTodayProfit(source: TodayProfitSource, shares: number): number {
  if (source.change !== undefined && Number.isFinite(source.change)) {
    return source.change * shares;
  }
  if (source.open !== undefined && source.open > 0) {
    return (source.price - source.open) * shares;
  }
  if (source.prevClose !== undefined && source.prevClose > 0) {
    return (source.price - source.prevClose) * shares;
  }
  if (source.price > 0 && source.changePercent !== undefined && Number.isFinite(source.changePercent)) {
    const r = source.changePercent / 100;
    const prevPrice = r > -1 ? source.price / (1 + r) : source.price;
    return (source.price - prevPrice) * shares;
  }
  return 0;
}
