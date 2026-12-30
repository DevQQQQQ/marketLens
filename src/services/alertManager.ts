// src/services/alertManager.ts
import * as vscode from "vscode";
import type { MarketItem, MarketLensConfig, PriceAlertItem } from "../types/index.ts";
import { isSameSymbol, normalizeSymbolKey } from "../utils/symbolIdentity.ts";
import { isDisplayMasked } from "../utils/maskState.ts";
import { emitStatusMessage } from "../utils/feedback.ts";
import { logger } from "../utils/logger.ts";
import { readConfig } from "../utils/config.ts";
import { isItemMarketClosed } from "../utils/marketClosed.ts";

/**
 * 告警领域对状态栏的最小能力要求。领域层只声明「需要什么」，不依赖 `ui/statusBar` 的具体实现，
 * 避免 services → ui 的反向依赖让告警逻辑无法脱离 StatusBar 独立测试或复用。
 */
export interface AlertStatusBarPort {
  isBossKeyActive(): boolean;
  flashAlert(text: string, durationMs: number): void;
}

/** 默认预警冷却时间（分钟） */
export const DEFAULT_ALERT_COOLDOWN_MINUTES = 15;

/**
 * 解析自动冷却分钟数：显式 `0` 表示「关闭冷却」，非法/缺失回落默认值。
 * 评估链路与通知/手动静音链路必须共用本出口，禁止再用 `|| 15` 把 0 当假值吞掉（P3-2）。
 */
export function resolveAlertCooldownMinutes(config: Partial<MarketLensConfig>): number {
  const raw = config.alertCooldownMinutes;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : DEFAULT_ALERT_COOLDOWN_MINUTES;
}

/**
 * 通知浮窗「静音 X 分钟」按钮使用的手动静音时长：
 * 自动冷却设为 0（关闭冷却）时手动静音仍回退默认 15 分钟，避免出现「静音 0 分钟」的无效按钮。
 */
function resolveManualMuteMinutes(config: Partial<MarketLensConfig>): number {
  const minutes = resolveAlertCooldownMinutes(config);
  return minutes > 0 ? minutes : DEFAULT_ALERT_COOLDOWN_MINUTES;
}
export const GLOBAL_STATE_TODAY_ALERTS_KEY = "marketlens.todayAlerts.v1";
const MAX_TODAY_ALERT_HISTORY = 100;

export interface AlertHistoryEntry {
  timestamp: number;
  symbol: string;
  name: string;
  type: AlertTriggerEvent["type"];
  currentValue: number;
  thresholdValue: number;
  currency?: string | undefined;
}

/**
 * 格式化单条今日预警历史记录（供 QuickPick 命令与侧边栏视图共用，避免口径分叉）。
 */
export function formatAlertHistoryEntry(e: AlertHistoryEntry): {
  timeStr: string;
  typeLabel: string;
  valText: string;
} {
  const timeStr = new Date(e.timestamp).toLocaleTimeString("zh-CN", { hour12: false });
  const typeLabel =
    e.type === "above" ? "突破上限" :
    e.type === "below" ? "跌破下限" :
    e.type === "limitUp" ? "涨停封板" :
    e.type === "limitUpBroken" ? "涨停打开" :
    e.type === "rapidMove" ? ((Number.isFinite(e.currentValue) ? e.currentValue : 0) >= 0 ? "短时急拉" : "短时跳水") :
    "剧烈波动";
  const currentValue = Number.isFinite(e.currentValue) ? e.currentValue : 0;
  const thresholdValue = Number.isFinite(e.thresholdValue) ? e.thresholdValue : 0;
  const valText =
    e.type === "changePercent" || e.type === "rapidMove"
      ? `${currentValue >= 0 ? "+" : ""}${currentValue.toFixed(2)}% (阈值 ±${thresholdValue}%)`
      : `${currentValue}${e.currency ? ` ${e.currency}` : ""} (阈值 ${thresholdValue})`;
  return { timeStr, typeLabel, valText };
}

function readConfigFallback(): Partial<MarketLensConfig> {
  try {
    return readConfig();
  } catch {
    return {
      alerts: {},
      alertNotificationMode: "notification",
      alertCooldownMinutes: DEFAULT_ALERT_COOLDOWN_MINUTES,
      autoVolatilityAlert: true,
    };
  }
}

