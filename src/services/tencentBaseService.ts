// src/services/tencentBaseService.ts
import type { MarketItem } from "../types";
import { smartNetworkGet } from "./network.ts";
import { logger, describeForLog, describeListForLog } from "../utils/logger.ts";
import { chunkArray } from "../utils/array.ts";
import { decodeGbk } from "../utils/encoding.ts";

/**
 * 腾讯报文「字段不足」守卫的最小字段数（三个腾讯服务共用的**单一真相源**）。
 *
 * 它同时是「守卫内下标」与「守卫外下标」的分界线：各服务 `F` 字段表里任何
 * **≥ 本值**的下标（A股的 37/38/39/43/44/45/46/47/48/49/51，港美股的 37），
 * 上游少发字段时取到的是 `undefined`，读取**必须**走 `parseOptionalFloat`，
 * 禁止 `parseFloat(...) || 0` 把「未供数」伪装成「数值为 0」（AGENTS.md §5.5）。
 * 三个服务原本各写一份内联字面量，正是这类脱节长期无人发现的原因。
 */
export const MIN_TENCENT_FIELDS = 35;

/**
 * 腾讯报文可选浮点字段的**唯一**解析出口（AGENTS.md §5.5）。
 *
 * 空串、`"-"`、`"-1"` 占位、非有限数值以及**下标越界拿到的 `undefined`** 一律返回 `undefined`。
 * 产品口径是「上游未供数」与「数值为 0」是两件事：用 `parseFloat(...) || 0` 兜底会让卡片把
 * 「没有这个字段」渲染成「该数值为 0」，且不抛错、不告警，属最难发现的一类静默失真。
 * 因此凡读取 `f.length < 35` 守卫**覆盖范围之外**的字段下标，必须走本函数，不得就地 `|| 0`。
 */
