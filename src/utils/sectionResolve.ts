// src/utils/sectionResolve.ts
import type { AssetType, MarketSection } from "../types";
import { isContractAddress } from "./symbolIdentity.ts";

/**
 * 资产底层类型 (AssetType) 到市场业务板块 (MarketSection) 的全局唯一映射字典
 * 集中收敛板块判定，杜绝在不同模块平行手写 switch (type) 导致的分支漂移
 */
export const ASSET_TYPE_TO_SECTION_MAP: Record<AssetType, MarketSection> = {
  A_SHARE: "aShare",
  HK_STOCK: "hkStock",
  US_STOCK: "usStock",
  CRYPTO: "binance",
  BSC_TOKEN: "alpha",
  ALPHA_TOKEN: "alpha",
};

/**
 * 分组名是否属于基金板块。
 *
 * 基金没有独立 AssetType（场内 ETF 复用 A股行情通道，`resolveItemAssetType` 返回 `A_SHARE`），
 * 板块归属只能由分组名判定。本函数是该判定的**唯一实现**，禁止在各模块就地复制
 * `includes("基金") || /\betf\b/i.test(...)`——复制即漂移（AGENTS.md §5.3）。
 */
export function isFundGroupName(groupName?: string): boolean {
  if (!groupName) return false;
  return groupName.includes("基金") || /\betf\b/i.test(groupName);
}

/**
 * 解析条目所属业务板块：板块开关判定与条目级过滤必须共用本出口（AGENTS.md §5.3）。
 *
 * 基金由分组名门控（`isFundGroupName`），其余板块经 `ASSET_TYPE_TO_SECTION_MAP` 映射。
 * 若只按映射表判定，基金条目会被 `aShare` 开关错误过滤——分组显示、条目全空。
 * 返回 undefined 表示中立分组（如「自选」），不归属任何单一板块，默认保持展示。
 */
export function resolveItemSection(
  item: { symbol?: string; type?: string },
  groupName: string
): MarketSection | undefined {
  const assetType = resolveItemAssetType(item, groupName);
  if (isFundGroupName(groupName) && (assetType === "A_SHARE" || assetType === undefined)) return "fund";
  return assetType ? ASSET_TYPE_TO_SECTION_MAP[assetType] : undefined;
}

/**
 * 解析分组所属业务板块（单一真相源）：
 * 优先依据组内首个有效标的判定；若组为空则依据分组名推导。
 */
export function resolveGroupSection(
  groupName: string,
  items?: Array<{ symbol?: string; type?: string }>
): MarketSection | undefined {
  if (items && items.length > 0) {
    const firstValid = items.find((it) => it && (it.symbol || it.type));
    if (firstValid) {
      const sec = resolveItemSection(firstValid, groupName);
      if (sec) return sec;
    }
  }
  return resolveItemSection({ symbol: "" }, groupName);
}

/**
 * 确定标的的资产类型（统一裁决逻辑，供网络抓取 extractTargets 与视图构建 buildTree 共享）
 * 判定策略阶梯（分层仲裁）：
 * 1. 【一等公民】显式 type 拥有最高裁决权；
 * 2. 【代码强特征】物理属性绝对优先（合约地址、sh/sz/bj/6位数字、hk/5位数字、us前缀/指数、稳定币计价对），彻底免疫组名误导；
 * 3. 【组名指示】当代码为裸代码或空组时，根据分组名称关键词推导资产类别；
 * 4. 【裸代码兜底】纯字母（1~5位）归为美股，其余归为加密货币；
 * 5. 【纯中立空组】既无有效代码，分组名又无任何市场特征（如 "自选"、"默认分组"），返回 undefined，由调用方单独中立处理。
 */