export interface AlertTriggerEvent {
  symbolKey: string;
  item: MarketItem;
  rule: PriceAlertItem;
  type: "above" | "below" | "changePercent" | "rapidMove" | "limitUp" | "limitUpBroken";
  currentValue: number;
  thresholdValue: number;
}

export class AlertManager {
  private readonly cooldownMap = new Map<string, number>();
  // 盘中短时急拉/跳水采样队列（保留 5 分钟内历史价格）
  private readonly priceHistory = new Map<string, Array<{ price: number; timestamp: number }>>();
  // 时钟回拨兜底：5 分钟窗口按 1s 轮询约 300 样本，硬上限防止任何异常场景下无界增长
  private readonly MAX_PRICE_HISTORY_SAMPLES = 600;
  // A 股涨停封板状态记录：值为封板当日的 Asia/Shanghai 日期串，跨日自动失效，避免昨日封板残留误报今日炸板
  private readonly limitUpState = new Map<string, string>();
  // 构造参数可缺省（无状态栏场景），存入的真是 `undefined` 而非「键不存在」
  private readonly statusBar: AlertStatusBarPort | undefined;
  private readonly globalState: vscode.Memento | undefined;
  private todayAlertDate = "";
  private todayAlertHistory: AlertHistoryEntry[] = [];
  public onHistoryChangeCallback?: () => void;

  constructor(statusBar?: AlertStatusBarPort, globalState?: vscode.Memento) {
    this.statusBar = statusBar;
    this.globalState = globalState;
    this.restoreTodayHistory();
  }

  private getShanghaiDateStr(ts: number = Date.now()): string {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(ts);
  }

  private restoreTodayHistory(): void {
    const today = this.getShanghaiDateStr();
    this.todayAlertDate = today;
    if (!this.globalState) return;
    try {
      const saved = this.globalState.get<{ date?: string; entries?: AlertHistoryEntry[] }>(GLOBAL_STATE_TODAY_ALERTS_KEY);
      if (saved && saved.date === today && Array.isArray(saved.entries)) {
        const types = new Set(["above", "below", "changePercent", "rapidMove", "limitUp", "limitUpBroken"]);
        this.todayAlertHistory = saved.entries.filter((e) =>
          e && typeof e === "object" &&
          typeof e.timestamp === "number" && Number.isFinite(e.timestamp) &&
          typeof e.symbol === "string" && e.symbol.length > 0 && e.symbol.length <= 128 &&
          typeof e.name === "string" && types.has(e.type) &&
          typeof e.currentValue === "number" && Number.isFinite(e.currentValue) &&
          typeof e.thresholdValue === "number" && Number.isFinite(e.thresholdValue)
        ).slice(-MAX_TODAY_ALERT_HISTORY);
      }
    } catch (err) {
      logger.warn("[AlertManager] 恢复今日预警记录失败", err);
    }
  }

  private appendTodayHistory(events: AlertTriggerEvent[], now: number): void {
    const today = this.getShanghaiDateStr(now);
    if (this.todayAlertDate !== today) {
      this.todayAlertDate = today;
      this.todayAlertHistory = [];
    }
    for (const e of events) {
      this.todayAlertHistory.push({
        timestamp: now,
        symbol: e.item.symbol,
        name: e.item.name || e.item.symbol,
        type: e.type,
        currentValue: e.currentValue,
        thresholdValue: e.thresholdValue,
        currency: e.item.currency,
      });
    }
    if (this.todayAlertHistory.length > MAX_TODAY_ALERT_HISTORY) {
      this.todayAlertHistory = this.todayAlertHistory.slice(-MAX_TODAY_ALERT_HISTORY);
    }
    if (this.globalState) {
      void Promise.resolve(
        this.globalState.update(GLOBAL_STATE_TODAY_ALERTS_KEY, {
          date: today,
          entries: this.todayAlertHistory,
        })
      ).catch((err) => {
        logger.warn("[AlertManager] 持久化今日预警记录失败", err);
      });
    }
    if (events.length > 0) {
      this.onHistoryChangeCallback?.();
    }
  }

