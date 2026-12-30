// src/services/aShareService.ts
import type { MarketItem } from "../types";
import { logger, describeForLog } from "../utils/logger.ts";
import { normalizeAShareCode } from "../utils/symbolIdentity.ts";
import {
  TencentBaseService,
  MIN_TENCENT_FIELDS,
  parseOptionalFloat,
  parseStrictFloat,
  positiveOrUndefined,
  nonNegativeOrUndefined,
} from "./tencentBaseService.ts";

/**
 * 腾讯行情 API 字段索引（经验证）
 * v_sh600519="1~名称~代码~现价~昨收~今开~成交量(手)~外盘~内盘~...~涨跌额~涨跌幅%~最高~最低~成交额(元)~..."
 */
const F = {
  NAME:         1,
  CODE:         2,
  PRICE:        3,
  PREV_CLOSE:   4,
  OPEN:         5,
  VOLUME_LOTS:  6,   // 成交量（手），1手=100股
  CHANGE_AMT:   31,  // 涨跌额
  CHANGE_PCT:   32,  // 涨跌幅 %
  HIGH:         33,  // 今日最高
  LOW:          34,  // 今日最低
  TURNOVER:     37,  // 成交额（万元）
  TURNOVER_RATE: 38, // 换手率 %
  PE_TTM:       39,  // 市盈率 (TTM)
  AMPLITUDE:    43,  // 振幅 %
  CIRC_MV:      44,  // 流通市值（亿元）
  TOTAL_MV:     45,  // 总市值（亿元）
  PB:           46,  // 市净率
  LIMIT_UP:     47,  // 涨停价
  LIMIT_DOWN:   48,  // 跌停价
  VOLUME_RATIO: 49,  // 量比
  AVG_PRICE:    51,  // 日内均价
  PREMIUM_RATE: 77,  // 场内 ETF 溢价率 %
  IOPV:         78,  // 场内 ETF 实时参考净值 (IOPV)
} as const;

export class AShareService extends TencentBaseService {
  public readonly serviceName = "AShareService";
  public readonly currency = "CNY" as const;
  public readonly assetType = "A_SHARE" as const;

  public normalizeCode(raw: string): string {
    // 统一复用 symbolIdentity 的交易所推断规则，确保与输入解析端（inputValidator）绝对一致
    return normalizeAShareCode(raw);
  }

