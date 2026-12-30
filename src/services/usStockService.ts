// src/services/usStockService.ts
import type { MarketItem } from "../types";
import { logger, describeForLog } from "../utils/logger.ts";
import { normalizeUSCode, stripUSExchangeSuffix } from "../utils/symbolIdentity.ts";
import {
  TencentBaseService,
  MIN_TENCENT_FIELDS,
  parseOptionalFloat,
  parseStrictFloat,
  positiveOrUndefined,
  nonNegativeOrUndefined,
} from "./tencentBaseService.ts";

/**
 * 腾讯美股行情 API 字段索引
 * v_usAAPL="200~苹果~AAPL.OQ~185.92~185.00~186.00~...~涨跌额~涨跌幅%~最高~最低~成交量(股)~成交额(美元)..."
 */
const F = {
  NAME:        1,
  CODE:        2,
  PRICE:       3,
  PREV_CLOSE:  4,
  OPEN:        5,
  VOLUME_SHARES: 6,
  CHANGE_AMT:  31, // 涨跌额
  CHANGE_PCT:  32, // 涨跌幅 %
  HIGH:        33, // 今日最高
  LOW:         34, // 今日最低
  TURNOVER:    37, // 成交额 (美元)
  TURNOVER_RATE: 38, // 换手率 %
  PE_TTM:      39, // 市盈率 (TTM)
  AMPLITUDE:   43, // 振幅 %
  CIRC_MV:     44, // 流通市值 (亿美元)
  TOTAL_MV:    45, // 总市值 (亿美元)
  PB:          58, // 市净率
  AVG_PRICE:   67, // 日内成交均价 (美元)
} as const;

export class USStockService extends TencentBaseService {
  public readonly serviceName = "USStockService";
  public readonly currency = "USD" as const;
  public readonly assetType = "US_STOCK" as const;

  /**
   * 规范化美股代码，例如 "AAPL" -> "usAAPL", "usAAPL" -> "usAAPL", "us.IXIC" -> "usIXIC", "BRK.B" -> "usBRK.B"
   */
  public normalizeCode(raw: string): string {
    return normalizeUSCode(raw);
  }

  public parseResponse(text: string): MarketItem[] {
    const items: MarketItem[] = [];
    const seen = new Set<string>();

    for (const line of text.split(";").map((l) => l.trim()).filter(Boolean)) {
      const match = line.match(/^v_([a-zA-Z0-9._-]+)="(.+)"$/);
      if (!match) { continue; }

      const rawCode = match[1] ?? "";
      const f = (match[2] ?? "").split("~");
      if (f.length < MIN_TENCENT_FIELDS) {
        logger.warn(
          `[USStockService] 标的 ${describeForLog(rawCode)} 返回字段不足 (length=${f.length})，该代码可能不存在或已退市`
        );
        continue;
      }

      // 腾讯返回的 CODE 形如 "AAPL.OQ"、"BRK.B.N"：末尾一段是交易所后缀（OQ/N/AM/P），
      // 必须只剥离**最后一个**点段，不能 split(".")[0] 一刀切。
      // 旧写法把 BRK.A 与 BRK.B 同时归一为 "brk"，两者身份撞车 —— 加自选、预警匹配、
      // 别名键都会互相覆盖（§5.5 标的身份必须按标准化后的身份匹配）。
      const rawSymbol = f[F.CODE] || rawCode.replace(/^us[\._\-]?/i, "");
      const symbol = stripUSExchangeSuffix(rawSymbol)
        .replace(/^[._\-]+/, "")
        .replace(/[-_]/g, ".")
        .toUpperCase();
      // 身份归一：id 统一 us + 大写 ticker（含 BRK.B 点号），同身份重复只保留首个。
      const fullCode = `us${symbol}`;
      if (seen.has(fullCode)) { continue; }

      // 核心价格严格解析：缺失/占位/非有限/≤0（含停牌 0 价）整条跳过。
      const price = parseStrictFloat(f[F.PRICE]);
      if (price === undefined || price <= 0) {
        logger.warn(
          `[USStockService] 标的 ${describeForLog(fullCode)} 现价缺失或非正数，该标的本轮无报价`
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
      // 腾讯返回单位为亿美元，转换为基准货币“元/美元”
      const circulationMarketValue = (rawCircMv !== undefined && rawCircMv > 0) ? rawCircMv * 1e8 : undefined;

      const rawTotalMv   = parseOptionalFloat(f[F.TOTAL_MV]);
      const totalMarketValue = (rawTotalMv !== undefined && rawTotalMv > 0) ? rawTotalMv * 1e8 : undefined;

      const rawPb        = parseOptionalFloat(f[F.PB]);
      const pb           = (rawPb !== undefined && rawPb > 0) ? rawPb : undefined;

      const rawAvgPrice  = parseOptionalFloat(f[F.AVG_PRICE]);
      const avgPrice     = (rawAvgPrice !== undefined && rawAvgPrice > 0) ? rawAvgPrice : undefined;

      items.push({
        id:           fullCode,
        name:         f[F.NAME] || symbol,
        symbol:       symbol,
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
    const ticker = tencentCode.replace(/^us[\._\-]?/i, "").trim().toLowerCase();
    return ticker ? `gb_${ticker}` : null;
  }

  protected override parseSinaResponse(text: string): MarketItem[] {
    const items: MarketItem[] = [];
    const seen = new Set<string>();
    for (const line of text.split(";").map((l) => l.trim()).filter(Boolean)) {
      const match = line.match(/^var\s+hq_str_gb_([a-zA-Z0-9._-]+)="([^"]*)"$/);
      if (!match || !match[2]) { continue; }

      const symbol = (match[1] ?? "").toUpperCase();
      const fullCode = `us${symbol}`;
      if (seen.has(fullCode)) { continue; }
      const f = match[2].split(",");
      if (f.length < 11) { continue; }

      // 与主源同口径：现价必须有限且 >0。
      const price = parseStrictFloat(f[1]);
      if (price === undefined || price <= 0) { continue; }
      seen.add(fullCode);

      const rawChangePct = parseStrictFloat(f[2]) ?? Number.NaN;
      const rawChangeAmt = parseStrictFloat(f[4]) ?? Number.NaN;
      const open = positiveOrUndefined(parseStrictFloat(f[5]));
      const high = positiveOrUndefined(parseStrictFloat(f[6]));
      const low = positiveOrUndefined(parseStrictFloat(f[7]));
      const parsedPrevClose = f.length > 26 ? positiveOrUndefined(parseStrictFloat(f[26])) : undefined;
      const derivedPrevClose = Number.isFinite(rawChangeAmt) && price - rawChangeAmt > 0
        ? Number((price - rawChangeAmt).toFixed(4))
        : undefined;
      const prevClose = parsedPrevClose ?? derivedPrevClose;

      const { changeAmt, changePct } = this.selfHealChange(price, prevClose, rawChangeAmt, rawChangePct, fullCode);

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
        volume: nonNegativeOrUndefined(parseStrictFloat(f[10])),
        currency: this.currency,
        dataSource: "新浪财经 (备用源)",
      });
    }
    return items;
  }
}