  /** 获取今日触发的预警记录（按时间倒序，跨日自动清空） */
  public getTodayAlertHistory(now: number = Date.now()): AlertHistoryEntry[] {
    const today = this.getShanghaiDateStr(now);
    if (this.todayAlertDate !== today) {
      this.todayAlertDate = today;
      this.todayAlertHistory = [];
    }
    return [...this.todayAlertHistory].reverse();
  }

  /**
   * 手动对指定标的加设静音冷却。
   *
   * 存储口径唯一：值恒为**绝对到期时刻**。读取端一律用 `now >= expiry` 判定，
   * 不得改回「上次触发时刻」语义——两套口径混用会让静音实际时长变成配置值的两倍（§5.5）。
   */
  public mute(symbolKey: string, minutes: number = DEFAULT_ALERT_COOLDOWN_MINUTES): void {
    const normKey = normalizeSymbolKey(symbolKey) || symbolKey.toLowerCase();
    const expiry = Date.now() + minutes * 60 * 1000;
    this.cooldownMap.set(`${normKey}:above`, expiry);
    this.cooldownMap.set(`${normKey}:below`, expiry);
    this.cooldownMap.set(`${normKey}:changePercent`, expiry);
    this.cooldownMap.set(`${normKey}:rapidMove`, expiry);
    this.cooldownMap.set(`${normKey}:limitUp`, expiry);
    this.cooldownMap.set(`${normKey}:limitUpBroken`, expiry);
  }

  /** 只读探针：当前是否仍处于静音冷却期内（供回归用例观测到期自清理链路） */
  public isMuted(
    symbolKey: string,
    minutesSuffix: "above" | "below" | "changePercent" | "rapidMove" | "limitUp" | "limitUpBroken" = "above"
  ): boolean {
    const normKey = normalizeSymbolKey(symbolKey) || symbolKey.toLowerCase();
    const expiry = this.cooldownMap.get(`${normKey}:${minutesSuffix}`);
    return expiry !== undefined && Date.now() < expiry;
  }

  /**
   * 清空所有冷却记录（供测试和重置使用）
   */
  public resetCooldown(): void {
    this.cooldownMap.clear();
    this.priceHistory.clear();
    this.limitUpState.clear();
  }

  /**
   * 修剪滑动窗口：超 5 分钟的陈旧样本与「未来时间戳」样本（时钟回拨后旧样本相对新 now 成为未来）
   * 一律丢弃，否则回拨期间差值恒负、永不修剪，队列随轮询无界增长且急拉判定长期失效。
   */
  private prunePriceHistory(history: Array<{ price: number; timestamp: number }>, now: number): void {
    while (
      history.length > 0 &&
      (now - history[0]!.timestamp > 5 * 60 * 1000 || history[0]!.timestamp > now)
    ) {
      history.shift();
    }
    if (history.length > this.MAX_PRICE_HISTORY_SAMPLES) {
      history.splice(0, history.length - this.MAX_PRICE_HISTORY_SAMPLES);
    }
  }

  /**
   * 检查指定标的的某类预警是否已过冷却期；若已过则写入新冷却到期时刻并返回 true。
   * 同时核查 matchedKey 与规范化身份键（normSym / normId），避免历史无前缀规则键与
   * mute(item.symbol) 写入的规范化键口径不一致导致静音失效。
   */
  private tryConsumeCooldown(
    stateKey: string,
    kind: AlertTriggerEvent["type"],
    now: number,
    cooldownMs: number
  ): boolean {
    const expiry = this.cooldownMap.get(`${stateKey}:${kind}`) || 0;
    if (now < expiry) return false;
    this.cooldownMap.set(`${stateKey}:${kind}`, now + cooldownMs);
    return true;
  }

  private pruneExpiredState(now: number, activeKeys?: Set<string>): void {
    for (const [key, expiry] of this.cooldownMap) {
      if (now >= expiry) this.cooldownMap.delete(key);
    }
    for (const [key, history] of this.priceHistory) {
      this.prunePriceHistory(history, now);
      if (history.length === 0) this.priceHistory.delete(key);
    }
    const today = this.getShanghaiDateStr(now);
    for (const [key, date] of this.limitUpState) {
      if (date !== today || (activeKeys && !activeKeys.has(key))) this.limitUpState.delete(key);
    }
    if (this.todayAlertDate !== today) {
      this.todayAlertDate = today;
      this.todayAlertHistory = [];
    }
  }