  public parseResponse(text: string): MarketItem[] {
    const items: MarketItem[] = [];
    const seen = new Set<string>();

    for (const line of text.split(";").map((l) => l.trim()).filter(Boolean)) {
      const match = line.match(/^v_([a-zA-Z0-9]+)="(.+)"$/);
      if (!match) { continue; }

      // 身份归一：id 统一小写 sh/sz/bj 前缀，同身份重复返回只保留首个。
      const fullCode = this.normalizeCode(match[1] ?? "");
      if (seen.has(fullCode)) { continue; }
      const f = (match[2] ?? "").split("~");
      if (f.length < MIN_TENCENT_FIELDS) {
        logger.warn(
          `[AShareService] 标的 ${describeForLog(fullCode)} 返回字段不足 (length=${f.length})，该代码可能不存在或已退市`
        );
        continue;
      }

      // 核心价格严格解析：缺失/占位/非有限/≤0（含停牌 0 价）整条跳过，
      // 不得用 || 0 把无报价伪装成 0 元行情入账（与新浪备用源同口径）。
      const price = parseStrictFloat(f[F.PRICE]);
      if (price === undefined || price <= 0) {
        logger.warn(
          `[AShareService] 标的 ${describeForLog(fullCode)} 现价缺失或非正数，该标的本轮无报价`
        );
        continue;
      }
      seen.add(fullCode);

      // 昨收/今开/最高/最低：非有限或 ≤0 按未供数（undefined），不得 Infinity/负数入账。
      const prevClose = positiveOrUndefined(parseStrictFloat(f[F.PREV_CLOSE]));
      const open = positiveOrUndefined(parseStrictFloat(f[F.OPEN]));
      const high = positiveOrUndefined(parseStrictFloat(f[F.HIGH]));
      const low = positiveOrUndefined(parseStrictFloat(f[F.LOW]));
      // 涨跌字段缺失传 NaN 交 selfHeal 收敛；真实 -1 涨跌额必须保留，故不走可选解析。
      const rawChangeAmt = parseStrictFloat(f[F.CHANGE_AMT]) ?? Number.NaN;
      const rawChangePct = parseStrictFloat(f[F.CHANGE_PCT]) ?? Number.NaN;

      const { changeAmt, changePct } = this.selfHealChange(price, prevClose, rawChangeAmt, rawChangePct, fullCode);

      // 成交量：腾讯接口 A 股单位为“手”，转换为“股”；负数/非有限按未供数。
      const rawVolume = nonNegativeOrUndefined(parseStrictFloat(f[F.VOLUME_LOTS]));
      const volume = rawVolume === undefined ? undefined : rawVolume * 100;
      // 成交额：腾讯接口 A 股单位为“万元”，转换为“元”。
      // ⚠ `F.TURNOVER` = 37 落在上方 `f.length < MIN_TENCENT_FIELDS` 守卫的覆盖范围之外，
      // 必须走可选解析出口，禁止用 `|| 0` 把「上游未供数」伪装成「成交额为 0」（§5.5）。
      const rawTurnover = nonNegativeOrUndefined(parseOptionalFloat(f[F.TURNOVER]));
      const turnover  = rawTurnover === undefined ? undefined : rawTurnover * 10000;

      // ── 深度量价与估值指标解析（具备防越界与无效数据防御） ──
      // 换手率/振幅/量比负数无语义，按未供数；PE 可为负（亏损），保留有限负值
      // （-1 占位已由 parseOptionalFloat 过滤）。
      const turnoverRate = nonNegativeOrUndefined(parseOptionalFloat(f[F.TURNOVER_RATE]));
      const peTtm        = parseOptionalFloat(f[F.PE_TTM]);
      const amplitude    = nonNegativeOrUndefined(parseOptionalFloat(f[F.AMPLITUDE]));

      const rawCircMv    = parseOptionalFloat(f[F.CIRC_MV]);
      // 腾讯返回单位为亿元，转换为基准货币“元”
      const circulationMarketValue = (rawCircMv !== undefined && rawCircMv > 0) ? rawCircMv * 1e8 : undefined;

      const rawTotalMv   = parseOptionalFloat(f[F.TOTAL_MV]);
      const totalMarketValue = (rawTotalMv !== undefined && rawTotalMv > 0) ? rawTotalMv * 1e8 : undefined;

      const rawPb        = parseOptionalFloat(f[F.PB]);
      // 指数无 PB 或返回 0.00 时过滤；PB 负数同样按未供数
      const pb           = (rawPb !== undefined && rawPb > 0) ? rawPb : undefined;

      const rawLimitUp   = parseOptionalFloat(f[F.LIMIT_UP]);
      const limitUp      = (rawLimitUp !== undefined && rawLimitUp > 0) ? rawLimitUp : undefined;

      const rawLimitDown = parseOptionalFloat(f[F.LIMIT_DOWN]);
      const limitDown    = (rawLimitDown !== undefined && rawLimitDown > 0) ? rawLimitDown : undefined;

      const volumeRatio  = nonNegativeOrUndefined(parseOptionalFloat(f[F.VOLUME_RATIO]));

      const rawAvgPrice  = parseOptionalFloat(f[F.AVG_PRICE]);
      const avgPrice     = (rawAvgPrice !== undefined && rawAvgPrice > 0) ? rawAvgPrice : undefined;

      const rawIopv      = parseOptionalFloat(f[F.IOPV]);
      const iopv         = (rawIopv !== undefined && rawIopv > 0) ? rawIopv : undefined;
      const rawPremium   = parseOptionalFloat(f[F.PREMIUM_RATE]);
      const premiumRate  = iopv !== undefined
        ? (rawPremium !== undefined ? rawPremium : Number((((price - iopv) / iopv) * 100).toFixed(2)))
        : undefined;

      items.push({
        id:           fullCode,
        name:         f[F.NAME] || f[F.CODE] || "",
        symbol:       f[F.CODE] ?? "",
        type:         this.assetType,
        price,
        changePercent: changePct,
        open,
        prevClose,
        high,
        low,
        change:   changeAmt,
        volume,
        turnover,
        currency: this.currency,
        turnoverRate,
        peTtm,
        pb,
        amplitude,
        circulationMarketValue,
        totalMarketValue,
        limitUp,
        limitDown,
        volumeRatio,
        avgPrice,
        iopv,
        premiumRate,
      });
    }

    return items;
  }

  protected override toSinaCode(tencentCode: string): string | null {
    return /^(sh|sz|bj)[0-9a-zA-Z]+$/i.test(tencentCode) ? tencentCode.toLowerCase() : null;
  }

  protected override parseSinaResponse(text: string): MarketItem[] {
    const items: MarketItem[] = [];
    const seen = new Set<string>();
    for (const line of text.split(";").map((l) => l.trim()).filter(Boolean)) {
      const match = line.match(/^var\s+hq_str_([a-zA-Z0-9]+)="([^"]*)"$/);
      if (!match || !match[2]) { continue; }

      const fullCode = this.normalizeCode(match[1] ?? "");
      if (seen.has(fullCode)) { continue; }
      const f = match[2].split(",");
      if (f.length < 10) { continue; }

      // 与主源同口径：现价必须有限且 >0，停牌 0 价不入账。
      const price = parseStrictFloat(f[3]);
      if (price === undefined || price <= 0) { continue; }
      seen.add(fullCode);

      const prevClose = positiveOrUndefined(parseStrictFloat(f[2]));
      const open = positiveOrUndefined(parseStrictFloat(f[1]));
      const high = positiveOrUndefined(parseStrictFloat(f[4]));
      const low = positiveOrUndefined(parseStrictFloat(f[5]));

      const { changeAmt, changePct } = this.selfHealChange(price, prevClose, Number.NaN, Number.NaN, fullCode);
      const volume = nonNegativeOrUndefined(parseStrictFloat(f[8]));
      const turnover = nonNegativeOrUndefined(parseOptionalFloat(f[9]));
      const symbol = fullCode.replace(/^(sh|sz|bj)/i, "");

      items.push({
        id: fullCode,
        name: f[0] || symbol,
        symbol,
        type: this.assetType,
        price,
        changePercent: changePct,
        open,
        prevClose,
        high,
        low,
        change: changeAmt,
        volume,
        turnover,
        currency: this.currency,
        dataSource: "新浪财经 (备用源)",
      });
    }
    return items;
  }
}
