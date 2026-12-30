// src/services/hkStockService.ts
import type { MarketItem } from "../types";
import { logger, describeForLog } from "../utils/logger.ts";
import {
  TencentBaseService,
  MIN_TENCENT_FIELDS,
  parseOptionalFloat,
  parseStrictFloat,
  positiveOrUndefined,
  nonNegativeOrUndefined,
} from "./tencentBaseService.ts";

/**
 * 腾讯港股行情 API 字段索引
 * v_hk00700="100~腾讯控股~00700~378.200~376.000~377.000~...~涨跌额~涨跌幅%~最高~最低~成交量(股)~成交额(元)..."
 */
const F = {
  NAME:        1,
  CODE:        2,
  PRICE:       3,
  PREV_CLOSE:  4,
  OPEN:        5,
  VOLUME_SHARES: 6, // 港股成交量单位通常为股
  CHANGE_AMT:  31, // 涨跌额
  CHANGE_PCT:  32, // 涨跌幅 %
  HIGH:        33, // 今日最高
  LOW:         34, // 今日最低
  TURNOVER:    37, // 成交额 (元/港币)
  PE_TTM:      39, // 市盈率 (TTM)
  AMPLITUDE:   43, // 振幅 %
  TOTAL_MV:    44, // 总市值 (亿元，港币)
  CIRC_MV:     45, // 流通市值 (亿元，港币)
  PB:          58, // 市净率
  TURNOVER_RATE: 59, // 换手率 %
  AVG_PRICE:   73, // 日内成交均价 (港币)
} as const;

export class HKStockService extends TencentBaseService {
  public readonly serviceName = "HKStockService";
  public readonly currency = "HKD" as const;
  public readonly assetType = "HK_STOCK" as const;

  /**
   * 规范化港股代码，例如 "00700" -> "hk00700", "700" -> "hk00700", "hk00700" -> "hk00700", "hkHSI" -> "hkHSI", "hsi" -> "hkHSI"
   */
  public normalizeCode(raw: string): string {
    const clean = raw.trim().replace(/^r_/i, "");
    if (/^hk/i.test(clean)) {
      const rest = clean.slice(2);
      if (/^\d+$/.test(rest)) {
        // 先剥前导 0 再补足 5 位：hk000700 与 hk00700 必须同码；超 5 位有效数字原样保留
        const stripped = rest.replace(/^0+/, "") || "0";
        return `hk${stripped.padStart(5, "0")}`;
      }
      return `hk${rest.toUpperCase()}`;
    }
    if (/^\d+$/.test(clean)) {
      const stripped = clean.replace(/^0+/, "") || "0";
      if (stripped.length <= 5) {
        return `hk${stripped.padStart(5, "0")}`;
      }
    }
    if (/^[a-zA-Z]+$/.test(clean)) {
      return `hk${clean.toUpperCase()}`;
    }
    return `hk${clean}`;
  }