  /**
   * 在行情拉取完成后，由调度器调用进行纯内存预警评估
   */
  public checkQuotes(quotes: MarketItem[], customConfig?: Partial<MarketLensConfig>): AlertTriggerEvent[] {
    if (!quotes || quotes.length === 0) {
      this.pruneExpiredState(Date.now());
      return [];
    }

    const config = customConfig || readConfigFallback();
    const alerts = config.alerts || {};
    const autoVolatilityAlert = config.autoVolatilityAlert !== false;
    if (Object.keys(alerts).length === 0 && !autoVolatilityAlert) {
      return [];
    }

    // 任一脱敏态不评估：不消费冷却、不写历史，退出脱敏后仍能报
    if (isDisplayMasked(this.statusBar?.isBossKeyActive() ?? false, config.maskMode ?? false)) {
      return [];
    }

    // 用户显式设 0 表示「关闭冷却」：`||` 会把 0 当成假值静默回落默认 15 分钟，必须用显式数值判定（P3-2）
    const cooldownMinutes = resolveAlertCooldownMinutes(config);
    const cooldownMs = cooldownMinutes * 60 * 1000;
    const now = Date.now();
    const nowDate = new Date(now);
    const aShareToday = this.getShanghaiDateStr(now);
    const triggeredEvents: AlertTriggerEvent[] = [];

    for (const q of quotes) {
      if (!q || !q.symbol) continue;
      // 休市/收盘后行情为陈旧收盘价：不触发预警，也不改冷却、价格样本与涨停跟踪状态。
      // 口径沿用项目共享休市判定（A 股/港股/美股按各自交易时段，7×24 市场恒不休市）。
      if (isItemMarketClosed(q, "", nowDate)) continue;

      const normSym = normalizeSymbolKey(q.symbol);
      const normId = q.id ? normalizeSymbolKey(q.id) : undefined;
      const stateKey = normSym || normId || q.symbol.toLowerCase();
      let explicitRule: PriceAlertItem | undefined;
      for (const [key, candidate] of Object.entries(alerts)) {
        if (isSameSymbol(key, stateKey) || (candidate?.symbol && isSameSymbol(candidate.symbol, stateKey))) {
          explicitRule = candidate;
          break;
        }
      }
      const explicitEnabled = Boolean(explicitRule && explicitRule.enabled !== false);
      if (!explicitEnabled && !autoVolatilityAlert) continue;
      const matchedKey = stateKey;
      const rule: PriceAlertItem = explicitEnabled && explicitRule ? explicitRule : { symbol: q.symbol, enabled: true };

      // 1. 检查突破上限（仅显式配置规则）
      if (explicitEnabled && rule.above !== undefined && Number.isFinite(rule.above) && q.price > 0 && q.price >= rule.above) {
        if (this.tryConsumeCooldown(matchedKey, "above", now, cooldownMs)) {
          triggeredEvents.push({
            symbolKey: matchedKey,
            item: q,
            rule,
            type: "above",
            currentValue: q.price,
            thresholdValue: rule.above,
          });
        }
      }

      // 2. 检查跌破下限（仅显式配置规则）
      if (explicitEnabled && rule.below !== undefined && Number.isFinite(rule.below) && q.price > 0 && q.price <= rule.below) {
        if (this.tryConsumeCooldown(matchedKey, "below", now, cooldownMs)) {
          triggeredEvents.push({
            symbolKey: matchedKey,
            item: q,
            rule,
            type: "below",
            currentValue: q.price,
            thresholdValue: rule.below,
          });
        }
      }

      // 3. 检查单日剧烈涨跌幅绝对值突破（仅显式配置规则）
      if (
        explicitEnabled &&
        rule.changePercent !== undefined &&
        Number.isFinite(rule.changePercent) &&
        rule.changePercent > 0 &&
        Math.abs(q.changePercent) >= rule.changePercent
      ) {
        if (this.tryConsumeCooldown(matchedKey, "changePercent", now, cooldownMs)) {
          triggeredEvents.push({
            symbolKey: matchedKey,
            item: q,
            rule,
            type: "changePercent",
            currentValue: q.changePercent,
            thresholdValue: rule.changePercent,
          });
        }
      }

      // 4. A 股封板与炸板异动监控
      if (autoVolatilityAlert && q.type === "A_SHARE" && typeof q.limitUp === "number" && q.limitUp > 0 && q.price > 0) {
        const isLimitUpNow = q.price >= q.limitUp - 0.001;
        const wasLimitUp = this.limitUpState.get(matchedKey) === aShareToday;

        // 4.1 触发封板提醒
        if (isLimitUpNow && !wasLimitUp) {
          this.limitUpState.set(matchedKey, aShareToday);
          if (this.tryConsumeCooldown(matchedKey, "limitUp", now, cooldownMs)) {
            triggeredEvents.push({
              symbolKey: matchedKey,
              item: q,
              rule,
              type: "limitUp",
              currentValue: q.price,
              thresholdValue: q.limitUp,
            });
          }
        }
        // 4.2 触发炸板（涨停打开）提醒并释放封板状态
        else if (!isLimitUpNow && wasLimitUp) {
          this.limitUpState.delete(matchedKey);
          if (this.tryConsumeCooldown(matchedKey, "limitUpBroken", now, cooldownMs)) {
            triggeredEvents.push({
              symbolKey: matchedKey,
              item: q,
              rule,
              type: "limitUpBroken",
              currentValue: q.price,
              thresholdValue: q.limitUp,
            });
          }
        }
      }

      // 5. 盘中短时快速急拉/跳水与 DEX 5m 突变异动
      // 显式配置 rule.rapidMove 时尊重用户设定值（不再被 5.0 下限吞噬）；
      // 未配置时，DEX 链上代币默认 ±10.0%，股票/主流加密币默认 ±3.0%。
      const isDexToken = q.type === "BSC_TOKEN" || q.type === "ALPHA_TOKEN";
      const defaultRapidThreshold = isDexToken ? 10.0 : 3.0;
      const explicitRapid = explicitEnabled && rule.rapidMove !== undefined && Number.isFinite(rule.rapidMove) && rule.rapidMove > 0
        ? rule.rapidMove : undefined;
      const rapidThreshold = explicitRapid ?? defaultRapidThreshold;
      const rapidEnabled = explicitRapid !== undefined || autoVolatilityAlert;

      // 5.1 DEX 链上代币 5m 突变直接利用原生指标（与滑动窗口解耦；同轮双触发由同一 rapidMove 冷却键合并）
      const m5 = q.type === "BSC_TOKEN" || q.type === "ALPHA_TOKEN" ? q.priceChangeMulti?.m5 : undefined;
      if (
        rapidEnabled &&
        m5 !== undefined &&
        Number.isFinite(m5) &&
        Math.abs(m5) >= rapidThreshold
      ) {
        if (this.tryConsumeCooldown(matchedKey, "rapidMove", now, cooldownMs)) {
          triggeredEvents.push({
            symbolKey: matchedKey,
            item: q,
            rule,
            type: "rapidMove",
            currentValue: m5,
            thresholdValue: rapidThreshold,
          });
        }
      }
      // 5.2 股票/加密币通用滑动窗口（3~5分钟）急拉跳水计算
      if (q.price > 0) {
        let history = this.priceHistory.get(matchedKey);
        if (!history) {
          history = [];
          this.priceHistory.set(matchedKey, history);
        }
        history.push({ price: q.price, timestamp: now });
        this.prunePriceHistory(history, now);

        // 仅在拥有至少 1 分钟以前的对比基准点时才计算急拉/跳水，避免刚添加自选时误触
        const basePoint = history[0];
        if (basePoint && now - basePoint.timestamp >= 60 * 1000 && basePoint.price > 0) {
          const deltaPct = ((q.price - basePoint.price) / basePoint.price) * 100;
          if (rapidEnabled && Math.abs(deltaPct) >= rapidThreshold) {
            if (this.tryConsumeCooldown(matchedKey, "rapidMove", now, cooldownMs)) {
              triggeredEvents.push({
                symbolKey: matchedKey,
                item: q,
                rule,
                type: "rapidMove",
                currentValue: deltaPct,
                thresholdValue: rapidThreshold,
              });
            }
          }
        }
      }
    }

    const activeKeys = new Set<string>();
    for (const q of quotes) {
      if (q?.symbol) activeKeys.add(normalizeSymbolKey(q.symbol) || q.symbol.toLowerCase());
    }
    this.pruneExpiredState(now, activeKeys);

    // 记录今日触发历史（供“查看今日预警记录”回溯）
    if (triggeredEvents.length > 0) {
      this.appendTodayHistory(triggeredEvents, now);
    }

    // 分发触发通知：单条直接推送，多条执行防风暴合并汇总 (T1-1)
    if (triggeredEvents.length === 1) {
      this.dispatchAlert(triggeredEvents[0]!, config);
    } else if (triggeredEvents.length > 1) {
      this.dispatchBatchAlert(triggeredEvents, config);
    }

    return triggeredEvents;
  }

