// src/services/tencentBaseService.ts
import type { MarketItem } from "../types";
import { smartNetworkGet } from "./network.ts";
import { logger, describeForLog, describeListForLog } from "../utils/logger.ts";
import { chunkArray } from "../utils/array.ts";
import { decodeGbk } from "../utils/encoding.ts";
import { DEFAULT_CONCURRENCY_LIMIT, mapWithConcurrency } from "../utils/concurrency.ts";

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

/** 429 的 `Retry-After` 退避上限：尊重上游限流提示，但不让单批次把整轮轮询拖到无界等待。 */
export const MAX_RETRY_AFTER_MS = 5_000;

/**
 * 严格全串数值解析：只接受完整十进制数（可带符号、小数与科学计数法）。
 *
 * `parseFloat` 是前缀解析，`"12abc"` 会被读成 12、十六进制/纯符号等脏值也可能漏过；
 * 行情字段一旦位移或混入文本，前缀解析会把错位字段伪装成可信价格。故核心与可选
 * 数值字段统一走本出口：空串、占位符、尾随垃圾、非有限值一律返回 `undefined`。
 */
export function parseStrictFloat(val: string | undefined): number | undefined {
  if (val === undefined) {
    return undefined;
  }
  const trimmed = val.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return undefined;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 腾讯报文可选浮点字段的**唯一**解析出口（AGENTS.md §5.5）。
 *
 * 空串、`"-"`、`-1` 占位（`-1` / `-1.0` / `-1.00` 等等值写法）、非有限数值以及
 * **下标越界拿到的 `undefined`** 一律返回 `undefined`。产品口径是「上游未供数」与
 * 「数值为 0」是两件事：用 `parseFloat(...) || 0` 兜底会让卡片把「没有这个字段」
 * 渲染成「该数值为 0」，且不抛错、不告警，属最难发现的一类静默失真。
 * 因此凡读取 `f.length < 35` 守卫**覆盖范围之外**的字段下标，必须走本函数，不得就地 `|| 0`。
 *
 * 注意：真实涨跌额恰为 -1 是合法行情，涨跌字段走 `parseStrictFloat`，不走本函数。
 */
export function parseOptionalFloat(val: string | undefined): number | undefined {
  const n = parseStrictFloat(val);
  if (n === undefined || n === -1) {
    return undefined;
  }
  return n;
}

/** 价格类字段（昨收/今开/最高/最低/均价等）：非有限或 ≤0 一律按「未供数」处理。 */
export function positiveOrUndefined(val: number | undefined): number | undefined {
  return val !== undefined && Number.isFinite(val) && val > 0 ? val : undefined;
}

/** 量/额/比率类字段：负数与非有限按「未供数」处理，真实 0（无成交）保留。 */
export function nonNegativeOrUndefined(val: number | undefined): number | undefined {
  return val !== undefined && Number.isFinite(val) && val >= 0 ? val : undefined;
}

type FetchOptions = { mode: "proxy" | "direct"; proxyUrl?: string };

/**
 * 单批次主源结果分类，供整轮记账使用：
 * - `full`：请求批次全部命中；
 * - `partial`：部分命中（保留已命中报价，但整轮不得当成功）；
 * - `zeroExplained`：0 命中且上游明确给出无报价原因（空报文行 / pv_none_match /
 *   价格 ≤0 的停牌式报文），属标的级无数据，不推进通道 failover；
 * - `zeroUnexplained`：HTTP 200 但 0 命中且无明确原因（空体/乱码/身份不符），
 *   属通道/数据失败，整轮无命中时推进 failover；
 * - `networkFailure` / `parseFailure`：请求失败 / 报文解析抛错。
 */
type PrimaryBatchState =
  | "full"
  | "partial"
  | "zeroExplained"
  | "zeroUnexplained"
  | "networkFailure"
  | "parseFailure";

interface PrimaryBatchOutcome {
  batch: string[];
  items: MarketItem[];
  hadError: boolean;
  state: PrimaryBatchState;
}

interface BatchResult {
  items: MarketItem[];
  hadError: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 从网络层异常中提取 HTTP 状态码（HttpError 同时挂 `status` 与 `response.status`）。 */
function httpStatusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const e = err as { status?: unknown; response?: { status?: unknown } };
  if (typeof e.status === "number" && Number.isFinite(e.status)) {
    return e.status;
  }
  if (typeof e.response?.status === "number" && Number.isFinite(e.response.status)) {
    return e.response.status;
  }
  return undefined;
}

/** 从网络层异常中提取响应头（大小写不敏感地找 Retry-After）。 */
function retryAfterMsOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const e = err as {
    headers?: Record<string, unknown>;
    response?: { headers?: Record<string, unknown> };
  };
  const headers = e.response?.headers ?? e.headers;
  if (!headers) {
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "retry-after" || typeof value !== "string") {
      continue;
    }
    const seconds = Number(value.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    const dateMs = Date.parse(value);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, dateMs - Date.now());
    }
    return undefined;
  }
  return undefined;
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
  /**
   * failover 记账串行队列：基金与 A 股共用同一 AShareService 实例并发调用时，
   * 各调用的主源抓取仍可并行，但「整轮成功清零 / 整轮失败累加 / 触发备用源」的
   * 判定与状态更新必须串行，否则一轮的清零会抹掉另一轮刚累加的失败（反之亦然）。
   */
  private accountingQueue: Promise<void> = Promise.resolve();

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
    options: FetchOptions = { mode: "direct" }
  ): Promise<MarketItem[]> {
    const { quotes } = await this.fetchQuotesWithResult(codes, options);
    return quotes;
  }

  /**
   * 批量抓取标的最新行情并附带通道错误标记（供调度器感知局部行情源故障）
   *
   * 记账口径（整轮，而非逐批次）：
   * - 全部批次全部命中才清零连续失败并解除 failover；
   * - 整轮 0 命中且存在通道级失败（网络错误 / 200 无数据且无明确原因）才累加
   *   连续失败，达到阈值时本轮即改走新浪备用源；
   * - 部分命中、标的级无数据（无效代码/停牌 0 价）、解析异常：保留已有报价并
   *   上报 hadError，但既不清零也不累加——部分成功证明主源未整体宕机，
   *   标的级无数据也不应把共用实例的其他板块误切到备用源。
   */
  public async fetchQuotesWithResult(
    codes: string[],
    options: FetchOptions = { mode: "direct" }
  ): Promise<{ quotes: MarketItem[]; hadError: boolean }> {
    if (!codes.length) {
      return { quotes: [], hadError: false };
    }

    // 归一后去重：同一标的的多种写法（700 / hk00700）只请求一次，避免重复报价与身份分裂。
    const normalizedCodes = [...new Set(codes.map((c) => this.normalizeCode(c)))];
    const chunks = chunkArray(normalizedCodes, this.CHUNK_SIZE);

    // failover 窗口内可映射到新浪的批次直接走备用源；无法映射的批次仍尝试主源，
    // 不能因熔断窗口把本可由主源供数的标的直接判死。
    const inFailover = Date.now() < this.failoverUntilMs;
    const sinaChunks = inFailover ? chunks.filter((batch) => this.hasSinaFallback(batch)) : [];
    const primaryChunks = inFailover ? chunks.filter((batch) => !this.hasSinaFallback(batch)) : chunks;

    const sinaResults = sinaChunks.length
      ? await mapWithConcurrency(sinaChunks, DEFAULT_CONCURRENCY_LIMIT, (batch) =>
          this.fetchSinaBatchWithStatus(batch, options)
        )
      : [];

    if (!primaryChunks.length) {
      return {
        quotes: sinaResults.flatMap((r) => r.items),
        hadError: sinaResults.some((r) => r.hadError),
      };
    }

    const primaryOutcomes = await mapWithConcurrency(primaryChunks, DEFAULT_CONCURRENCY_LIMIT, (batch) =>
      this.fetchPrimaryBatch(batch, options)
    );

    // 记账与可能的备用源切换串行执行，避免共用实例并发调用互相清零/累加。
    return this.enqueueAccounting(async () => {
      const aggregate = (primary: BatchResult[]): { quotes: MarketItem[]; hadError: boolean } => ({
        quotes: [...primary.flatMap((r) => r.items), ...sinaResults.flatMap((r) => r.items)],
        hadError: primary.some((r) => r.hadError) || sinaResults.some((r) => r.hadError),
      });

      if (primaryOutcomes.every((o) => o.state === "full")) {
        this.consecutivePrimaryFailures = 0;
        this.failoverUntilMs = 0;
        return aggregate(primaryOutcomes);
      }

      const anyItems = primaryOutcomes.some((o) => o.items.length > 0);
      const hasChannelFailure = primaryOutcomes.some(
        (o) => o.state === "networkFailure" || o.state === "zeroUnexplained"
      );
      if (!anyItems && hasChannelFailure) {
        this.consecutivePrimaryFailures++;
        const primaryCodes = primaryChunks.flat();
        if (this.consecutivePrimaryFailures >= this.FAILOVER_THRESHOLD && this.hasSinaFallback(primaryCodes)) {
          this.failoverUntilMs = Date.now() + this.FAILOVER_DURATION_MS;
          logger.warn(
            `[${this.serviceName}] 腾讯主源连续失败 ${this.consecutivePrimaryFailures} 轮，切换新浪备用源 (${this.FAILOVER_DURATION_MS / 1000}s)`
          );
          const fallbackResults = await mapWithConcurrency(primaryChunks, DEFAULT_CONCURRENCY_LIMIT, (batch) =>
            this.fetchSinaBatchWithStatus(batch, options)
          );
          return aggregate(fallbackResults);
        }
        return aggregate(primaryOutcomes);
      }

      // 部分命中 / 标的级无数据 / 解析异常：上报错误、保留报价，不动 failover 计数。
      return aggregate(primaryOutcomes);
    });
  }

  /**
   * 单批次网络拉取与解码（兼容原有保护方法签名；记账口径与整轮一致）
   */
  protected async fetchBatch(
    batch: string[],
    options: FetchOptions
  ): Promise<MarketItem[]> {
    const { quotes } = await this.fetchQuotesWithResult(batch, options);
    return quotes;
  }

  /** 串行执行一次 failover 记账判定；队列本身永不 reject，前一轮异常不堵死后一轮。 */
  private enqueueAccounting<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.accountingQueue.then(fn);
    this.accountingQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * 按请求批次的规范身份过滤/去重上游返回：不属于本批次的标的（错位、串话、
   * 注入代码的回包）不得进入结果；同身份重复返回只保留首个；id 统一改写为
   * 请求侧的规范形式（A股小写前缀、港股 hk+补零/大写指数、美股 us+大写 ticker）。
   */
  private filterToBatch(items: MarketItem[], batch: string[]): MarketItem[] {
    const wanted = new Map<string, string>();
    for (const code of batch) {
      wanted.set(this.normalizeCode(code), code);
    }
    const seen = new Set<string>();
    const kept: MarketItem[] = [];
    for (const item of items) {
      const key = this.normalizeCode(item.id);
      const canonical = wanted.get(key);
      if (canonical === undefined || seen.has(key)) {
        continue;
      }
      seen.add(key);
      kept.push(item.id === canonical ? item : { ...item, id: canonical });
    }
    return kept;
  }

  private missingCodes(batch: string[], items: MarketItem[]): string[] {
    const hit = new Set(items.map((item) => this.normalizeCode(item.id)));
    return batch.filter((code) => !hit.has(this.normalizeCode(code)));
  }

  /**
   * 0 命中时判断缺失是否已有标的级明确原因：上游返回空报文行、`pv_none_match`，
   * 或报文行完整但现价缺失/≤0（停牌、新股未开盘等）。这类缺失重试主源或切备用源
   * 都拿不到价格，不应推进通道 failover；反之空体/乱码/身份不符属通道数据失败。
   */
  private isExplainedMissing(text: string, code: string): boolean {
    const match = text.match(new RegExp(`v_${escapeRegExp(code)}="([^"]*)"`, "i"));
    if (!match) {
      return /pv_none_match/i.test(text);
    }
    const body = match[1] ?? "";
    if (!body) {
      return true;
    }
    const fields = body.split("~");
    if (fields.length < MIN_TENCENT_FIELDS) {
      return false;
    }
    // 三个腾讯服务的现价下标一致（F.PRICE = 3）。
    const price = parseStrictFloat(fields[3]);
    return price === undefined || price <= 0;
  }

  /**
   * 带 1 次短退避重试的请求：仅网络错误、HTTP 429 与 5xx 可重试；
   * 4xx 业务错误（如 403/404）重试无意义，立即上抛。429 尊重 Retry-After
   * 并封顶 `MAX_RETRY_AFTER_MS`，避免限流提示把整轮轮询拖死。
   */
  private async requestWithRetry(
    url: string,
    options: FetchOptions,
    headers?: Record<string, string>
  ): Promise<ArrayBuffer> {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await smartNetworkGet<ArrayBuffer>(url, options, {
          responseType: "arraybuffer",
          timeout: 12000,
          ...(headers ? { headers } : {}),
        });
        return response.data;
      } catch (err) {
        const status = httpStatusOf(err);
        const retryable = status === undefined || status === 429 || status >= 500;
        if (attempt >= 1 || !retryable) {
          throw err;
        }
        let delayMs = this.BATCH_RETRY_DELAY_MS;
        if (status === 429) {
          const retryAfter = retryAfterMsOf(err);
          if (retryAfter !== undefined) {
            delayMs = Math.min(Math.max(retryAfter, this.BATCH_RETRY_DELAY_MS), MAX_RETRY_AFTER_MS);
          }
        }
        logger.warn(
          `[${this.serviceName}] 请求首次失败${status !== undefined ? ` (HTTP ${status})` : ""}，${delayMs}ms 后重试`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /** 单批次主源拉取：命中核对、身份过滤与失败分类；记账由整轮统一处理。 */
  private async fetchPrimaryBatch(
    batch: string[],
    options: FetchOptions
  ): Promise<PrimaryBatchOutcome> {
    // 每代码单独 encodeURIComponent，逗号分隔保留：代码里的逗号/& 等不得注入额外标的或参数。
    const url = `https://qt.gtimg.cn/q=${batch.map((c) => encodeURIComponent(c)).join(",")}`;

    let responseData: ArrayBuffer;
    try {
      responseData = await this.requestWithRetry(url, options);
    } catch (err) {
      logger.error(`[${this.serviceName}] fetchBatch error (after retry policy):`, err);
      return { batch, items: [], hadError: true, state: "networkFailure" };
    }

    try {
      const text = decodeGbk(responseData);
      const items = this.filterToBatch(this.parseResponse(text), batch);
      const missing = this.missingCodes(batch, items);
      if (missing.length === 0) {
        return { batch, items, hadError: false, state: "full" };
      }
      logger.warn(
        `[${this.serviceName}] 腾讯主源批次缺失 ${missing.length}/${batch.length} 个标的: ${describeListForLog(missing)}`
      );
      if (items.length > 0) {
        return { batch, items, hadError: true, state: "partial" };
      }
      const explained = missing.every((code) => this.isExplainedMissing(text, code));
      return { batch, items, hadError: true, state: explained ? "zeroExplained" : "zeroUnexplained" };
    } catch (err) {
      // 解析失败 ≠ 主源网络故障：报文已成功取回，只是字段/编码异常，说明腾讯主源是通的。
      // 若把解析异常也推进 failover 计数，会把「腾讯正常返回但偶发坏包」
      // 误判成「主源不可达」并切到新浪备用源，反而丢弃了可用的主源数据。
      // 这里只按「本批次失败」上报，不推进 failover 计数，也不触发备用源熔断。
      logger.error(`[${this.serviceName}] fetchBatch parse error:`, err);
      return { batch, items: [], hadError: true, state: "parseFailure" };
    }
  }

  private hasSinaFallback(batch: string[]): boolean {
    return batch.some((code) => this.toSinaCode(code) !== null);
  }

  private async fetchSinaBatchWithStatus(
    batch: string[],
    options: FetchOptions
  ): Promise<BatchResult> {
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

    const url = `https://hq.sinajs.cn/list=${sinaCodes.map((c) => encodeURIComponent(c)).join(",")}`;
    try {
      const data = await this.requestWithRetry(url, options, {
        Referer: "https://finance.sina.com.cn/",
      });
      const text = decodeGbk(data);
      // 与主源同口径：按请求批次身份过滤/去重，并核对命中——部分缺失也必须上报，
      // 不能只看「有没有任意报价」就当整批成功。
      const items = this.filterToBatch(this.parseSinaResponse(text), batch);
      const missing = this.missingCodes(batch, items);
      if (missing.length > 0) {
        logger.warn(
          `[${this.serviceName}] 新浪备用源批次缺失 ${missing.length}/${batch.length} 个标的: ${describeListForLog(missing)}`
        );
      }
      return { items, hadError: missing.length > 0 };
    } catch (err) {
      logger.error(`[${this.serviceName}] Sina fallback fetch error:`, err);
      return { items: [], hadError: true };
    }
  }

  /**
   * 三角数学自洽校验与容错自愈（现价 - 昨收 = 涨跌额）。
   *
   * 口径：上游涨跌字段是权威值。除权除息、昨收口径差异都会让「涨跌幅与
   * (现价-昨收)/昨收」出现数个百分点偏差，无条件按价格重算会把真实涨跌
   * 改错。故仅在涨跌字段缺失/非有限，或与价格明显矛盾到不可信时才重算：
   * - 符号相反且幅度大（涨跌额与价差反向、差额 ≥ max(0.08, 现价 1%)）；
   * - 幅度荒谬（差额 ≥ max(0.08, 现价 20%)，典型字段位移）；
   * - 涨跌幅荒谬（与价差推导偏差 > 1000 个百分点）。
   * 单纯涨跌幅偏差（如 >1.5pp）保留上游值。
   */
  protected selfHealChange(
    price: number,
    prevClose: number | undefined,
    changeAmt: number,
    changePct: number,
    fullCode: string
  ): { changeAmt: number; changePct: number } {
    const amtFinite = Number.isFinite(changeAmt);
    const pctFinite = Number.isFinite(changePct);

    if (price > 0 && prevClose !== undefined && Number.isFinite(prevClose) && prevClose > 0) {
      const expectedAmt = price - prevClose;
      const expectedPct = (expectedAmt / prevClose) * 100;
      const amtDiff = amtFinite ? Math.abs(changeAmt - expectedAmt) : Number.POSITIVE_INFINITY;
      const pctDiff = pctFinite ? Math.abs(changePct - expectedPct) : Number.POSITIVE_INFINITY;

      const signContradiction =
        amtFinite &&
        changeAmt * expectedAmt < 0 &&
        amtDiff >= Math.max(0.08, price * 0.01);
      const magnitudeAbsurd = amtFinite && amtDiff >= Math.max(0.08, price * 0.2);
      const pctAbsurd = pctFinite && pctDiff > 1000;

      if (!amtFinite || !pctFinite || signContradiction || magnitudeAbsurd || pctAbsurd) {
        if (changeAmt !== 0 || changePct !== 0) {
          logger.warn(
            `[${this.serviceName}] 标的 ${describeForLog(fullCode)} 报文涨跌字段缺失或与价格明显矛盾，已按价格自愈重算`
          );
        }
        return {
          // 涨跌额保留 4 位小数：港美股 3~4 位小数报价不得被 2 位截断。
          changeAmt: Number(expectedAmt.toFixed(4)),
          changePct: Number(expectedPct.toFixed(2)),
        };
      }
      return { changeAmt, changePct };
    }

    // 昨收缺失时无法由价格直接反推，但单个有限涨跌字段仍可推出另一个：
    // 已知涨跌额 → 昨收 = 现价 - 涨跌额；已知涨跌幅 → 昨收 = 现价 / (1 + pct/100)。
    if (price > 0 && amtFinite && !pctFinite) {
      const impliedPrev = price - changeAmt;
      if (impliedPrev > 0) {
        return { changeAmt, changePct: Number(((changeAmt / impliedPrev) * 100).toFixed(2)) };
      }
    }
    if (price > 0 && pctFinite && !amtFinite && changePct > -100) {
      const impliedPrev = price / (1 + changePct / 100);
      if (impliedPrev > 0 && Number.isFinite(impliedPrev)) {
        return { changeAmt: Number((price - impliedPrev).toFixed(4)), changePct };
      }
    }

    // 两者都缺失（或无法互推）时收敛为有限值：NaN 一路穿过缓存落盘会变成 null，
    // UI 侧对 null.toFixed() 直接抛 TypeError，打断整条列表渲染。此处缺失的是
    // 「涨跌」，中性 0 不会伪造涨跌方向，且是唯一能安全渲染的值。
    if (!amtFinite || !pctFinite) {
      logger.warn(
        `[${this.serviceName}] 标的 ${describeForLog(fullCode)} 缺少昨收/涨跌字段，涨跌已收敛为有限值以避免 NaN 污染下游`
      );
      return {
        changeAmt: amtFinite ? changeAmt : 0,
        changePct: pctFinite ? changePct : 0,
      };
    }
    return { changeAmt, changePct };
  }
}