  public parseResponse(text: string): MarketItem[] {
    const items: MarketItem[] = [];
    const seen = new Set<string>();

    for (const line of text.split(";").map((l) => l.trim()).filter(Boolean)) {
      const match = line.match(/^v_([a-zA-Z0-9_\.]+)="(.+)"$/);
      if (!match) { continue; }

      // 身份归一：hk 前缀小写、数字补零、字母指数大写（hkHSI），修复大小写分裂；
      // 同身份重复返回只保留首个。
      const fullCode = this.normalizeCode(match[1] ?? "");
      if (seen.has(fullCode)) { continue; }
      const f = (match[2] ?? "").split("~");
      if (f.length < MIN_TENCENT_FIELDS) {
        logger.warn(
          `[HKStockService] 标的 ${describeForLog(fullCode)} 返回字段不足 (length=${f.length})，该代码可能不存在或已退市`
        );
        continue;
      }

      // 核心价格严格解析：缺失/占位/非有限/≤0（含停牌 0 价）整条跳过。
      const price = parseStrictFloat(f[F.PRICE]);
      if (price === undefined || price <= 0) {
        logger.warn(
          `[HKStockService] 标的 ${describeForLog(fullCode)} 现价缺失或非正数，该标的本轮无报价`
        );
        continue;
      }
      seen.add(fullCode);

      const prevClose = positiveOrUndefined(parseStrictFloat(f[F.PREV_CLOSE]));
      const open = positiveOrUndefined(parseStrictFloat(f[F.OPEN]));
      const high = positiveOrUndefined(parseStrictFloat(f[F.HIGH]));
      const low = positiveOrUndefined(parseStrictFloat(f[F.LOW]));
      const rawChangeAmt = parseStrictFloat(f[F.CHANGE_AMT]) ?? Number.NaN;
      const rawChangePct = parseStrictFloat(f[F.CHANGE_PCT]) ?? Number.NaN;

      const { changeAmt, changePct } = this.selfHealChange(price, prevClose, rawChangeAmt, rawChangePct, fullCode);

      const volume = nonNegativeOrUndefined(parseStrictFloat(f[F.VOLUME_SHARES]));
      // ⚠ `F.TURNOVER` = 37 落在上方 `f.length < MIN_TENCENT_FIELDS` 守卫的覆盖范围之外，
      // 必须走可选解析出口，禁止用 `|| 0` 把「上游未供数」伪装成「成交额为 0」（§5.5）。
      const turnover = nonNegativeOrUndefined(parseOptionalFloat(f[F.TURNOVER]));

      // ── 深度量价与估值指标解析（具备防越界与无效数据防御） ──
      // 换手率/振幅负数按未供数；PE 可为负（亏损）保留有限负值。
      const turnoverRate = nonNegativeOrUndefined(parseOptionalFloat(f[F.TURNOVER_RATE]));
      const peTtm        = parseOptionalFloat(f[F.PE_TTM]);
      const amplitude    = nonNegativeOrUndefined(parseOptionalFloat(f[F.AMPLITUDE]));

      const rawCircMv    = parseOptionalFloat(f[F.CIRC_MV]);
      // 腾讯返回单位为亿元（港币），转换为基准货币“元”
      const circulationMarketValue = (rawCircMv !== undefined && rawCircMv > 0) ? rawCircMv * 1e8 : undefined;

      const rawTotalMv   = parseOptionalFloat(f[F.TOTAL_MV]);
      const totalMarketValue = (rawTotalMv !== undefined && rawTotalMv > 0) ? rawTotalMv * 1e8 : undefined;

      const rawPb        = parseOptionalFloat(f[F.PB]);
      const pb           = (rawPb !== undefined && rawPb > 0) ? rawPb : undefined;

      const rawAvgPrice  = parseOptionalFloat(f[F.AVG_PRICE]);
      const avgPrice     = (rawAvgPrice !== undefined && rawAvgPrice > 0) ? rawAvgPrice : undefined;

      items.push({
        id:           fullCode,
        name:         f[F.NAME] || f[F.CODE] || "",
        symbol:       this.normalizeCode(f[F.CODE] || fullCode).replace(/^hk/i, ""),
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
        avgPrice,
        dataSource: "腾讯财经 (免费延迟)",
      });
    }

    return items;
  }

  protected override toSinaCode(tencentCode: string): string | null {
    if (/^hk\d+$/i.test(tencentCode)) {
      return tencentCode.toLowerCase();
    }
    if (/^hk[a-zA-Z]+$/i.test(tencentCode)) {
      // 新浪港股指数（如 HSI/HSCEI）需带 rt_hk 前缀
      return `rt_hk${tencentCode.slice(2).toUpperCase()}`;
    }
    return null;
  }

  protected override parseSinaResponse(text: string): MarketItem[] {
    const items: MarketItem[] = [];
    const seen = new Set<string>();
    for (const line of text.split(";").map((l) => l.trim()).filter(Boolean)) {
      const match = line.match(/^var\s+hq_str_(?:rt_)?([a-zA-Z0-9]+)="([^"]*)"$/);
      if (!match || !match[2]) { continue; }

      // 身份归一与主源一致：hk00700 / hkHSI，修复新浪回包大小写分裂。
      const fullCode = this.normalizeCode(match[1] ?? "");
      if (seen.has(fullCode)) { continue; }
      const f = match[2].split(",");
      if (f.length < 13) { continue; }

      // 与主源同口径：现价必须有限且 >0。
      const price = parseStrictFloat(f[6]);
      if (price === undefined || price <= 0) { continue; }
      seen.add(fullCode);

      const prevClose = positiveOrUndefined(parseStrictFloat(f[3]));
      const open = positiveOrUndefined(parseStrictFloat(f[2]));
      const high = positiveOrUndefined(parseStrictFloat(f[4]));
      const low = positiveOrUndefined(parseStrictFloat(f[5]));

      const rawChangeAmt = parseStrictFloat(f[7]) ?? Number.NaN;
      const rawChangePct = parseStrictFloat(f[8]) ?? Number.NaN;
      const { changeAmt, changePct } = this.selfHealChange(price, prevClose, rawChangeAmt, rawChangePct, fullCode);
      const symbol = fullCode.replace(/^hk/i, "");

      items.push({
        id: fullCode,
        name: f[1] || f[0] || symbol,
        symbol,
        type: this.assetType,
        price,
        changePercent: changePct,
        open,
        prevClose,
        high,
        low,
        change: changeAmt,
        volume: nonNegativeOrUndefined(parseStrictFloat(f[12])),
        turnover: nonNegativeOrUndefined(parseOptionalFloat(f[11])),
        currency: this.currency,
        dataSource: "新浪财经 (备用源)",
      });
    }
    return items;
  }
}