  /**
   * 批量预警风暴合并分发 (T1-1)
   * 当短时间内多只标的同时突破阈值时，合并为单条弹窗，避免系统通知轰炸
   */
  private dispatchBatchAlert(events: AlertTriggerEvent[], config: Partial<MarketLensConfig>): void {
    const masked = isDisplayMasked(this.statusBar?.isBossKeyActive() ?? false, config.maskMode ?? false);
    const mode = config.alertNotificationMode || "notification";
    const cooldownMins = resolveManualMuteMinutes(config);

    const summaryParts = events.map((e) => {
      const name = masked ? "****" : (e.item.name || e.item.symbol);
      const tag =
        e.type === "above" ? "突破上限" :
        e.type === "below" ? "跌破下限" :
        e.type === "limitUp" ? "涨停封板" :
        e.type === "limitUpBroken" ? "涨停打开" :
        e.type === "rapidMove" ? (e.currentValue >= 0 ? "短时急拉" : "短时跳水") :
        "剧烈波动";
      return `${name} (${tag})`;
    });

    // 同一标的可因多个事件（above/changePercent/rapidMove/limitUp）在同一轮叠加触发，
    // 事件数 ≠ 标的数，去重后才是真实的「只标的」口径（P3-3）
    const uniqueSymbolCount = new Set(events.map((e) => e.symbolKey)).size;

    const alertMessage = masked
      ? `🔔 [MarketLens 预警汇总] 本轮共有 ${uniqueSymbolCount} 只标的触发预警`
      : `🔔 [MarketLens 预警汇总] 本轮共有 ${uniqueSymbolCount} 只标的触发预警：${summaryParts.join("、")}`;

    const statusText = masked
      ? `$(bell) [批量预警] ${uniqueSymbolCount} 只标的`
      : `$(bell) [批量预警] ${uniqueSymbolCount} 只标的触发预警`;

    if (!masked && (mode === "statusBarOnly" || mode === "both") && this.statusBar) {
      this.statusBar.flashAlert(statusText, 15000);
    }

    if (!masked && (mode === "notification" || mode === "both")) {
      const detailsAction = "查看详情";
      const muteAllAction = `全部静音 ${cooldownMins} 分钟`;
      const settingsAction = "管理预警";

      const notifyFn = vscode.window?.showInformationMessage;
      if (typeof notifyFn === "function") {
        void Promise.resolve(notifyFn(alertMessage, detailsAction, muteAllAction, settingsAction))
          .then((action?: string) => {
            if (!action || this.isMaskedNow()) return;
            if (action === detailsAction) {
              this.showBatchAlertQuickPick(events);
            } else if (action === muteAllAction) {
              for (const e of events) {
                this.mute(e.symbolKey, cooldownMins);
              }
              if (!this.isMaskedNow()) {
                emitStatusMessage(`$(bell-slash) 已静音本轮 ${uniqueSymbolCount} 只标的预警 ${cooldownMins} 分钟`, 3000);
              }
            } else if (action === settingsAction) {
              void vscode.commands?.executeCommand("marketlens.openSettings");
            }
          })
          .catch((err) => {
            logger.warn("[AlertManager] 批量预警交互异常", err);
          });
      }
    }
  }