export function parseOptionalFloat(val: string | undefined): number | undefined {
  if (!val || val === "-" || val === "-1") {
    return undefined;
  }
  const n = parseFloat(val);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 腾讯行情通用基类 (TencentBaseService)
 * 统一承载腾讯股票/指数 API (qt.gtimg.cn) 的通用分批调度、GBK解码、网络容错与三角数学自洽自愈逻辑。
 * 各子类仅需提供板块特定的字段映射与代码归一化规则。
 */
export abstract class TencentBaseService {
  protected readonly CHUNK_SIZE = 40;
  protected readonly BATCH_RETRY_DELAY_MS = 300;
  protected readonly FAILOVER_THRESHOLD = 2;
  protected readonly FAILOVER_DURATION_MS = 60_000;

  private consecutivePrimaryFailures = 0;
  private failoverUntilMs = 0;

  public abstract readonly serviceName: string;
  public abstract readonly currency: NonNullable<MarketItem["currency"]>;
  public abstract readonly assetType: MarketItem["type"];

  /**
   * 规范化标的代码（如补足前缀、补前导0等）
   */
  public abstract normalizeCode(raw: string): string;

  /**
   * 解析上游返回的 GBK 报文文本
   */
  public abstract parseResponse(text: string): MarketItem[];

  /**
   * 将腾讯格式代码映射为新浪备用源格式（返回 null 表示该子类暂不启用备用源）
   */
  protected toSinaCode(_tencentCode: string): string | null {
    return null;
  }

  /**
   * 解析新浪备用源返回的 GBK 报文文本
   */
  protected parseSinaResponse(_text: string): MarketItem[] {
    return [];
  }

  /**
   * 批量抓取标的最新行情
   */
  public async fetchQuotes(
    codes: string[],
    options: { mode: "proxy" | "direct"; proxyUrl?: string } = { mode: "direct" }
  ): Promise<MarketItem[]> {
    const { quotes } = await this.fetchQuotesWithResult(codes, options);
    return quotes;
  }

  /**
   * 批量抓取标的最新行情并附带通道错误标记（供调度器感知局部行情源故障）
   */
  public async fetchQuotesWithResult(
    codes: string[],
    options: { mode: "proxy" | "direct"; proxyUrl?: string } = { mode: "direct" }
  ): Promise<{ quotes: MarketItem[]; hadError: boolean }> {
    if (!codes.length) {
      return { quotes: [], hadError: false };
    }

    const normalizedCodes = codes.map((c) => this.normalizeCode(c));
    const chunks = chunkArray(normalizedCodes, this.CHUNK_SIZE);

    const chunkResults = await Promise.all(chunks.map((batch) => this.fetchBatchWithStatus(batch, options)));
    return {
      quotes: chunkResults.flatMap((r) => r.items),
      hadError: chunkResults.some((r) => r.hadError),
    };
  }

  /**
   * 单批次网络拉取与解码（兼容原有保护方法签名）
   */
  protected async fetchBatch(
    batch: string[],
    options: { mode: "proxy" | "direct"; proxyUrl?: string }
  ): Promise<MarketItem[]> {
    const { items } = await this.fetchBatchWithStatus(batch, options);
    return items;
  }

  /**
   * 单批次网络拉取与解码（含 1 次短退避重试、连续故障切新浪备用源 Failover 与错误状态返回）
   */
  private async fetchBatchWithStatus(
    batch: string[],
    options: { mode: "proxy" | "direct"; proxyUrl?: string }
  ): Promise<{ items: MarketItem[]; hadError: boolean }> {
    if (!batch.length) {
      return { items: [], hadError: false };
    }

    // 处于备用源熔断窗口内时，直接走新浪备用源，减少主源超时等待
    if (Date.now() < this.failoverUntilMs && this.hasSinaFallback(batch)) {
      return this.fetchSinaBatchWithStatus(batch, options);
    }

    const url = `https://qt.gtimg.cn/q=${batch.join(",")}`;

    let responseData: ArrayBuffer | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await smartNetworkGet<ArrayBuffer>(url, options, {
          responseType: "arraybuffer",
          timeout: 5000,
        });
        responseData = response.data;
        break;
      } catch (err) {
        if (attempt === 0) {
          logger.warn(`[${this.serviceName}] fetchBatch 首次失败，${this.BATCH_RETRY_DELAY_MS}ms 后重试`);
          await new Promise((resolve) => setTimeout(resolve, this.BATCH_RETRY_DELAY_MS));
          continue;
        }
        logger.error(`[${this.serviceName}] fetchBatch error (after retry):`, err);
        return this.handlePrimaryFailure(batch, options);
      }
    }

    if (responseData === undefined) {
      return this.handlePrimaryFailure(batch, options);
    }

    try {
      const text = decodeGbk(responseData);
      const items = this.parseResponse(text);
      this.consecutivePrimaryFailures = 0;
      this.failoverUntilMs = 0;
      return { items, hadError: false };
    } catch (err) {
      // 解析失败 ≠ 主源网络故障：报文已成功取回，只是字段/编码异常，说明腾讯主源是通的。
      // 若把解析异常也走 handlePrimaryFailure，会错误累积连续失败计数，把「腾讯正常返回但偶发坏包」
      // 误判成「主源不可达」并切到新浪备用源，反而丢弃了可用的主源数据。
      // 这里只按「本批次失败」上报，不推进 failover 计数，也不触发备用源熔断。
      logger.error(`[${this.serviceName}] fetchBatch parse error:`, err);
      return { items: [], hadError: true };
    }
  }

  private hasSinaFallback(batch: string[]): boolean {
    return batch.some((code) => this.toSinaCode(code) !== null);
  }

  private async handlePrimaryFailure(
    batch: string[],
    options: { mode: "proxy" | "direct"; proxyUrl?: string }
  ): Promise<{ items: MarketItem[]; hadError: boolean }> {
    this.consecutivePrimaryFailures++;
    if (this.consecutivePrimaryFailures >= this.FAILOVER_THRESHOLD && this.hasSinaFallback(batch)) {
      this.failoverUntilMs = Date.now() + this.FAILOVER_DURATION_MS;
      logger.warn(
        `[${this.serviceName}] 腾讯主源连续失败 ${this.consecutivePrimaryFailures} 次，切换新浪备用源 (${this.FAILOVER_DURATION_MS / 1000}s)`
      );
      return this.fetchSinaBatchWithStatus(batch, options);
    }
    return { items: [], hadError: true };
  }

  private async fetchSinaBatchWithStatus(
    batch: string[],
    options: { mode: "proxy" | "direct"; proxyUrl?: string }
  ): Promise<{ items: MarketItem[]; hadError: boolean }> {
    const sinaCodes = batch
      .map((c) => this.toSinaCode(c))
      .filter((c): c is string => Boolean(c));
    if (sinaCodes.length === 0) {
      return { items: [], hadError: true };
    }

    // 备用源无法映射的代码本轮必然无报价。若仍上报 hadError: false，调度器与板块故障计数会把
    // 「部分标的静默缺失」当成整轮成功，用户既看不到报价也收不到通道异常提示。
    const unmapped = batch.filter((c) => this.toSinaCode(c) === null);
    if (unmapped.length > 0) {
      logger.warn(
        `[${this.serviceName}] 新浪备用源无法映射 ${describeListForLog(unmapped)}，这些标的本轮无报价`
      );
    }

    const url = `https://hq.sinajs.cn/list=${sinaCodes.join(",")}`;
    try {
      const response = await smartNetworkGet<ArrayBuffer>(url, options, {
        responseType: "arraybuffer",
        timeout: 5000,
        headers: {
          Referer: "https://finance.sina.com.cn/",
        },
      });
      const text = decodeGbk(response.data);
      const items = this.parseSinaResponse(text);
      if (items.length === 0) {
        return { items: [], hadError: true };
      }
      return { items, hadError: unmapped.length > 0 };
    } catch (err) {
      logger.error(`[${this.serviceName}] Sina fallback fetch error:`, err);
      return { items: [], hadError: true };
    }
  }

  /**
   * 三角数学自洽校验与容错自愈：
   * 防止上游字段插入位移或偶发空值导致静默错值 (现价 - 昨收 = 涨跌额)
   */
  protected selfHealChange(
    price: number,
    prevClose: number,
    changeAmt: number,
    changePct: number,
    fullCode: string
  ): { changeAmt: number; changePct: number } {
    if (price > 0 && prevClose > 0) {
      const expectedAmt = price - prevClose;
      const expectedPct = (expectedAmt / prevClose) * 100;
      const amtDiff = Math.abs(changeAmt - expectedAmt);
      const pctDiff = Math.abs(changePct - expectedPct);

      // 区分"真实 0 (平盘日)"与"字段缺失/NaN"：
      // 平盘时 changeAmt 与 changePct 均为 0 且 expectedAmt 也为 0，属于合法行情，不误入自愈分支
      const isAmtMissing = changeAmt === undefined || Number.isNaN(changeAmt) || !Number.isFinite(changeAmt);
      const isPctMissing = changePct === undefined || Number.isNaN(changePct) || !Number.isFinite(changePct);
      const isAmtDiscrepancy =
        amtDiff > 0.08 && (Math.abs(expectedAmt) > 0 ? amtDiff / Math.abs(expectedAmt) > 0.15 : amtDiff > 0.08);
      const isPctDiscrepancy = pctDiff > 1.5;

      const isAmtBroken = isAmtMissing || isAmtDiscrepancy;
      const isPctBroken = isPctMissing || isPctDiscrepancy;

      if (isAmtBroken || isPctBroken) {
        if (changeAmt !== 0 || changePct !== 0) {
          logger.warn(
            `[${this.serviceName}] 标的 ${describeForLog(fullCode)} 报文涨跌字段与价格不自洽，已按价格自愈重算`
          );
        }
        return {
          changeAmt: Number(expectedAmt.toFixed(price < 1 ? 4 : 2)),
          changePct: Number(expectedPct.toFixed(2)),
        };
      }
    }

    // prevClose 缺失（0 / NaN）时无法由价格反推涨跌，上游又可能压根没给涨跌字段：
    // A 股报文解析就固定传入 Number.NaN。若把 NaN 原样返回，它会一路穿过缓存落盘变成 null，
    // UI 侧对 null.toFixed() 直接抛 TypeError，打断整条列表渲染（§5.5 不得让缺失值伪装成真实零值
    // 的例外情形：此处缺失的是「涨跌」，中性 0 不会伪造出错误的涨跌方向，且是唯一能安全渲染的值）。
    if (!Number.isFinite(changeAmt) || !Number.isFinite(changePct)) {
      logger.warn(
        `[${this.serviceName}] 标的 ${describeForLog(fullCode)} 缺少昨收/涨跌字段，涨跌已收敛为 0 以避免 NaN 污染下游`
      );
      return {
        changeAmt: Number.isFinite(changeAmt) ? changeAmt : 0,
        changePct: Number.isFinite(changePct) ? changePct : 0,
      };
    }
    return { changeAmt, changePct };
  }
}