export function resolveItemAssetType(
  item: { symbol?: string; type?: string } | null | undefined,
  groupName: string = ""
): AssetType | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }

  // ── Level 1: 显式 type 拥有绝对优先裁决权 ──
  const type = item.type;
  if (type === "ALPHA_TOKEN" || type === "BSC_TOKEN") return "ALPHA_TOKEN";
  if (type === "CRYPTO") return "CRYPTO";
  if (type === "HK_STOCK") return "HK_STOCK";
  if (type === "US_STOCK") return "US_STOCK";
  if (type === "A_SHARE") return "A_SHARE";

  const rawSym = item.symbol;
  const sym = typeof rawSym === "string" ? rawSym.trim() : "";
  const lowerGroup = groupName.toLowerCase();

  // ── Level 2: 代码绝对强特征（物理属性强确定，完全免疫组名） ──
  if (sym) {
    // 2.0 SafeTrade 矿币/代币
    if (/^safetrade:/i.test(sym)) {
      return "CRYPTO";
    }

    // 2.1 链上 DEX / Alpha 合约地址
    if (isContractAddress(sym)) {
      return "ALPHA_TOKEN";
    }

    // 2.2 A股绝对强特征：带 sh/sz/bj 前缀或 6 位纯数字
    if (/^(sh|sz|bj)\d{4,6}$/i.test(sym) || /^\d{6}$/.test(sym)) {
      return "A_SHARE";
    }

    // 2.3 港股绝对强特征：带 hk 前缀或 5 位纯数字
    if (/^(?:r_)?hk\d{1,5}$/i.test(sym) || /^\d{5}$/.test(sym)) {
      return "HK_STOCK";
    }

    // 2.4 加密货币强特征：以主流稳定币开头或结尾的明确交易对（优先于美股 us 前缀，彻底杜绝 USTCUSDT / USDPUSDT / USUALUSDT 等币对被误判）
    if (
      /^(usdt|usdc|usd1|usdd|usde|usds|usdy|usdx|usual|fdusd|tusd|pyusd|dai)/i.test(sym) ||
      /(usdt|usdc|busd|fdusd|tusd|pyusd|dai)$/i.test(sym)
    ) {
      return "CRYPTO";
    }

    // 2.5 美股绝对强特征：指数、带分隔符前缀（us.AAPL / us_TSLA）、腾讯美股格式（usAAPL / usNET / usBRK.B 等）、类股代码（如 BRK.B, BF.B, BRK-B）
    if (
      sym.startsWith(".") ||
      /^us[\._\-]/i.test(sym) ||
      (/^us[a-zA-Z]/i.test(sym) && !/^(usdt|usdc|usd1|usdd|usde|usds|usdy|usdx|usual|fdusd|tusd|pyusd|dai)/i.test(sym)) ||
      /^[a-zA-Z]{1,5}[\.\-_/][a-zA-Z]{1,2}$/.test(sym)
    ) {
      return "US_STOCK";
    }
  }

  // ── Level 3: 组名倾向性推导（用于裸代码或空组） ──
  // 3.1 链上特征
  if (
    lowerGroup.includes("alpha") ||
    lowerGroup.includes("bsc") ||
    lowerGroup.includes("dex") ||
    groupName.includes("链上")
  ) {
    return "ALPHA_TOKEN";
  }

  // 3.2 加密货币特征
  if (
    lowerGroup.includes("binance") ||
    lowerGroup.includes("crypto") ||
    lowerGroup.includes("usdt") ||
    lowerGroup.includes("usdc") ||
    groupName.includes("币安") ||
    groupName.includes("加密")
  ) {
    return "CRYPTO";
  }

  // 3.3 港股特征
  if (
    groupName.includes("港股") ||
    /\bhk\b/i.test(groupName)
  ) {
    return "HK_STOCK";
  }

  // 3.4 美股特征
  if (
    groupName.includes("美股") ||
    /\bus\b/i.test(groupName)
  ) {
    return "US_STOCK";
  }

  // 3.5 A股与场内基金/ETF特征
  if (
    groupName.includes("A股") ||
    groupName.includes("a股") ||
    lowerGroup.includes("ashare") ||
    isFundGroupName(groupName)
  ) {
    return "A_SHARE";
  }

  // ── Level 4: 弱代码与裸代码兜底推断（组名也无任何提示） ──
  // 纯字母且无特殊标记的 1~5 位裸代码（如 AAPL, TSLA, NVDA）或类股代码（如 BRK.B, BF.B）
  if (sym && (/^[a-zA-Z]{1,5}$/.test(sym) || /^[a-zA-Z]{1,5}[\.\-_/][a-zA-Z]{1,2}$/.test(sym))) {
    return "US_STOCK";
  }

  // 若存在其他代码但未命中上述特征，兜底落入 CRYPTO（如 DOGE、PEPE 等任意自定义币种裸代码）
  if (sym) {
    return "CRYPTO";
  }

  // ── Level 5: 既无代码，组名又无任何市场特征（如中立空组 "自选"、"我的关注"），返回 undefined ──
  return undefined;
}