  /** 交互入口的即时脱敏判定：老板键取内存态，简洁展示模式取磁盘配置。 */
  private isMaskedNow(): boolean {
    return isDisplayMasked(this.statusBar?.isBossKeyActive() ?? false, readConfig().maskMode ?? false);
  }

  private showBatchAlertQuickPick(events: AlertTriggerEvent[]): void {
    // 通知是常驻的：用户可能在简洁展示模式开启之前点过「查看详情」，之后才开启打码再点击。
    // 因此这里必须重新判定，不能沿用发通知时的 masked 快照。
    if (this.isMaskedNow()) return;

    const pickItems = events.map((e) => {
      const typeLabel =
        e.type === "above" ? "突破上限" :
        e.type === "below" ? "跌破下限" :
        e.type === "limitUp" ? "涨停封板" :
        e.type === "limitUpBroken" ? "涨停打开" :
        e.type === "rapidMove" ? (e.currentValue >= 0 ? "短时急拉" : "短时跳水") :
        "剧烈波动";
      const icon =
        e.type === "above" || e.type === "limitUp" ? "$(arrow-up)" :
        e.type === "below" || e.type === "limitUpBroken" ? "$(warning)" :
        "$(pulse)";
      const label = `${icon} [${typeLabel}] ${e.item.name || e.item.symbol} (${e.item.symbol})`;
      const desc = e.type === "changePercent" || e.type === "rapidMove"
        ? `现变动: ${e.currentValue >= 0 ? "+" : ""}${e.currentValue.toFixed(2)}% · 设定阈值: ±${e.thresholdValue}%`
        : `现价: ${e.currentValue} · 设定阈值: ${e.thresholdValue}`;
      return {
        label,
        description: desc,
        event: e,
      };
    });

    void Promise.resolve(vscode.window?.showQuickPick(pickItems, {
      placeHolder: `本轮共有 ${events.length} 只标的触发预警（回车可前往管理预警）`,
    })).then((selected) => {
      if (selected && !this.isMaskedNow()) {
        void vscode.commands?.executeCommand("marketlens.openSettings");
      }
    }).catch(() => {
      // 宿主关闭竞态下 QuickPick 可能 reject：必须收敛，不得冒未处理 Promise（L-7）
    });
  }

  private dispatchAlert(evt: AlertTriggerEvent, config: Partial<MarketLensConfig>): void {
    // 老板键 + 简洁展示模式统一判定：只要任一处于激活/开启状态，预警 UI 就必须彻底脱敏，
    // 杜绝状态栏伪装文本被顶掉、以及右下角通知泄露真实价格/阈值。
    const masked = isDisplayMasked(this.statusBar?.isBossKeyActive() ?? false, config.maskMode ?? false);
    const displayName = masked ? "****" : (evt.item.name || evt.item.symbol);
    const displaySymbol = masked ? "**" : evt.item.symbol;
    const currency = !masked && evt.item.currency ? ` ${evt.item.currency}` : "";

    let alertMessage = "";
    let statusText = "";

    if (evt.type === "above") {
      const currentStr = masked ? "****" : String(evt.currentValue);
      const thresholdStr = masked ? "****" : String(evt.thresholdValue);
      alertMessage = `🔔 [MarketLens 预警] ${displayName} (${displaySymbol}) 现价已突破上限：${currentStr}${currency}（设定阈值 ≥ ${thresholdStr}）`;
      statusText = masked ? "$(bell) [突破预警]" : `$(bell) [突破预警] ${displayName} ${evt.currentValue}`;
    } else if (evt.type === "below") {
      const currentStr = masked ? "****" : String(evt.currentValue);
      const thresholdStr = masked ? "****" : String(evt.thresholdValue);
      alertMessage = `⚠️ [MarketLens 预警] ${displayName} (${displaySymbol}) 现价已跌破下限：${currentStr}${currency}（设定阈值 ≤ ${thresholdStr}）`;
      statusText = masked ? "$(warning) [跌破预警]" : `$(warning) [跌破预警] ${displayName} ${evt.currentValue}`;
    } else if (evt.type === "limitUp") {
      const currentStr = masked ? "****" : String(evt.currentValue);
      alertMessage = `🚀 [MarketLens 封板] ${displayName} (${displaySymbol}) 现价已封涨停板：${currentStr}${currency}！`;
      statusText = masked ? "$(arrow-up) [涨停封板]" : `$(arrow-up) [涨停封板] ${displayName} ${evt.currentValue}`;
    } else if (evt.type === "limitUpBroken") {
      const currentStr = masked ? "****" : String(evt.currentValue);
      alertMessage = `⚠️ [MarketLens 炸板] ${displayName} (${displaySymbol}) 涨停板打开！现价回落至 ${currentStr}${currency}，注意短线波动！`;
      statusText = masked ? "$(warning) [涨停打开]" : `$(warning) [涨停打开] ${displayName} ${evt.currentValue}`;
    } else if (evt.type === "rapidMove") {
      const sign = evt.currentValue >= 0 ? "+" : "";
      const direction = evt.currentValue >= 0 ? "急拉" : "跳水";
      const icon = evt.currentValue >= 0 ? "🚀" : "📉";
      const currentStr = masked ? "****" : `${sign}${evt.currentValue.toFixed(2)}%`;
      const thresholdStr = masked ? "****" : `±${evt.thresholdValue}%`;
      alertMessage = `${icon} [MarketLens ${direction}] ${displayName} (${displaySymbol}) 盘中短时快速${direction}达到 ${currentStr}（阈值 ${thresholdStr}）`;
      statusText = masked ? `$(pulse) [短时${direction}]` : `$(pulse) [短时${direction}] ${displayName} ${sign}${evt.currentValue.toFixed(2)}%`;
    } else {
      const sign = evt.currentValue >= 0 ? "+" : "";
      const currentStr = masked ? "****" : `${sign}${evt.currentValue.toFixed(2)}%`;
      const thresholdStr = masked ? "****" : `${evt.thresholdValue}%`;
      alertMessage = `⚡ [MarketLens 波动] ${displayName} (${displaySymbol}) 今日涨跌幅达到 ${currentStr}（阈值 ±${thresholdStr}）`;
      statusText = masked ? "$(pulse) [剧烈波动]" : `$(pulse) [剧烈波动] ${displayName} ${sign}${evt.currentValue.toFixed(2)}%`;
    }

    const mode = config.alertNotificationMode || "notification";

    // 状态栏静默提醒通道：脱敏态下禁止一切可能顶掉伪装文本的预警闪光
    if (!masked && (mode === "statusBarOnly" || mode === "both") && this.statusBar) {
      this.statusBar.flashAlert(statusText, 15000);
    }

    // 右下角轻量非模态浮窗通道：脱敏态下完全静音，严防摸鱼露馅
    if (!masked && (mode === "notification" || mode === "both")) {
      const muteMinutes = resolveManualMuteMinutes(config);
      const muteAction = `静音 ${muteMinutes} 分钟`;
      const historyAction = "今日记录";
      const settingsAction = "管理预警";
      const notifyFn = (evt.type === "below" || evt.type === "limitUpBroken")
        ? vscode.window?.showWarningMessage
        : vscode.window?.showInformationMessage;

      if (typeof notifyFn === "function") {
        // 通知浮窗是「尽力而为」的旁路：宿主在关闭窗口时可能 reject，而 `.then` 链不接住就会
        // 冒成未处理 Promise（§5.6 异步与生命周期）。预警本身已经落库，这里只需静默收敛。
        // VS Code 的 Thenable 没有 `.catch`，因此先转成原生 Promise 再挂收敛。
        void Promise.resolve(notifyFn(alertMessage, muteAction, historyAction, settingsAction))
          .then((action?: string) => {
            if (action === muteAction) {
              this.mute(evt.symbolKey, muteMinutes);
              if (!this.isMaskedNow()) {
                emitStatusMessage(`$(bell-slash) 已静音 ${displayName} 预警 ${muteMinutes} 分钟`, 3000);
              }
            } else if (action === historyAction && !this.isMaskedNow()) {
              void vscode.commands?.executeCommand("marketlens.showTodayAlerts");
            } else if (action === settingsAction) {
              void vscode.commands?.executeCommand("marketlens.openSettings");
            }
          })
          .catch((err) => {
            logger.warn("[AlertManager] 预警浮窗交互未完成（宿主关闭或通知 API 异常）", err);
          });
      }
    }
  }
}
