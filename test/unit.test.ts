// test/unit.test.ts
import assert from "node:assert";
import test from "node:test";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveItemAssetType, ASSET_TYPE_TO_SECTION_MAP } from "../src/utils/sectionResolve.ts";
import { resolveItemDisplayName } from "../src/utils/displayName.ts";
import { reorderWatchlist, batchReorderWatchlist } from "../src/utils/reorder.ts";
import { pruneQuoteCache } from "../src/utils/quoteCache.ts";
import { extractTargetsFromWatchlist } from "../src/utils/targetExtract.ts";
import { extractStatusBarQuotes } from "../src/utils/statusBarQuotes.ts";
import { computeStatusBarEnabled } from "../src/utils/config.ts";
import { chunkArray } from "../src/utils/array.ts";
import { decodeGbk } from "../src/utils/encoding.ts";
import { isItemMarketClosed, isGroupMarketClosed } from "../src/utils/marketClosed.ts";
import { buildGroupNodeId } from "../src/utils/treeNode.ts";
import { isSameSymbol, normalizeSymbolKey, stripMarketPrefix, normalizeUSCode, inferAShareExchange, normalizeAShareCode, NORMALIZE_SYMBOL_KEY_CLIENT_SCRIPT } from "../src/utils/symbolIdentity.ts";
import { getWatchlistFingerprint, sanitizeWatchlist } from "../src/utils/configSanitize.ts";
import { resolveTrendColors, escapeHtml, escapeMarkdownInline, toMarkdownCodeSpan } from "../src/utils/format.ts";
import type { MarketItem, WatchlistConfig, WatchConfigItem, PriceAlertItem } from "../src/types/index.ts";
import { GLOBAL_STATE_QUOTE_CACHE_KEY } from "../src/types/index.ts";
import { describeForLog, describeListForLog, scrubForLog, describeErrorForLog, describeErrorNameForLog, formatDetailForLog, logger } from "../src/utils/logger.ts";
import { validateAndParseInput, isContractAddress, extractContractAddressFromUrl } from "../src/utils/inputValidator.ts";
import { isAShareMarketOpen, isHKMarketOpen, isUSMarketOpen, isAShareHoliday, isHKHoliday, isUSHoliday, evaluateAdaptiveThrottle, getZonedTimeParts, beijingFormatter, newYorkFormatter, beijingDateFormatter, newYorkDateFormatter, shouldSkipMarketPolling, MAX_COVERED_HOLIDAY_YEAR, FORECAST_HOLIDAY_YEARS, checkHolidayCoverage, US_HOLIDAYS, HK_HOLIDAYS, A_SHARE_HOLIDAYS } from "../src/utils/marketHours.ts";
import { validateAndNormalizeProxyUrl, parseProxy, resetProxyCache, DEFAULT_REQUEST_TIMEOUT_MS, SYSTEM_PROXY_FALLBACK_TIMEOUT_MS, QUICK_PROXY_PROBE_TIMEOUT_MS, PORT_PROBE_TIMEOUT_MS, setCustomHttpExecutor } from "../src/services/network.ts";
import { getSystemProxyUrl, ProxyUrlValidationError } from "../src/utils/proxyUrl.ts";
import { isDisplayMasked, shouldAutoExitBossKey, canEmitUserFeedback, resolveMaskToggle, shouldBlockNodeCommand, MASKED_TOOLTIP_TEXT, resolveStockTooltip } from "../src/utils/maskState.ts";
import { setMaskSnapshotSource } from "../src/utils/feedback.ts";
import { AlertManager, DEFAULT_ALERT_COOLDOWN_MINUTES } from "../src/services/alertManager.ts";
import { SafeTradeService } from "../src/services/safeTradeService.ts";
import { AShareService } from "../src/services/aShareService.ts";
import { HKStockService } from "../src/services/hkStockService.ts";
import { USStockService } from "../src/services/usStockService.ts";
import { generateBackupData, validateBackupData } from "../src/utils/backupHelper.ts";
import {
  SECTION_DEFAULT_GROUP_NAMES,
} from "../src/utils/config.ts";
import {
  resetIpoCache,
  setCachedIpoForTesting,
} from "../src/services/ipoService.ts";
import { formatPrice } from "../src/ui/watchlistProvider.ts";
import { toDisplayPrice } from "../src/ui/statusBar.ts";
import { setFxRateFetcherForTesting } from "../src/services/fxRateService.ts";

void test("nls - package.json 占位符与语言包契约一致性", () => {
  // 防回归闸门：任何新增配置项 / 命令若忘记补 NLS 翻译，或误删既有翻译键，
  // 都会在此处立即红灯，杜绝「非中文环境下设置页与扩展描述全中文」的问题悄悄回归。
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const readJson = (rel: string) =>
    JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8").replace(/^\uFEFF/, ""));

  const pkg = readJson("package.json");
  const en = readJson("package.nls.json");
  const zh = readJson("package.nls.zh-cn.json");

  // 1. 两个语言包的键集合必须完全一致，否则某一语言会出现「缺翻译」的裸键名
  assert.deepStrictEqual(
    Object.keys(zh).sort(),
    Object.keys(en).sort(),
    "package.nls.json 与 package.nls.zh-cn.json 的键集合必须完全一致"
  );

  // 2. 递归收集 package.json 中所有 %key% 占位符
  const placeholders = new Set<string>();
  const walk = (val: unknown): void => {
    if (typeof val === "string") {
      const matched = val.match(/^%([^%]+)%$/);
      if (matched) placeholders.add(matched[1]);
    } else if (Array.isArray(val)) {
      val.forEach(walk);
    } else if (val && typeof val === "object") {
      Object.values(val as Record<string, unknown>).forEach(walk);
    }
  };
  walk(pkg);

  // 3. 每个占位符都必须能在两个语言包中解析出文案
  for (const key of placeholders) {
    assert.ok(key in en, `占位符 %${key}% 在 package.nls.json 中缺失`);
    assert.ok(key in zh, `占位符 %${key}% 在 package.nls.zh-cn.json 中缺失`);
  }

  // 4. 反向检查：语言包中不得残留从未被引用的死键（如已移除命令的幽灵翻译）
  const orphans = Object.keys(en).filter((k) => !placeholders.has(k));
  assert.deepStrictEqual(orphans, [], `语言包中存在未被 package.json 引用的死键：${orphans.join(", ")}`);

  // 5. 全部配置描述与枚举项说明必须走占位符，不得残留中文字面量（R2026-12-P2-3）
  const configProps = pkg.contributes.configuration.properties as Record<
    string,
    { description: string; enumDescriptions?: string[] }
  >;
  let enumDescriptionCount = 0;
  for (const key of Object.keys(configProps)) {
    assert.match(
      String(configProps[key].description),
      /^%[^%]+%$/,
      `配置项 ${key} 的 description 必须使用 %key% 占位符，以便多语言环境正确显示`
    );
    for (const desc of configProps[key].enumDescriptions ?? []) {
      enumDescriptionCount++;
      assert.match(
        String(desc),
        /^%[^%]+%$/,
        `配置项 ${key} 的 enumDescriptions 必须使用 %key% 占位符，以便非中文环境正确显示`
      );
    }
  }
  assert.ok(
    enumDescriptionCount >= 19,
    `9 处 enumDescriptions 共 19 条文案必须全部保留并走 NLS，当前仅 ${enumDescriptionCount} 条`
  );

  // 6. 命令标题与顶层元信息同样必须接线到 NLS
  const commands = pkg.contributes.commands as Array<{ command: string; title: string }>;
  for (const cmd of commands) {
    assert.match(String(cmd.title), /^%[^%]+%$/, `命令 ${cmd.command} 的 title 必须使用 %key% 占位符`);
  }
  assert.strictEqual(pkg.displayName, "%displayName%", "顶层 displayName 必须使用 %displayName% 占位符");
  assert.strictEqual(pkg.description, "%description%", "顶层 description 必须使用 %description% 占位符");
});

void test("symbolIdentity - 真实源码逻辑校验", () => {
  // A股
  assert.strictEqual(isSameSymbol("sh600030", "600030"), true);
  assert.strictEqual(isSameSymbol("sh000001", "sz000001"), false);
  assert.strictEqual(normalizeSymbolKey("sh600030"), "sh600030");

  // 港股（前缀与前导0归一化）
  assert.strictEqual(isSameSymbol("hk00700", "00700"), true);
  assert.strictEqual(isSameSymbol("hk700", "00700"), true);
  assert.strictEqual(normalizeSymbolKey("hk00700"), "hk700");
  assert.strictEqual(normalizeSymbolKey("00700"), "hk700");

  // 美股（点号与下划线，及真实 US 开头代码 USB/USM/USFD/USA 与 B/M/A 防冲突）
  assert.strictEqual(isSameSymbol("us.AAPL", "AAPL"), true);
  assert.strictEqual(isSameSymbol("us_TSLA", "tsla"), true);
  assert.strictEqual(normalizeSymbolKey("us.AAPL"), "aapl");
  assert.strictEqual(normalizeSymbolKey("AAPL"), "aapl");
  assert.strictEqual(normalizeSymbolKey("USB"), "usb");
  assert.strictEqual(normalizeSymbolKey("B"), "b");
  assert.strictEqual(normalizeSymbolKey("us.USB"), "usb");
  assert.strictEqual(isSameSymbol("USB", "B"), false);
  assert.strictEqual(isSameSymbol("USB", "us.USB"), true);
  assert.strictEqual(isSameSymbol("B", "us.B"), true);
  assert.strictEqual(isSameSymbol("USA", "A"), false);
  assert.strictEqual(isSameSymbol("USM", "M"), false);

  // 3字母美股腾讯格式 (usAMD, usNET, usTSM, usARM) 与裸代码互认及规范化
  assert.strictEqual(isSameSymbol("usAMD", "AMD"), true);
  assert.strictEqual(isSameSymbol("usNET", "NET"), true);
  assert.strictEqual(isSameSymbol("usTSM", "TSM"), true);
  assert.strictEqual(isSameSymbol("usARM", "ARM"), true);
  assert.strictEqual(normalizeSymbolKey("usAMD"), "amd");
  assert.strictEqual(normalizeSymbolKey("usNET"), "net");
  assert.strictEqual(normalizeSymbolKey("usTSM"), "tsm");

  // 美股类股（BRK.B, BF.B, BRK-B）与腾讯 us 前缀互通
  assert.strictEqual(isSameSymbol("BRK.B", "usBRK.B"), true);
  assert.strictEqual(isSameSymbol("BRK.B", "BRK-B"), true);
  assert.strictEqual(isSameSymbol("BF.B", "usBF.B"), true);
  // 类股点号是身份的一部分：保留点号，避免 BRK.B 与 BRKB / BRK.A 归一撞车（§5.5）
  assert.strictEqual(normalizeSymbolKey("BRK.B"), "brk.b");
  assert.strictEqual(normalizeSymbolKey("usBRK.B"), "brk.b");
  assert.strictEqual(normalizeSymbolKey("BRK-B"), "brk.b");
  assert.strictEqual(normalizeSymbolKey("BF.B"), "bf.b");
  assert.notStrictEqual(normalizeSymbolKey("BRK.B"), normalizeSymbolKey("BRKB"));
  assert.notStrictEqual(normalizeSymbolKey("BRK.B"), normalizeSymbolKey("BRK.A"));
  assert.strictEqual(normalizeSymbolKey("usARM"), "arm");

  // 加密货币
  assert.strictEqual(isSameSymbol("BTCUSDT", "btcusdt"), true);
  assert.strictEqual(normalizeSymbolKey("BTCUSDT"), "btcusdt");
  assert.strictEqual(isSameSymbol("SOL/USDT", "SOLUSDT"), true);
  assert.strictEqual(normalizeSymbolKey("SOL/USDT"), "solusdt");
});

void test("inputValidator - 真实源码输入识别与非法拦截", () => {
  // A股
  const a1 = validateAndParseInput("600519");
  assert.strictEqual(a1.parsed?.symbol, "sh600519");
  assert.strictEqual(a1.parsed?.type, "A_SHARE");

  const a2 = validateAndParseInput("000001");
  assert.strictEqual(a2.parsed?.symbol, "sz000001");

  // 港股
  const hk1 = validateAndParseInput("00700");
  assert.strictEqual(hk1.parsed?.symbol, "hk00700");
  assert.strictEqual(hk1.parsed?.type, "HK_STOCK");

  const hk2 = validateAndParseInput("hk700");
  assert.strictEqual(hk2.parsed?.symbol, "hk00700");
  assert.strictEqual(hk2.parsed?.type, "HK_STOCK");

  // 美股与加密货币
  const us1 = validateAndParseInput("AAPL");
  assert.strictEqual(us1.parsed?.symbol, "AAPL");
  assert.strictEqual(us1.parsed?.type, "US_STOCK");

  const c1 = validateAndParseInput("BTCUSDT");
  assert.strictEqual(c1.parsed?.symbol, "BTCUSDT");
  assert.strictEqual(c1.parsed?.type, "CRYPTO");

  const cBtc = validateAndParseInput("BTC");
  assert.strictEqual(cBtc.parsed?.symbol, "BTCUSDT", "BTC 输入自动规范化为 BTCUSDT");
  assert.strictEqual(cBtc.parsed?.type, "CRYPTO", "BTC 输入首选类型应为 CRYPTO");
  assert.strictEqual(cBtc.parsed?.defaultGroup, "加密货币", "BTC 输入首选分组应为 加密货币");
  assert.strictEqual(cBtc.parsed?.alternativeGroup, "美股");
  assert.strictEqual(cBtc.parsed?.alternativeType, "US_STOCK");

  // EVM 合约地址
  const evm = validateAndParseInput("0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c");
  assert.strictEqual(evm.parsed?.type, "ALPHA_TOKEN");
  assert.strictEqual(isContractAddress("0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"), true);

  // Solana 合约地址（测试以 sh 或 6位纯数字开头的边缘场景）
  const solWithSh = "shW7kF3Yc3pA9nL5xK8vQ2mR4tZ6jE1uB7hN9sC3wP2";
  const solWithNum = "688888F3Yc3pA9nL5xK8vQ2mR4tZ6jE1uB7hN9sC3wP2";
  assert.strictEqual(isContractAddress(solWithSh), true);
  assert.strictEqual(isContractAddress(solWithNum), true);
  assert.strictEqual(validateAndParseInput(solWithSh).parsed?.type, "ALPHA_TOKEN");
  assert.strictEqual(validateAndParseInput(solWithNum).parsed?.type, "ALPHA_TOKEN");

  // 腾讯前缀美股（如 usAMD, usNET）保留小写 us
  const usAmd = validateAndParseInput("usAMD");
  assert.strictEqual(usAmd.parsed?.symbol, "usAMD");
  assert.strictEqual(usAmd.parsed?.type, "US_STOCK");

  const usNet = validateAndParseInput("usNET");
  assert.strictEqual(usNet.parsed?.symbol, "usNET");

  // 美股类股（BRK.B, BRK-B, BF.B, us.BRK.B）测试
  const brkb = validateAndParseInput("BRK.B");
  assert.strictEqual(brkb.parsed?.symbol, "BRK.B");
  assert.strictEqual(brkb.parsed?.type, "US_STOCK");
  assert.strictEqual(brkb.parsed?.defaultGroup, "美股");

  const brkbDash = validateAndParseInput("BRK-B");
  assert.strictEqual(brkbDash.parsed?.symbol, "BRK.B");
  assert.strictEqual(brkbDash.parsed?.type, "US_STOCK");

  const bfb = validateAndParseInput("BF.B");
  assert.strictEqual(bfb.parsed?.symbol, "BF.B");
  assert.strictEqual(bfb.parsed?.type, "US_STOCK");

  const usBrkb = validateAndParseInput("us.BRK.B");
  assert.strictEqual(usBrkb.parsed?.symbol, "usBRK.B");
  assert.strictEqual(usBrkb.parsed?.type, "US_STOCK");

  // 加密货币 US 开头币对测试（防止被误判为美股）
  const usdcUsdt = validateAndParseInput("USDCUSDT");
  assert.strictEqual(usdcUsdt.parsed?.symbol, "USDCUSDT");
  assert.strictEqual(usdcUsdt.parsed?.type, "CRYPTO");

  const usdtTry = validateAndParseInput("USDTTRY");
  assert.strictEqual(usdtTry.parsed?.symbol, "USDTTRY");
  assert.strictEqual(usdtTry.parsed?.type, "CRYPTO");

  const usd1Usdt = validateAndParseInput("USD1USDT");
  assert.strictEqual(usd1Usdt.parsed?.symbol, "USD1USDT");
  assert.strictEqual(usd1Usdt.parsed?.type, "CRYPTO");

  // 异常拦截（如 4 位纯数字非法输入）
  const errNum = validateAndParseInput("1234");
  assert.ok(errNum.error);
});

void test("marketHours - 真实源码时区与交易时段计算", () => {
  // 1. 测试北京时间 UTC 转换
  const mondayUtc = new Date("2026-09-07T02:00:00Z"); // UTC 02:00 -> 北京时间周一 10:00 (开市)
  const beijingParts = getZonedTimeParts(beijingFormatter, mondayUtc);
  assert.strictEqual(beijingParts.day, 1); // Mon
  assert.strictEqual(beijingParts.totalMinutes, 10 * 60);
  assert.strictEqual(isAShareMarketOpen(mondayUtc), true);
  assert.strictEqual(isHKMarketOpen(mondayUtc), true);

  // 2. 测试周末闭市
  const sundayUtc = new Date("2026-09-06T04:00:00Z"); // 周日
  assert.strictEqual(isAShareMarketOpen(sundayUtc), false);
  assert.strictEqual(isHKMarketOpen(sundayUtc), false);
  assert.strictEqual(isUSMarketOpen(sundayUtc), false);

  // 3. 测试美股交易时段（美东时间周一 10:30，UTC 14:30 处于夏令时常规时段）
  const usTradingUtc = new Date("2026-09-14T14:30:00Z");
  const nyParts = getZonedTimeParts(newYorkFormatter, usTradingUtc);
  assert.strictEqual(nyParts.day, 1); // Mon
  assert.strictEqual(nyParts.totalMinutes, 10 * 60 + 30);
  assert.strictEqual(isUSMarketOpen(usTradingUtc), true);
});

void test("normalizeUSCode - 美股代码规范化与防双重前缀", () => {
  // 3字母带腾讯前缀：绝对不可变成 usUSAMD / usUSNET / usUSTSM / usUSARM
  assert.strictEqual(normalizeUSCode("usAMD"), "usAMD");
  assert.strictEqual(normalizeUSCode("usNET"), "usNET");
  assert.strictEqual(normalizeUSCode("usTSM"), "usTSM");
  assert.strictEqual(normalizeUSCode("usARM"), "usARM");

  // 4字母及长代码
  assert.strictEqual(normalizeUSCode("usAAPL"), "usAAPL");
  assert.strictEqual(normalizeUSCode("usNVDA"), "usNVDA");
  assert.strictEqual(normalizeUSCode("usIXIC"), "usIXIC");

  // 裸 ticker 补齐 us 前缀
  assert.strictEqual(normalizeUSCode("AMD"), "usAMD");
  assert.strictEqual(normalizeUSCode("AAPL"), "usAAPL");
  assert.strictEqual(normalizeUSCode("B"), "usB");
  assert.strictEqual(normalizeUSCode("USB"), "usUSB");
  assert.strictEqual(normalizeUSCode("USM"), "usUSM");
  assert.strictEqual(normalizeUSCode("USFD"), "usUSFD");

  // 带点号
  assert.strictEqual(normalizeUSCode(".IXIC"), "usIXIC");
  assert.strictEqual(normalizeUSCode("us.AMD"), "usAMD");
  assert.strictEqual(normalizeUSCode("us.USB"), "usUSB");

  // 美股类股（BRK.B, BRK-B, BF.B, usBRK.B, us.BRK.B）
  assert.strictEqual(normalizeUSCode("BRK.B"), "usBRK.B");
  assert.strictEqual(normalizeUSCode("BRK-B"), "usBRK.B");
  assert.strictEqual(normalizeUSCode("BF.B"), "usBF.B");
  assert.strictEqual(normalizeUSCode("usBRK.B"), "usBRK.B");
  assert.strictEqual(normalizeUSCode("us.BRK.B"), "usBRK.B");
});

void test("bossKeyActive - 老板键状态与脱敏逻辑守卫校验（真实生产函数）", () => {
  // 1. 常规模式：取决于用户配置 maskMode
  assert.strictEqual(isDisplayMasked(false, false), false);
  assert.strictEqual(isDisplayMasked(false, true), true);

  // 2. 老板键激活中：无论用户配置中的 maskMode 为 true 还是 false，始终强制脱敏为 true
  assert.strictEqual(isDisplayMasked(true, false), true);
  assert.strictEqual(isDisplayMasked(true, true), true);
});

void test("bossKeyActive - 重新打开看板自动解除专注模式（杜绝 Alt+K 静默失效回归）", () => {
  // 1. 仅在「视图可见 + 老板键激活」双前提同时成立时才允许自动解除
  assert.strictEqual(shouldAutoExitBossKey(true, true), true);

  // 2. 视图不可见时严禁解除，防止行情在隐身期意外暴露
  assert.strictEqual(shouldAutoExitBossKey(false, true), false);

  // 3. 老板键未激活时无需解除（保持幂等，杜绝重复复位引发状态抖动）
  assert.strictEqual(shouldAutoExitBossKey(true, false), false);
  assert.strictEqual(shouldAutoExitBossKey(false, false), false);

  // 4. 交叉时序回归：解除老板键后，maskMode 必须重新成为唯一决定因素
  const userMaskMode = true;
  assert.strictEqual(isDisplayMasked(true, userMaskMode), true, "老板键未解除时一票否决，界面必须保持脱敏");
  assert.strictEqual(isDisplayMasked(false, userMaskMode), true, "解除老板键后应遵循用户 maskMode 配置（仍为脱敏）");
  assert.strictEqual(isDisplayMasked(false, false), false, "解除老板键且关闭简洁模式后，必须恢复真实行情展示");
});

void test("bossKeyActive - 专注模式静默守卫（状态栏消息 / 信息提示 / 设置面板统一收口）", () => {
  // 1. 专注模式激活期间必须完全静默：任何 UI 回显（含「已隐蔽」这句本身）都是暴露源
  assert.strictEqual(canEmitUserFeedback(true), false);

  // 2. 非专注态放行，保证常规操作的状态栏提示不受影响
  assert.strictEqual(canEmitUserFeedback(false), true);

  // 3. 回归锚定：老板键一票否决脱敏 + 静默守卫必须同时成立（二者是一对协同约束）
  assert.strictEqual(isDisplayMasked(true, false), true);
  assert.strictEqual(canEmitUserFeedback(true), false);
});

void test("bossKeyActive - Alt+K 语义决议（杜绝专注态下显示开关静默失效）", () => {
  // 1. 常规态：保持纯粹的取反语义，与历史行为完全一致
  assert.deepStrictEqual(resolveMaskToggle(false, false), {
    exitBossKey: false,
    nextMaskMode: true,
    requiresConfigWrite: true,
  });
  assert.deepStrictEqual(resolveMaskToggle(false, true), {
    exitBossKey: false,
    nextMaskMode: false,
    requiresConfigWrite: true,
  });

  // 2. 专注态：语义归属为「退出专注模式 + 关闭打码」，而非单纯翻转配置
  assert.deepStrictEqual(resolveMaskToggle(true, false), {
    exitBossKey: true,
    nextMaskMode: false,
    requiresConfigWrite: false, // maskMode 本就为 false，无需落盘，避免无谓的配置变更事件
  });
  assert.deepStrictEqual(resolveMaskToggle(true, true), {
    exitBossKey: true,
    nextMaskMode: false,
    requiresConfigWrite: true, // maskMode 原为 true，需落盘归零
  });

  // 3. 交叉验证：执行决议后界面必须恢复真实行情（专注态下不再静默失效）
  for (const currentMaskMode of [false, true]) {
    const plan = resolveMaskToggle(true, currentMaskMode);
    assert.strictEqual(plan.exitBossKey, true, "专注态下的任何 Alt+K 都必须先解除隐身");
    assert.strictEqual(
      isDisplayMasked(!plan.exitBossKey, plan.nextMaskMode),
      false,
      "决议执行后必须恢复真实行情展示"
    );
  }
});

void test("resolveStockTooltip - 自选列表脱敏态 Tooltip 安全收敛与惰性求值", () => {
  let builderCalled = false;
  const mockCardBuilder = () => {
    builderCalled = true;
    return { value: "### 贵州茅台 (sh600519)\n| 最新价格 | ¥1850.00 |" };
  };

  // 1. 脱敏态 (masked: true)：强制收敛为无害静态文本，且绝对不触发卡片构建函数
  builderCalled = false;
  const maskedTooltip = resolveStockTooltip(true, mockCardBuilder);
  assert.strictEqual(maskedTooltip, MASKED_TOOLTIP_TEXT);
  assert.strictEqual(builderCalled, false, "脱敏态下不得调用卡片构建回调，杜绝性能损耗与内存分配");
  assert.ok(!String(maskedTooltip).includes("贵州茅台"), "脱敏 Tooltip 严禁泄露标的真实名称");
  assert.ok(!String(maskedTooltip).includes("sh600519"), "脱敏 Tooltip 严禁泄露标的代码");
  assert.ok(!String(maskedTooltip).includes("1850"), "脱敏 Tooltip 严禁泄露财务价格指标");

  // 2. 常规态 (masked: false)：正常调用卡片构建回调并返回卡片对象
  builderCalled = false;
  const normalTooltip = resolveStockTooltip(false, mockCardBuilder);
  assert.strictEqual(builderCalled, true, "常规态下必须执行卡片构建回调");
  assert.deepStrictEqual(normalTooltip, { value: "### 贵州茅台 (sh600519)\n| 最新价格 | ¥1850.00 |" });

  // 3. 与 isDisplayMasked 联动真值表交叉验证（老板键与 maskMode 协同）
  const scenarios = [
    { bossKeyActive: true,  userMaskMode: false, expectMasked: true },
    { bossKeyActive: true,  userMaskMode: true,  expectMasked: true },
    { bossKeyActive: false, userMaskMode: true,  expectMasked: true },
    { bossKeyActive: false, userMaskMode: false, expectMasked: false },
  ];

  for (const s of scenarios) {
    const masked = isDisplayMasked(s.bossKeyActive, s.userMaskMode);
    assert.strictEqual(masked, s.expectMasked);
    let called = false;
    const res = resolveStockTooltip(masked, () => {
      called = true;
      return "CARD_CONTENT";
    });
    if (s.expectMasked) {
      assert.strictEqual(res, MASKED_TOOLTIP_TEXT);
      assert.strictEqual(called, false);
    } else {
      assert.strictEqual(res, "CARD_CONTENT");
      assert.strictEqual(called, true);
    }
  }
});

void test("shouldBlockNodeCommand - 命令面板入口（pinToTop / removeItem / setAlert）脱敏态拦截守卫", () => {
  // 命令面板触发的这三个入口在无 node 分支时会展示含真实名称/代码/现价的 QuickPick。
  // 防御策略：只要老板键激活，或在无 node 时 maskMode 开启，即静默拒绝防自曝；有 node 传入（右键菜单）在 maskMode 下正常放行。
  const scenarios = [
    { bossKeyActive: true,  maskMode: false, hasNode: false, shouldBlock: true,  desc: "老板键激活（无 node）" },
    { bossKeyActive: true,  maskMode: false, hasNode: true,  shouldBlock: true,  desc: "老板键激活（有 node）" },
    { bossKeyActive: false, maskMode: true,  hasNode: false, shouldBlock: true,  desc: "简洁展示模式开启（无 node，命令面板入口）" },
    { bossKeyActive: false, maskMode: true,  hasNode: true,  shouldBlock: false, desc: "简洁展示模式开启（有 node，自选树右键入口）" },
    { bossKeyActive: true,  maskMode: true,  hasNode: false, shouldBlock: true,  desc: "老板键 + 简洁模式同时激活（无 node）" },
    { bossKeyActive: true,  maskMode: true,  hasNode: true,  shouldBlock: true,  desc: "老板键 + 简洁模式同时激活（有 node）" },
    { bossKeyActive: false, maskMode: false, hasNode: false, shouldBlock: false, desc: "常规未脱敏态（无 node）" },
    { bossKeyActive: false, maskMode: false, hasNode: true,  shouldBlock: false, desc: "常规未脱敏态（有 node）" },
  ];

  for (const s of scenarios) {
    const blocked = shouldBlockNodeCommand(s.bossKeyActive, s.maskMode, s.hasNode);
    assert.strictEqual(blocked, s.shouldBlock, `${s.desc} 时入口应${s.shouldBlock ? "被拦截" : "放行"}`);
  }
});

void test("proxyUrl - 代理地址规范化与协议纠偏", () => {
  // 1. 本地 https 纠偏为 http（杜绝 EPROTO；本地明文无害，保留容错）
  assert.strictEqual(validateAndNormalizeProxyUrl("https://127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.strictEqual(validateAndNormalizeProxyUrl("https://localhost:10808"), "http://localhost:10808");

  // 2. 本地 socks5 / socks 剥离协议并规整为可用 http 代理形式（杜绝静默降级为 10808）
  assert.strictEqual(validateAndNormalizeProxyUrl("socks5://127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.strictEqual(validateAndNormalizeProxyUrl("socks://127.0.0.1:2080"), "http://127.0.0.1:2080");

  // 3. 无协议裸 host:port
  assert.strictEqual(validateAndNormalizeProxyUrl("127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.strictEqual(validateAndNormalizeProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");

  // 4. 远程带认证的 HTTP 代理必须明确拒绝（凭据将明文传输，S-3）
  assert.throws(
    () => validateAndNormalizeProxyUrl("http://user:pass@proxy.corp.com:8080"),
    ProxyUrlValidationError
  );

  // 5. 远程不带端口时采用工业标准 8080（无认证，允许）
  assert.strictEqual(validateAndNormalizeProxyUrl("http://proxy.corp.com"), "http://proxy.corp.com:8080");

  // 5b. 远程不安全协议（https / socks）必须明确拒绝，绝不静默降级（P-1）
  assert.throws(
    () => validateAndNormalizeProxyUrl("https://proxy.corp.com:8080"),
    ProxyUrlValidationError
  );
  assert.throws(
    () => validateAndNormalizeProxyUrl("socks5://proxy.corp.com:1080"),
    ProxyUrlValidationError
  );
  assert.throws(
    () => validateAndNormalizeProxyUrl("socks://proxy.corp.com:2080"),
    ProxyUrlValidationError
  );

  // 6. 用户显式指定的各类代理端口必须严格忠实保留（杜绝历史 10808 哨兵篡改）
  const parsed10808 = parseProxy("http://127.0.0.1:10808");
  assert.strictEqual(parsed10808.port, 10808);
  assert.strictEqual(parsed10808.host, "127.0.0.1");

  const parsed7890 = parseProxy("http://127.0.0.1:7890");
  assert.strictEqual(parsed7890.port, 7890);

  const parsed2080 = parseProxy("http://127.0.0.1:2080");
  assert.strictEqual(parsed2080.port, 2080);

  // 7. 测试 resetProxyCache 能正确重置，在无系统代理环境变量时空值默认回退到 10808
  resetProxyCache();
  const originalHttpProxy = process.env.HTTP_PROXY;
  const originalHttpsProxy = process.env.HTTPS_PROXY;
  const originalAllProxy = process.env.ALL_PROXY;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;

  try {
    assert.strictEqual(validateAndNormalizeProxyUrl(""), "http://127.0.0.1:10808");

    // 8. 测试纯数字端口号解析
    assert.strictEqual(validateAndNormalizeProxyUrl("10808"), "http://127.0.0.1:10808");
    assert.strictEqual(validateAndNormalizeProxyUrl("7890"), "http://127.0.0.1:7890");
  } finally {
    if (originalHttpProxy !== undefined) process.env.HTTP_PROXY = originalHttpProxy;
    if (originalHttpsProxy !== undefined) process.env.HTTPS_PROXY = originalHttpsProxy;
    if (originalAllProxy !== undefined) process.env.ALL_PROXY = originalAllProxy;
  }
});

void test("getSystemProxyUrl - 操作系统环境变量代理自适应回退", () => {
  const savedEnv: Record<string, string | undefined> = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    ALL_PROXY: process.env.ALL_PROXY,
    all_proxy: process.env.all_proxy,
  };

  const clearProxyEnv = () => {
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
    resetProxyCache();
  };

  try {
    // 1. 无环境变量时返回 undefined
    clearProxyEnv();
    assert.strictEqual(getSystemProxyUrl(), undefined);
    assert.strictEqual(validateAndNormalizeProxyUrl(""), "http://127.0.0.1:10808");

    // 2. 支持 HTTPS_PROXY 标准环境变量
    clearProxyEnv();
    process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
    assert.strictEqual(getSystemProxyUrl(), "http://127.0.0.1:7890");
    assert.strictEqual(validateAndNormalizeProxyUrl(""), "http://127.0.0.1:7890");

    // 3. 支持小写 http_proxy 与局域网/软路由 IP 代理
    clearProxyEnv();
    process.env.http_proxy = "http://192.168.1.100:7890";
    assert.strictEqual(getSystemProxyUrl(), "http://192.168.1.100:7890");
    assert.strictEqual(validateAndNormalizeProxyUrl(""), "http://192.168.1.100:7890");

    // 4. 支持 ALL_PROXY 及其 socks5 协议规整化
    clearProxyEnv();
    process.env.ALL_PROXY = "socks5://127.0.0.1:1080";
    assert.strictEqual(getSystemProxyUrl(), "http://127.0.0.1:1080");
    assert.strictEqual(validateAndNormalizeProxyUrl(""), "http://127.0.0.1:1080");

    // 5. 用户显式配置具有最高优先级（即使配置了系统环境变量，用户自定义端口仍获优先）
    assert.strictEqual(validateAndNormalizeProxyUrl("7897"), "http://127.0.0.1:7897");
    assert.strictEqual(validateAndNormalizeProxyUrl("http://127.0.0.1:2080"), "http://127.0.0.1:2080");
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) {
        process.env[k] = v;
      } else {
        delete process.env[k];
      }
    }
    resetProxyCache();
  }
});

void test("resolveItemAssetType & 分组板块判定策略（先看 item.type，彻底杜绝组名子串误伤）", () => {
  // 1. 显式 type 拥有最高裁决权（First-Class Citizen）
  assert.strictEqual(resolveItemAssetType({ symbol: "BTCUSDT", type: "CRYPTO" }, "crypto-us"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "ETHUSDT", type: "CRYPTO" }, "USDT仓位"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "SOLUSDT", type: "CRYPTO" }, "我的HK账户"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "AAPL", type: "US_STOCK" }, "USDT仓位"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "00700", type: "HK_STOCK" }, "美股自选"), "HK_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "600519", type: "A_SHARE" }, "我的港股"), "A_SHARE");

  // 2. 无显式 type 时，特征与上下文启发兜底
  assert.strictEqual(resolveItemAssetType({ symbol: "BTCUSDT" }, "临时组"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "00700" }, "临时组"), "HK_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "600519" }, "临时组"), "A_SHARE");
  assert.strictEqual(resolveItemAssetType({ symbol: "AAPL" }, "临时组"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "BRK.B" }, "临时组"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "BF.B" }, "临时组"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "BRK-B" }, "临时组"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "0x28cd1fc7b6eebf46b59001ff49c9d14f8bb97777" }, "临时组"), "ALPHA_TOKEN");

  // 3. 空组名场景启发（组内无 item 时）
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "USDT仓位"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "crypto-us"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "我的HK账户"), "HK_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "美股精选"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "A股主板"), "A_SHARE");

  // 4. 中立空组（无 item，组名无特定市场关键词）返回 undefined，不被误绑至 CRYPTO，权重归 100
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "自选"), undefined);
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "默认分组"), undefined);
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "我的关注"), undefined);

  // 5. 无 type 时，代码绝对强特征必须超越组名（物理属性优先，杜绝组名反客为主）
  assert.strictEqual(resolveItemAssetType({ symbol: "sh600519" }, "Binance长线"), "A_SHARE");
  assert.strictEqual(resolveItemAssetType({ symbol: "hk00700" }, "crypto-us"), "HK_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "usAAPL" }, "Binance长线"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "sh600519" }, "我的HK账户"), "A_SHARE");
  assert.strictEqual(resolveItemAssetType({ symbol: "600519" }, "美股精选"), "A_SHARE");
  assert.strictEqual(resolveItemAssetType({ symbol: "00700" }, "币安现货"), "HK_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: ".DJI" }, "A股主板"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "BTCUSDT" }, "A股主板"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" }, "美股精选"), "ALPHA_TOKEN");

  // 6. 特别校验：以 US 开头的真实币对（如 USTCUSDT, USDPUSDT, USUALUSDT）必须判定为 CRYPTO，彻底免疫美股 us 前缀截胡
  assert.strictEqual(resolveItemAssetType({ symbol: "USTCUSDT" }, "美股精选"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "USTCUSDT" }, "临时组"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "USDPUSDT" }, "美股精选"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "USDPUSDT" }, "临时组"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "USUALUSDT" }, "美股精选"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "USDCUSDT" }, "美股精选"), "CRYPTO");
  assert.strictEqual(resolveItemAssetType({ symbol: "usAAPL" }, "临时组"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "usAMD" }, "临时组"), "US_STOCK");
  assert.strictEqual(resolveItemAssetType({ symbol: "us.NVDA" }, "临时组"), "US_STOCK");

  // 7. 非法 item 入口防御（null / undefined / 非字符串 symbol 不抛错）
  assert.strictEqual(resolveItemAssetType(null, "A股主板"), undefined);
  assert.strictEqual(resolveItemAssetType(undefined, "A股主板"), undefined);
  assert.strictEqual(resolveItemAssetType({ symbol: 123 as any }, "临时组"), undefined);
});

void test("getWatchlistFingerprint - 自选指纹与防重复全量网络请求校验", () => {
  // 1. 基准配置
  const baseWatchlist = {
    "A股": [
      { symbol: "sh600030", name: "中信证券", type: "A_SHARE" },
      { symbol: "sz000001", name: "平安银行", type: "A_SHARE" },
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "BTC", type: "CRYPTO" },
      { symbol: "ETHUSDT", name: "ETH", type: "CRYPTO" },
    ],
  };

  const baseFingerprint = getWatchlistFingerprint(baseWatchlist);
  assert.strictEqual(baseFingerprint, "btcusdt,ethusdt,sh600030,sz000001");

  // 2. 同组拖拽重排测试：[sh600030, sz000001] -> [sz000001, sh600030]，指纹必须严格不变（阻止无意义打网）
  const reorderedWatchlist = {
    "A股": [
      { symbol: "sz000001", name: "平安银行", type: "A_SHARE" },
      { symbol: "sh600030", name: "中信证券", type: "A_SHARE" },
    ],
    "Binance": [
      { symbol: "ETHUSDT", name: "ETH", type: "CRYPTO" },
      { symbol: "BTCUSDT", name: "BTC", type: "CRYPTO" },
    ],
  };
  assert.strictEqual(getWatchlistFingerprint(reorderedWatchlist), baseFingerprint);

  // 3. 跨组移动测试：将 sh600030 挪到新分组 "自选1"，总监控集合不变，指纹必须严格不变
  const crossGroupWatchlist = {
    "A股": [
      { symbol: "sz000001", name: "平安银行", type: "A_SHARE" },
    ],
    "自选1": [
      { symbol: "sh600030", name: "中信证券", type: "A_SHARE" },
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "BTC", type: "CRYPTO" },
      { symbol: "ETHUSDT", name: "ETH", type: "CRYPTO" },
    ],
  };
  assert.strictEqual(getWatchlistFingerprint(crossGroupWatchlist), baseFingerprint);

  // 4. 大小写与首尾多余空白脱敏
  const messyWatchlist = {
    "A股": [
      { symbol: " SH600030  " },
      { symbol: "sz000001" },
    ],
    "Binance": [
      { symbol: "btcusdt" },
      { symbol: " ethusdt " },
    ],
  };
  assert.strictEqual(getWatchlistFingerprint(messyWatchlist), baseFingerprint);

  // 5. 组内重复标的去重
  const duplicateWatchlist = {
    "A股": [
      { symbol: "sh600030" },
      { symbol: "sh600030" },
      { symbol: "sz000001" },
    ],
    "Binance": [
      { symbol: "BTCUSDT" },
      { symbol: "ETHUSDT" },
    ],
  };
  assert.strictEqual(getWatchlistFingerprint(duplicateWatchlist), baseFingerprint);

  // 6. 新增标的：加入 SOLUSDT，指纹必须改变（正确触发重新打网）
  const addedWatchlist = {
    ...baseWatchlist,
    "Binance": [
      ...baseWatchlist["Binance"],
      { symbol: "SOLUSDT", name: "SOL", type: "CRYPTO" },
    ],
  };
  assert.notStrictEqual(getWatchlistFingerprint(addedWatchlist), baseFingerprint);
  assert.strictEqual(getWatchlistFingerprint(addedWatchlist), "btcusdt,ethusdt,sh600030,solusdt,sz000001");

  // 7. 删除标的：移除 sz000001，指纹必须改变
  const removedWatchlist = {
    "A股": [
      { symbol: "sh600030", name: "中信证券", type: "A_SHARE" },
    ],
    "Binance": baseWatchlist["Binance"],
  };
  assert.notStrictEqual(getWatchlistFingerprint(removedWatchlist), baseFingerprint);
  assert.strictEqual(getWatchlistFingerprint(removedWatchlist), "btcusdt,ethusdt,sh600030");

  // 8. 边界条件容错：空对象、空分组、空 symbol
  assert.strictEqual(getWatchlistFingerprint({}), "");
  assert.strictEqual(getWatchlistFingerprint({ "空组": [], "另一组": [{ symbol: "" }] }), "");

  // 9. 脏数据防御：null 元素、非字符串 symbol 不抛错，仍能提取合法标的
  assert.strictEqual(
    getWatchlistFingerprint({ "A股": [null, { symbol: 123 }, { symbol: "sh600030" }] }),
    "sh600030"
  );

  // 10. 纯字符串标的兼容：纯字符串数组与对象混合配置均可提取指纹
  assert.strictEqual(
    getWatchlistFingerprint({ "A股": ["sh600030", { symbol: "sz000001" }], "美股": ["AAPL"] }),
    "aapl,sh600030,sz000001"
  );
});

void test("reorderWatchlist - 自选标的同组重排与跨组位移测试", () => {
  const initList = () => ({
    "A股": [
      { symbol: "sh600030", name: "中信证券" },
      { symbol: "sz000839", name: "国安股份" },
      { symbol: "sz002385", name: "大北农" },
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "BTC" },
      { symbol: "ETHUSDT", name: "ETH" },
    ],
  });

  // 1. 同组向下拖拽：把 sh600030 拖到 sz000839 后面
  const downRes = reorderWatchlist(initList(), "A股", "sh600030", "A股", "sz000839");
  assert.ok(downRes);
  assert.deepStrictEqual(downRes["A股"].map((x) => x.symbol), ["sz000839", "sh600030", "sz002385"]);

  // 2. 同组向上拖拽：把 sz002385 拖到 sh600030 前面
  const upRes = reorderWatchlist(initList(), "A股", "sz002385", "A股", "sh600030");
  assert.ok(upRes);
  assert.deepStrictEqual(upRes["A股"].map((x) => x.symbol), ["sz002385", "sh600030", "sz000839"]);

  // 3. 拖到组名（targetSymbol 未传）：将 sz002385 拖到组名置顶
  const pinRes = reorderWatchlist(initList(), "A股", "sz002385", "A股");
  assert.ok(pinRes);
  assert.deepStrictEqual(pinRes["A股"].map((x) => x.symbol), ["sz002385", "sh600030", "sz000839"]);

  // 4. 跨组拖拽拦截：禁止跨组移动到其它组，必须返回 null
  const crossRes = reorderWatchlist(initList(), "A股", "sh600030", "Binance", "ETHUSDT");
  assert.strictEqual(crossRes, null);

  // 5. 跨组拖拽到其他组名拦截：必须返回 null
  const crossAppend = reorderWatchlist(initList(), "A股", "sh600030", "Binance");
  assert.strictEqual(crossAppend, null);

  // 6. 异常与无效保护：源标的不存在、组不存在、拖到自己上面
  assert.strictEqual(reorderWatchlist(initList(), "不存在的组", "sh600030", "A股"), null);
  assert.strictEqual(reorderWatchlist(initList(), "A股", "non_existent", "A股", "sz000839"), null);
  assert.strictEqual(reorderWatchlist(initList(), "A股", "sh600030", "A股", "sh600030"), null);
});

void test("batchReorderWatchlist - 多选批量拖拽原子重排测试", () => {
  const initList = () => ({
    "A股": [
      { symbol: "sh600030", name: "中信证券" },
      { symbol: "sz000839", name: "国安股份" },
      { symbol: "sz002385", name: "大北农" },
      { symbol: "sh601398", name: "工商银行" },
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "BTC" },
      { symbol: "ETHUSDT", name: "ETH" },
      { symbol: "SOLUSDT", name: "SOL" },
    ],
  });

  // 1. 同组向下批量拖拽：将 [sh600030, sz000839] 拖到 sz002385 后面
  const downRes = batchReorderWatchlist(
    initList(),
    [
      { sourceGroup: "A股", sourceSymbol: "sh600030" },
      { sourceGroup: "A股", sourceSymbol: "sz000839" },
    ],
    "A股",
    "sz002385"
  );
  assert.ok(downRes);
  assert.deepStrictEqual(
    downRes["A股"].map((x) => x.symbol),
    ["sz002385", "sh600030", "sz000839", "sh601398"]
  );

  // 2. 同组向上批量拖拽：将 [sz002385, sh601398] 拖到 sh600030 前面
  const upRes = batchReorderWatchlist(
    initList(),
    [
      { sourceGroup: "A股", sourceSymbol: "sz002385" },
      { sourceGroup: "A股", sourceSymbol: "sh601398" },
    ],
    "A股",
    "sh600030"
  );
  assert.ok(upRes);
  assert.deepStrictEqual(
    upRes["A股"].map((x) => x.symbol),
    ["sz002385", "sh601398", "sh600030", "sz000839"]
  );

  // 3. 同组拖到组名（targetSymbol 未传）：整批置顶
  const pinRes = batchReorderWatchlist(
    initList(),
    [
      { sourceGroup: "A股", sourceSymbol: "sz000839" },
      { sourceGroup: "A股", sourceSymbol: "sh601398" },
    ],
    "A股"
  );
  assert.ok(pinRes);
  assert.deepStrictEqual(
    pinRes["A股"].map((x) => x.symbol),
    ["sz000839", "sh601398", "sh600030", "sz002385"]
  );

  // 4. 跨组批量拖拽拦截：禁止跨组移入其它组，必须返回 null
  const crossTargetRes = batchReorderWatchlist(
    initList(),
    [
      { sourceGroup: "A股", sourceSymbol: "sh600030" },
      { sourceGroup: "A股", sourceSymbol: "sz000839" },
    ],
    "Binance",
    "ETHUSDT"
  );
  assert.strictEqual(crossTargetRes, null);

  // 5. 跨组批量移动到其他组名拦截：必须返回 null
  const crossAppendRes = batchReorderWatchlist(
    initList(),
    [
      { sourceGroup: "A股", sourceSymbol: "sh600030" },
      { sourceGroup: "A股", sourceSymbol: "sz000839" },
    ],
    "Binance"
  );
  assert.strictEqual(crossAppendRes, null);

  // 6. 自拖拽保护（Self-drop guard）：目标标的本身在移动项中，必须返回 null 防止产生脏数据
  const selfDropRes = batchReorderWatchlist(
    initList(),
    [
      { sourceGroup: "A股", sourceSymbol: "sh600030" },
      { sourceGroup: "A股", sourceSymbol: "sz000839" },
    ],
    "A股",
    "sh600030"
  );
  assert.strictEqual(selfDropRes, null);

  // 7. 空项保护与非法目标组保护
  assert.strictEqual(batchReorderWatchlist(initList(), [], "A股"), null);
  assert.strictEqual(
    batchReorderWatchlist(initList(), [{ sourceGroup: "A股", sourceSymbol: "sh600030" }], "不存在的分组"),
    null
  );
  assert.strictEqual(
    batchReorderWatchlist(initList(), [{ sourceGroup: "不存在的组", sourceSymbol: "sh600030" }], "A股"),
    null
  );
});

void test("pruneQuoteCache - 活跃集对齐与死缓存回收测试 (Active-Set Prune)", () => {
  const activeWatchlist = {
    "A股": [
      { symbol: "sh600030", name: "中信证券" },
      { symbol: "sh600519", name: "贵州茅台" }, // 闭市标的，必须保留收盘价
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "BTC" },
    ],
    "Alpha": [
      { symbol: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", name: "WBNB", id: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" },
    ],
  };

  const quoteCache = new Map<string, any>();

  // 1. 灌入当前在自选中的标的缓存（含多别名注册）
  quoteCache.set("sh600030", { symbol: "sh600030", name: "中信证券", price: 28.5 });
  quoteCache.set("sh600519", { symbol: "sh600519", name: "贵州茅台", price: 1780.0 });
  quoteCache.set("btcusdt", { symbol: "BTCUSDT", name: "BTC", price: 65000 });
  quoteCache.set("BTCUSDT", { symbol: "BTCUSDT", name: "BTC", price: 65000 });
  // Alpha 代币合约与代币名
  quoteCache.set("0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", {
    symbol: "WBNB",
    id: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    price: 580,
  });
  quoteCache.set("WBNB", {
    symbol: "WBNB",
    id: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    price: 580,
  });

  // 2. 灌入历史死标的缓存（用户之前添加过、现已删除或替换的垃圾 Meme 币 / 旧股票）
  quoteCache.set("0x1111111111111111111111111111111111111111", {
    symbol: "DEADCOIN",
    id: "0x1111111111111111111111111111111111111111",
    price: 0.000001,
  });
  quoteCache.set("DEADCOIN", {
    symbol: "DEADCOIN",
    id: "0x1111111111111111111111111111111111111111",
    price: 0.000001,
  });
  quoteCache.set("sz000002", { symbol: "sz000002", name: "万科A", price: 9.2 });

  assert.strictEqual(quoteCache.size, 9);

  // 3. 执行活跃集对齐修剪
  const prunedCount = pruneQuoteCache(activeWatchlist, quoteCache);

  // 验证死缓存被彻底清理：0x1111..., DEADCOIN, sz000002 共 3 条
  assert.strictEqual(prunedCount, 3);
  assert.strictEqual(quoteCache.size, 6);

  // 验证死缓存完全不存在
  assert.strictEqual(quoteCache.has("0x1111111111111111111111111111111111111111"), false);
  assert.strictEqual(quoteCache.has("DEADCOIN"), false);
  assert.strictEqual(quoteCache.has("sz000002"), false);

  // 验证当前自选中的所有标的（包括闭市的贵州茅台、Alpha 合约与名称）均完整保留
  assert.strictEqual(quoteCache.get("sh600030")?.price, 28.5);
  assert.strictEqual(quoteCache.get("sh600519")?.price, 1780.0);
  assert.strictEqual(quoteCache.get("btcusdt")?.price, 65000);
  assert.strictEqual(quoteCache.get("BTCUSDT")?.price, 65000);
  assert.strictEqual(quoteCache.get("0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c")?.price, 580);
  assert.strictEqual(quoteCache.get("WBNB")?.price, 580);

  // 4. 测试一键清空自选场景：所有缓存必须被安全回收
  const prunedAllCount = pruneQuoteCache({}, quoteCache);
  assert.strictEqual(prunedAllCount, 6);
  assert.strictEqual(quoteCache.size, 0);

  // 5. 空 Map 容错保护
  assert.strictEqual(pruneQuoteCache(activeWatchlist, new Map()), 0);
});

void test("extractTargetsFromWatchlist - 标的分桶过滤与闭市跳过测试", () => {
  const mockWatchlist = {
    "混合自选": [
      { symbol: "sh600519", type: "A_SHARE" },
      { symbol: "00700", type: "HK_STOCK" },
      { symbol: "AAPL", type: "US_STOCK" },
      { symbol: "BTCUSDT", type: "CRYPTO" },
      { symbol: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", type: "ALPHA_TOKEN" },
    ],
    "美股专属": [
      { symbol: "TSLA", type: "US_STOCK" },
      { symbol: "NVDA", type: "US_STOCK" },
    ],
  };

  // 1. 全开状态分桶提取
  const allTargets = extractTargetsFromWatchlist(mockWatchlist);
  assert.deepStrictEqual(allTargets.funds, []);
  assert.deepStrictEqual(allTargets.aShares, ["sh600519"]);
  assert.deepStrictEqual(allTargets.hkStocks, ["00700"]);
  assert.deepStrictEqual(allTargets.usStocks, ["AAPL", "TSLA", "NVDA"]);
  assert.deepStrictEqual(allTargets.cryptos, ["BTCUSDT"]);
  assert.deepStrictEqual(allTargets.bscTokens, ["0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"]);

  // 2. 板块关闭测试：禁用 A 股与加密货币
  const disabledTargets = extractTargetsFromWatchlist(mockWatchlist, {
    enabled: { aShare: false, binance: false },
  });
  assert.deepStrictEqual(disabledTargets.funds, []);
  assert.deepStrictEqual(disabledTargets.aShares, []);
  assert.deepStrictEqual(disabledTargets.cryptos, []);
  assert.strictEqual(disabledTargets.usStocks.length, 3);
  assert.strictEqual(disabledTargets.hkStocks.length, 1);

  // 3. 闭市跳过测试：A 股闭市跳过，美股不跳过
  const marketClosedTargets = extractTargetsFromWatchlist(mockWatchlist, {
    skip: { aShare: true, usStock: false },
  });
  assert.deepStrictEqual(marketClosedTargets.aShares, []);
  assert.deepStrictEqual(marketClosedTargets.usStocks, ["AAPL", "TSLA", "NVDA"]);

  // 4. 特定分组提取：仅提取 "美股专属" 分组
  const groupSpecificTargets = extractTargetsFromWatchlist(mockWatchlist, {
    specificGroupName: "美股专属",
  });
  assert.deepStrictEqual(groupSpecificTargets.usStocks, ["TSLA", "NVDA"]);
  assert.deepStrictEqual(groupSpecificTargets.aShares, []);
  assert.deepStrictEqual(groupSpecificTargets.cryptos, []);

  // 5. 代理离线挂起跳过测试：skipBinance / skipAlpha
  const proxySuspendedTargets = extractTargetsFromWatchlist(mockWatchlist, {
    skip: { binance: true, alpha: true },
  });
  assert.deepStrictEqual(proxySuspendedTargets.cryptos, []);
  assert.deepStrictEqual(proxySuspendedTargets.bscTokens, []);
  assert.deepStrictEqual(proxySuspendedTargets.aShares, ["sh600519"]);
  assert.deepStrictEqual(proxySuspendedTargets.hkStocks, ["00700"]);
  assert.deepStrictEqual(proxySuspendedTargets.usStocks, ["AAPL", "TSLA", "NVDA"]);
});

void test("extractStatusBarQuotes - 底部状态栏49标的全量轮播与分板块开关即时过滤测试", () => {
  // 构建符合真实生产配置的 49 个预设标的 Watchlist
  // A股: 10, 港股: 6, 美股: 9, Binance: 12, Alpha: 12 = 49
  const defaultWatchlist = {
    "A股": [
      { symbol: "sh600030", name: "中信证券", type: "A_SHARE" },
      { symbol: "sz000839", name: "国安股份", type: "A_SHARE" },
      { symbol: "sz002385", name: "大北农", type: "A_SHARE" },
      { symbol: "sh603686", name: "福龙马", type: "A_SHARE" },
      { symbol: "sz002867", name: "周大生", type: "A_SHARE" },
      { symbol: "sh603031", name: "安孚科技", type: "A_SHARE" },
      { symbol: "sz000977", name: "浪潮信息", type: "A_SHARE" },
      { symbol: "sh688545", name: "兴福电子", type: "A_SHARE" },
      { symbol: "sh688584", name: "上海合晶", type: "A_SHARE" },
      { symbol: "sz301293", name: "三博脑科", type: "A_SHARE" },
    ],
    "港股": [
      { symbol: "hk06030", name: "中信证券", type: "HK_STOCK" },
      { symbol: "hk00700", name: "腾讯控股", type: "HK_STOCK" },
      { symbol: "hk03690", name: "美团-W", type: "HK_STOCK" },
      { symbol: "hk09988", name: "阿里巴巴-SW", type: "HK_STOCK" },
      { symbol: "hk00981", name: "中芯国际", type: "HK_STOCK" },
      { symbol: "hk01810", name: "小米集团-W", type: "HK_STOCK" },
    ],
    "美股": [
      { symbol: "usAAPL", name: "苹果", type: "US_STOCK" },
      { symbol: "usNVDA", name: "英伟达", type: "US_STOCK" },
      { symbol: "usTSLA", name: "特斯拉", type: "US_STOCK" },
      { symbol: "usNET", name: "Cloudflare", type: "US_STOCK" },
      { symbol: "usTSM", name: "台积电", type: "US_STOCK" },
      { symbol: "usAMD", name: "超威半导体", type: "US_STOCK" },
      { symbol: "usAVGO", name: "博通", type: "US_STOCK" },
      { symbol: "usARM", name: "安谋", type: "US_STOCK" },
      { symbol: "usIXIC", name: "纳斯达克综合指数", type: "US_STOCK" },
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "BTC/USDT", type: "CRYPTO" },
      { symbol: "ETHUSDT", name: "ETH/USDT", type: "CRYPTO" },
      { symbol: "ETCUSDT", name: "ETC/USDT", type: "CRYPTO" },
      { symbol: "SOLUSDT", name: "SOL/USDT", type: "CRYPTO" },
      { symbol: "BNBUSDT", name: "BNB/USDT", type: "CRYPTO" },
      { symbol: "ARBUSDT", name: "ARB/USDT", type: "CRYPTO" },
      { symbol: "OPUSDT", name: "OP/USDT", type: "CRYPTO" },
      { symbol: "APTUSDT", name: "APT/USDT", type: "CRYPTO" },
      { symbol: "DOGEUSDT", name: "DOGE/USDT", type: "CRYPTO" },
      { symbol: "ORDIUSDT", name: "ORDI/USDT", type: "CRYPTO" },
      { symbol: "ASTERUSDT", name: "ASTER/USDT", type: "CRYPTO" },
      { symbol: "LUNAUSDT", name: "LUNA/USDT", type: "CRYPTO" },
    ],
    "Alpha": [
      { symbol: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", name: "WBNB", type: "ALPHA_TOKEN" },
      { symbol: "0x55d398326f99059fF775485246999027B3197955", name: "USDT", type: "ALPHA_TOKEN" },
      { symbol: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", name: "USDC", type: "ALPHA_TOKEN" },
      { symbol: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", name: "ETH", type: "ALPHA_TOKEN" },
      { symbol: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", name: "BTCB", type: "ALPHA_TOKEN" },
      { symbol: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", name: "CAKE", type: "ALPHA_TOKEN" },
      { symbol: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", name: "BUSD", type: "ALPHA_TOKEN" },
      { symbol: "0x14016E85a25a55715135CE47bB891e4a1E4B9245", name: "XVS", type: "ALPHA_TOKEN" },
      { symbol: "0x570A5D26f7708833242CE6daC7601804157d3710", name: "BAKE", type: "ALPHA_TOKEN" },
      { symbol: "0x8f0528cE5eF7B51152A59745bEfDD91D97091d2F", name: "ALPACA", type: "ALPHA_TOKEN" },
      { symbol: "0x0D8Ce2A99Bb6e3B7Db580eD848240e4a0F9aE153", name: "FIL", type: "ALPHA_TOKEN" },
      { symbol: "0x1CE0c482752f2571085744e793707090449174fb", name: "DOT", type: "ALPHA_TOKEN" },
    ],
  };

  // 模拟从 initial load 填充的 quoteCache
  const mockCache = new Map<string, any>();
  for (const [_, items] of Object.entries(defaultWatchlist)) {
    for (const it of items) {
      mockCache.set(it.symbol, {
        id: it.symbol,
        name: it.name,
        symbol: it.symbol,
        type: it.type,
        price: 100,
        changePercent: 1.5,
      });
    }
  }

  // 1. 默认情况下（全开状态），应完整返回全部 49 个标的参与轮播（即使此时市场闭市跳过了周期打网）
  const fullQuotes = extractStatusBarQuotes(defaultWatchlist, mockCache);
  assert.strictEqual(fullQuotes.length, 49, "默认应有 49 个标的参与底部轮播");

  // 2. 关闭 A 股底部轮播（aShare.statusBar = false）
  const noAshareQuotes = extractStatusBarQuotes(defaultWatchlist, mockCache, {
    aShare: { enabled: true, statusBar: false },
  });
  assert.strictEqual(noAshareQuotes.length, 39, "关闭 A 股轮播后应有 39 个标的 (49 - 10)");
  assert.ok(!noAshareQuotes.some((q) => q.type === "A_SHARE"), "结果中不应包含任何 A 股标的");

  // 3. 关闭 Binance 底部轮播（binance.statusBar = false）
  const noBinanceQuotes = extractStatusBarQuotes(defaultWatchlist, mockCache, {
    binance: { enabled: true, statusBar: false },
  });
  assert.strictEqual(noBinanceQuotes.length, 37, "关闭 Binance 轮播后应有 37 个标的 (49 - 12)");
  assert.ok(!noBinanceQuotes.some((q) => q.type === "CRYPTO"), "结果中不应包含任何加密货币标的");

  // 4. 关闭整个板块（aShare.enabled = false）
  const aShareDisabled = extractStatusBarQuotes(defaultWatchlist, mockCache, {
    aShare: { enabled: false, statusBar: true },
  });
  assert.strictEqual(aShareDisabled.length, 39, "A股板块禁用后不应参与轮播");

  // 5. 5个板块轮播全部关闭时，应返回空数组并隐藏状态栏
  const allDisabled = extractStatusBarQuotes(defaultWatchlist, mockCache, {
    aShare: { enabled: true, statusBar: false },
    hkStock: { enabled: true, statusBar: false },
    usStock: { enabled: true, statusBar: false },
    binance: { enabled: true, statusBar: false },
    alpha: { enabled: true, statusBar: false },
  });
  assert.strictEqual(allDisabled.length, 0, "全部板块轮播关闭后应返回空数组");

  // 6. 一键清空自选列表后（watchlist 为空对象）
  const emptyQuotes = extractStatusBarQuotes({}, mockCache);
  assert.strictEqual(emptyQuotes.length, 0, "清空自选列表后应返回空数组并隐藏状态栏");

  // 7. 重复标的去重保护
  const dupWatchlist = {
    "组1": [{ symbol: "BTCUSDT", type: "CRYPTO" }],
    "组2": [{ symbol: "BTCUSDT", type: "CRYPTO" }],
  };
  const dupQuotes = extractStatusBarQuotes(dupWatchlist, mockCache);
  assert.strictEqual(dupQuotes.length, 1, "跨组同标的代码应自动去重");

  // 8. 状态栏总开关测试（statusBarEnabled = false 必须直接返回空数组，令状态栏即时隐藏）
  const disabledTotalQuotes = extractStatusBarQuotes(defaultWatchlist, mockCache, {
    statusBarEnabled: false,
  });
  assert.strictEqual(disabledTotalQuotes.length, 0, "状态栏轮播总开关关闭时，应直接返回空数组令状态栏立即隐藏");

  // 9. 联动逻辑判定测试：5个全开 -> 全局总开关为 true；任意一个关闭 -> 全局总开关为 false，但其余正常轮播
  const calcMaster = (a: boolean, h: boolean, u: boolean, b: boolean, al: boolean) => a && h && u && b && al;
  assert.strictEqual(calcMaster(true, true, true, true, true), true, "5个板块全部开启轮播时，全部标的参与轮播总开关为 true");
  assert.strictEqual(calcMaster(false, true, true, true, true), false, "A股关闭轮播时，全部标的参与轮播总开关为 false");
  assert.strictEqual(calcMaster(true, false, true, true, true), false, "港股关闭轮播时，全部标的参与轮播总开关为 false");
  assert.strictEqual(calcMaster(true, true, false, true, true), false, "美股关闭轮播时，全部标的参与轮播总开关为 false");
  assert.strictEqual(calcMaster(true, true, true, false, true), false, "Binance关闭轮播时，全部标的参与轮播总开关为 false");
  assert.strictEqual(calcMaster(true, true, true, true, false), false, "Alpha关闭轮播时，全部标的参与轮播总开关为 false");
});

void test("proxyPort - 端口校验与提取规则", () => {
  function validatePort(val: any): number | null {
    let raw = String(val || "").trim();
    const match = raw.match(/:(\d{1,5})/);
    if (match) {
      raw = match[1];
    }
    const port = parseInt(raw, 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      return null;
    }
    return port;
  }

  // 合法端口数字
  assert.strictEqual(validatePort(10808), 10808);
  assert.strictEqual(validatePort(7890), 7890);
  assert.strictEqual(validatePort("10808"), 10808);
  assert.strictEqual(validatePort(1), 1);
  assert.strictEqual(validatePort(65535), 65535);

  // 粘贴完整地址时智能提取端口
  assert.strictEqual(validatePort("http://127.0.0.1:10808"), 10808);
  assert.strictEqual(validatePort("127.0.0.1:7890"), 7890);
  assert.strictEqual(validatePort("localhost:10809"), 10809);

  // 非法端口校验拦截
  assert.strictEqual(validatePort(""), null);
  assert.strictEqual(validatePort("0"), null);
  assert.strictEqual(validatePort(-1), null);
  assert.strictEqual(validatePort(65536), null);
  assert.strictEqual(validatePort("abc"), null);
  assert.strictEqual(validatePort("99999"), null);
});

void test("extractContractAddressFromUrl - 网页URL合约提取与校验", () => {
  // DexScreener Solana URL
  const dexSolUrl = "https://dexscreener.com/solana/4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
  assert.strictEqual(extractContractAddressFromUrl(dexSolUrl), "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R");

  // DexScreener BSC EVM URL
  const dexBscUrl = "https://dexscreener.com/bsc/0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  assert.strictEqual(extractContractAddressFromUrl(dexBscUrl), "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c");

  // Pump.fun URL
  const pumpUrl = "https://pump.fun/coin/7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
  assert.strictEqual(extractContractAddressFromUrl(pumpUrl), "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr");

  // GeckoTerminal URL
  const geckoUrl = "https://www.geckoterminal.com/solana/pools/4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
  assert.strictEqual(extractContractAddressFromUrl(geckoUrl), "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R");

  // BscScan / Etherscan Token URL
  const bscScanUrl = "https://bscscan.com/token/0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  assert.strictEqual(extractContractAddressFromUrl(bscScanUrl), "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c");
  const ethTokenUrl = "https://etherscan.io/token/0x55d398326f99059ff775485246999027b3197955";
  assert.strictEqual(extractContractAddressFromUrl(ethTokenUrl), "0x55d398326f99059ff775485246999027b3197955");

  // 交易哈希链接（Etherscan/BscScan tx 等 64位 hex）：绝不能被截断提取成假代币
  const ethTxUrl = "https://etherscan.io/tx/0x90f8bf944c659c253d8e107d6b50b076b92316bc3b42d80ceea30b93b5819d33";
  assert.strictEqual(extractContractAddressFromUrl(ethTxUrl), null, "Etherscan 交易链接不能被提取为代币合约");
  const bscTxUrl = "https://bscscan.com/tx/0x90f8bf944c659c253d8e107d6b50b076b92316bc3b42d80ceea30b93b5819d33";
  assert.strictEqual(extractContractAddressFromUrl(bscTxUrl), null, "BscScan 交易链接不能被提取为代币合约");

  // validateAndParseInput 直接支持粘贴 URL
  const parsed = validateAndParseInput(dexSolUrl);
  assert.strictEqual(parsed.error, undefined);
  assert.strictEqual(parsed.parsed?.type, "ALPHA_TOKEN");
  assert.strictEqual(parsed.parsed?.symbol, "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R");
  assert.strictEqual(parsed.parsed?.defaultGroup, "Alpha");

  // validateAndParseInput 对 Tx Hash 给出友好精准拦截提示
  const txParsed = validateAndParseInput(ethTxUrl);
  assert.ok(txParsed.error && txParsed.error.includes("Tx Hash"), "交易链接应明确提示为 Tx Hash");
  const rawTxHash = "0x90f8bf944c659c253d8e107d6b50b076b92316bc3b42d80ceea30b93b5819d33";
  const rawTxParsed = validateAndParseInput(rawTxHash);
  assert.ok(rawTxParsed.error && rawTxParsed.error.includes("Tx Hash"), "裸交易哈希应明确提示为 Tx Hash");
});

void test("extractStatusBarQuotes - 状态栏总控与分板块开关精准过滤", () => {
  const sampleWatchlist = {
    "A股": [
      { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" },
      { symbol: "sz000001", name: "平安银行", type: "A_SHARE" },
    ],
    "港股": [
      { symbol: "hk00700", name: "腾讯控股", type: "HK_STOCK" },
    ],
    "美股": [
      { symbol: "AAPL", name: "Apple", type: "US_STOCK" },
    ],
    "Binance": [
      { symbol: "BTCUSDT", name: "Bitcoin", type: "CRYPTO" },
    ],
    "Alpha": [
      { symbol: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", name: "WBNB", type: "ALPHA_TOKEN" },
    ],
  };

  const cache = new Map<string, any>();
  cache.set("sh600519", { symbol: "sh600519", name: "贵州茅台", price: 1800, changePercent: 1.2 });
  cache.set("sz000001", { symbol: "sz000001", name: "平安银行", price: 12, changePercent: -0.5 });
  cache.set("hk700", { symbol: "hk00700", name: "腾讯控股", price: 380, changePercent: 2.1 });
  cache.set("aapl", { symbol: "AAPL", name: "Apple", price: 230, changePercent: 0.8 });
  cache.set("btcusdt", { symbol: "BTCUSDT", name: "Bitcoin", price: 65000, changePercent: 3.5 });
  cache.set("0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", { symbol: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", name: "WBNB", price: 580, changePercent: 4.0 });

  // 1. 全开启状态：返回所有 6 个标的
  const allOpen = extractStatusBarQuotes(sampleWatchlist, cache, {
    statusBarEnabled: true,
    aShare:  { enabled: true, statusBar: true },
    hkStock: { enabled: true, statusBar: true },
    usStock: { enabled: true, statusBar: true },
    binance: { enabled: true, statusBar: true },
    alpha:   { enabled: true, statusBar: true },
  });
  assert.strictEqual(allOpen.length, 6);

  // 2. 总控关闭：立即返回空数组
  const masterDisabled = extractStatusBarQuotes(sampleWatchlist, cache, {
    statusBarEnabled: false,
    aShare:  { enabled: true, statusBar: true },
    hkStock: { enabled: true, statusBar: true },
    usStock: { enabled: true, statusBar: true },
    binance: { enabled: true, statusBar: true },
    alpha:   { enabled: true, statusBar: true },
  });
  assert.strictEqual(masterDisabled.length, 0);

  // 3. 仅关闭 A 股轮播（用户报告的场景）：总控依然开启，A股标的退出，其余4个板块标的正常参与轮播
  const aShareOff = extractStatusBarQuotes(sampleWatchlist, cache, {
    statusBarEnabled: true,
    aShare:  { enabled: true, statusBar: false },
    hkStock: { enabled: true, statusBar: true },
    usStock: { enabled: true, statusBar: true },
    binance: { enabled: true, statusBar: true },
    alpha:   { enabled: true, statusBar: true },
  });
  assert.strictEqual(aShareOff.length, 4);
  assert.ok(!aShareOff.some(q => q.symbol === "sh600519" || q.symbol === "sz000001"));
  assert.ok(aShareOff.some(q => q.symbol === "hk00700"));
  assert.ok(aShareOff.some(q => q.symbol === "AAPL"));
  assert.ok(aShareOff.some(q => q.symbol === "BTCUSDT"));
  assert.ok(aShareOff.some(q => q.symbol === "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c"));

  // 4. 所有分板块均关闭轮播：返回 0 条
  const allSubOff = extractStatusBarQuotes(sampleWatchlist, cache, {
    statusBarEnabled: true,
    aShare:  { enabled: true, statusBar: false },
    hkStock: { enabled: true, statusBar: false },
    usStock: { enabled: true, statusBar: false },
    binance: { enabled: true, statusBar: false },
    alpha:   { enabled: true, statusBar: false },
  });
  assert.strictEqual(allSubOff.length, 0);
});

void test("computeStatusBarEnabled - 状态栏总控与分板块开关聚合判定", () => {
  // 1. 用户显式设置 statusBar.enabled: false，无论分板块如何开启，状态栏必须彻底关闭
  assert.strictEqual(computeStatusBarEnabled(false, true), false, "显式关闭总控时，即使有活跃板块也必须关闭");
  assert.strictEqual(computeStatusBarEnabled(false, false), false, "显式关闭总控时，无活跃板块也必须关闭");

  // 2. 用户显式设置 statusBar.enabled: true
  assert.strictEqual(computeStatusBarEnabled(true, true), true, "显式开启总控且有活跃板块时，状态栏开启");
  assert.strictEqual(computeStatusBarEnabled(true, false), false, "显式开启总控但无活跃板块时，状态栏关闭");

  // 3. 用户未显式配置（undefined，默认开启状态）
  assert.strictEqual(computeStatusBarEnabled(undefined, true), true, "未显式配置且有活跃板块时，状态栏默认开启");
  assert.strictEqual(computeStatusBarEnabled(undefined, false), false, "未显式配置但无活跃板块时，状态栏默认关闭");
});

void test("resolveItemDisplayName - 侧边栏与设置面板标的名称一致性与优先级解析", () => {
  // 1. 用户显式配置自定义名称（如 usNET 配置为 Cloudflare），即便腾讯接口返回机器译名“科赋锐”，仍应锁定展示 Cloudflare
  const cfName = resolveItemDisplayName("Cloudflare", "usNET", { name: "科赋锐", symbol: "NET" });
  assert.strictEqual(cfName, "Cloudflare", "应优先使用用户配置的 Cloudflare");

  // 2. 指数全称（usIXIC 配置为 纳斯达克综合指数），即便接口缩写为“纳斯达克”，应保留全称
  const ixicName = resolveItemDisplayName("纳斯达克综合指数", "usIXIC", { name: "纳斯达克", symbol: "IXIC" });
  assert.strictEqual(ixicName, "纳斯达克综合指数", "应保留纳斯达克综合指数全称");

  // 3. 用户添加标的时未填名称或名称与代码相同（如 600030），行情到达后应智能使用接口标准名称（中信证券）
  const stockName = resolveItemDisplayName("600030", "600030", { name: "中信证券", symbol: "600030" });
  assert.strictEqual(stockName, "中信证券", "未自定义名称时应回退到实时行情标准名称");

  // 4. 用户给加密货币自定义昵称（BTCUSDT 备注为 大饼），应显示自定义昵称
  const btcCustom = resolveItemDisplayName("大饼", "BTCUSDT", { name: "BTC/USDT", symbol: "BTCUSDT" });
  assert.strictEqual(btcCustom, "大饼", "自定义币种昵称应生效");

  // 5. 标的名称为币对斜杠格式（BTC/USDT 与 BTCUSDT 属于同一标的），非自定义昵称，行情到达后使用 BTC/USDT
  const btcNormal = resolveItemDisplayName("BTC/USDT", "BTCUSDT", { name: "BTC/USDT", symbol: "BTCUSDT" });
  assert.strictEqual(btcNormal, "BTC/USDT", "标准币对格式正常使用");

  // 6. 行情未到达且无自定义名称时，兜底展示代码
  const fallbackSym = resolveItemDisplayName("000001", "000001", undefined);
  assert.strictEqual(fallbackSym, "000001", "行情未到达时兜底展示代码");
});

void test("resolveTrendColors - 涨跌配色习惯切换 (greenUpRedDown vs redUpGreenDown) 与颜色脱敏", () => {
  // 1. 默认国际/加密/美股习惯：greenUpRedDown (绿涨红跌)
  const intlUp = resolveTrendColors(2.5, false, "greenUpRedDown");
  assert.strictEqual(intlUp.colorHint, "🟢", "国际惯例上涨应为绿色圆点");
  assert.strictEqual(intlUp.themeColor, "charts.green", "国际惯例上涨主题色应为 charts.green");
  assert.strictEqual(intlUp.isUp, true);

  const intlDown = resolveTrendColors(-1.8, false, "greenUpRedDown");
  assert.strictEqual(intlDown.colorHint, "🔴", "国际惯例下跌应为红色圆点");
  assert.strictEqual(intlDown.themeColor, "charts.red", "国际惯例下跌主题色应为 charts.red");
  assert.strictEqual(intlDown.isUp, false);

  const intlZero = resolveTrendColors(0, false, "greenUpRedDown");
  assert.strictEqual(intlZero.colorHint, "🟢", "平盘视为非负绿色");
  assert.strictEqual(intlZero.themeColor, "charts.green");

  // 2. 国内 A 股传统金融盘面习惯：redUpGreenDown (红涨绿跌)
  const cnUp = resolveTrendColors(5.0, false, "redUpGreenDown");
  assert.strictEqual(cnUp.colorHint, "🔴", "国内传统上涨应为红色圆点");
  assert.strictEqual(cnUp.themeColor, "charts.red", "国内传统上涨主题色应为 charts.red");
  assert.strictEqual(cnUp.isUp, true);

  const cnDown = resolveTrendColors(-3.2, false, "redUpGreenDown");
  assert.strictEqual(cnDown.colorHint, "🟢", "国内传统下跌应为绿色圆点");
  assert.strictEqual(cnDown.themeColor, "charts.green", "国内传统下跌主题色应为 charts.green");
  assert.strictEqual(cnDown.isUp, false);

  const cnZero = resolveTrendColors(0, false, "redUpGreenDown");
  assert.strictEqual(cnZero.colorHint, "🔴", "平盘视为非负红色");
  assert.strictEqual(cnZero.themeColor, "charts.red");

  // 3. 颜色脱敏模式：colorNeutral 为 true 时，不暴露红绿
  const neutralUp = resolveTrendColors(4.0, true, "redUpGreenDown");
  assert.strictEqual(neutralUp.colorHint, "•", "脱敏模式应返回中性点号");
  assert.strictEqual(neutralUp.themeColor, undefined, "脱敏模式无主题色，使用编辑器默认前景文本色");

  const neutralDown = resolveTrendColors(-4.0, true, "greenUpRedDown");
  assert.strictEqual(neutralDown.colorHint, "•", "脱敏模式应返回中性点号");
  assert.strictEqual(neutralDown.themeColor, undefined, "脱敏模式无主题色");
});

void test("marketHours - 节假日离线日历与休市精准判定", () => {
  // 1. A股法定休市日拦截（2026国庆节周四 10:00，非周末，通常为交易时段）
  const aNationalDayUtc = new Date("2026-10-01T02:00:00Z"); // 北京时间 2026-10-01 10:00
  assert.strictEqual(isAShareHoliday(aNationalDayUtc), true, "2026-10-01 应被识别为 A 股国庆休市日");
  assert.strictEqual(isAShareMarketOpen(aNationalDayUtc), false, "A股国庆法定休市日应一票否决判定为闭市");

  // A股春节（2026-02-18 周三 10:00）
  const aSpringFestivalUtc = new Date("2026-02-18T02:00:00Z"); // 北京时间 2026-02-18 10:00
  assert.strictEqual(isAShareHoliday(aSpringFestivalUtc), true, "2026-02-18 应为 A 股春节休市日");
  assert.strictEqual(isAShareMarketOpen(aSpringFestivalUtc), false, "春节休市日应判定为闭市");

  // 普通交易日（2026-09-07 周一 10:00）
  const aNormalDayUtc = new Date("2026-09-07T02:00:00Z");
  assert.strictEqual(isAShareHoliday(aNormalDayUtc), false, "普通工作日不应误判为休市");
  assert.strictEqual(isAShareMarketOpen(aNormalDayUtc), true);

  // 2. 港股休市日与正常开市日判定（含清明复活节顺延、圣诞不顺延及总数守卫）
  const hkGoodFridayUtc = new Date("2026-04-03T02:00:00Z");
  assert.strictEqual(isHKHoliday(hkGoodFridayUtc), true, "2026-04-03 应为港股受难节休市日");
  assert.strictEqual(isHKMarketOpen(hkGoodFridayUtc), false, "港股节假日应判定为闭市");

  // 2026复活节翌日增补假期（清明顺延补休）2026-04-07 周二 10:00
  const hkEasterTueUtc = new Date("2026-04-07T02:00:00Z");
  assert.strictEqual(isHKHoliday(hkEasterTueUtc), true, "2026-04-07 应为港股清明复活节顺延补休日");
  assert.strictEqual(isHKMarketOpen(hkEasterTueUtc), false, "2026-04-07 港股顺延休市日应判定为闭市");

  // 2026-12-28 周一 10:00（节后首个工作日落在周六，周一不补休，港交所正常开市）
  const hkDec28TradingUtc = new Date("2026-12-28T02:00:00Z");
  assert.strictEqual(isHKHoliday(hkDec28TradingUtc), false, "2026-12-28 港交所正常开市，严禁误判为休市");
  assert.strictEqual(isHKMarketOpen(hkDec28TradingUtc), true, "2026-12-28 港股盘中应判定为开市");

  // 港股平日休市日数量守卫（2024: 15天, 2025: 15天, 2026: 14天）
  const hk2024Count = Array.from(HK_HOLIDAYS).filter((d) => d.startsWith("2024-")).length;
  const hk2025Count = Array.from(HK_HOLIDAYS).filter((d) => d.startsWith("2025-")).length;
  const hk2026Count = Array.from(HK_HOLIDAYS).filter((d) => d.startsWith("2026-")).length;
  assert.strictEqual(hk2024Count, 15, "2024 年港股休市日应严格为 15 天");
  assert.strictEqual(hk2025Count, 15, "2025 年港股休市日应严格为 15 天");
  assert.strictEqual(hk2026Count, 14, "2026 年港股平日休市日应严格为 14 天");

  // 港股日历不得包含周末日期（杜绝照抄公众假期混入周六周日）
  for (const dateStr of HK_HOLIDAYS) {
    if (dateStr.startsWith("2024-") || dateStr.startsWith("2025-") || dateStr.startsWith("2026-")) {
      const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
      assert.ok(day >= 1 && day <= 5, `港股休市日 ${dateStr} 不得包含周末（星期 ${day}）`);
    }
  }

  // 3. 美股休市日拦截（2026圣诞节 2026-12-25 周五美东 10:30）
  const usChristmasUtc = new Date("2026-12-25T15:30:00Z"); // 冬令时 UTC 15:30 -> NY 10:30
  assert.strictEqual(isUSHoliday(usChristmasUtc), true, "2026-12-25 应为美股圣诞休市日");
  assert.strictEqual(isUSMarketOpen(usChristmasUtc), false, "美股圣诞节应一票否决判定为闭市");

  // 美股马丁路德金日（2026-01-19 周一美东 10:30）
  const usMlkUtc = new Date("2026-01-19T15:30:00Z");
  assert.strictEqual(isUSHoliday(usMlkUtc), true, "2026-01-19 应为美股马丁路德金日");
  assert.strictEqual(isUSMarketOpen(usMlkUtc), false);

  // 美股劳动节（2026-09-07 周一美东 10:30，夏令时 UTC 14:30 -> NY 10:30）
  const usLaborDayUtc = new Date("2026-09-07T14:30:00Z");
  assert.strictEqual(isUSHoliday(usLaborDayUtc), true, "2026-09-07 应为美股劳动节休市日");
  assert.strictEqual(isUSMarketOpen(usLaborDayUtc), false, "美股劳动节应一票否决判定为闭市");

  // 4. 美股 2024~2027 每年法定休市日总数必须严格等于 10 天（杜绝漏提劳动节等惨剧重演）
  for (let year = 2024; year <= MAX_COVERED_HOLIDAY_YEAR; year++) {
    const holidaysInYear = Array.from(US_HOLIDAYS).filter((d) => d.startsWith(`${year}-`));
    assert.strictEqual(holidaysInYear.length, 10, `${year} 年 NYSE/NASDAQ 法定休市日数量应严格为 10 天`);
  }

  // 5. 节假日日历覆盖有效性护栏（防止 2028+ 静默失效）
  assert.strictEqual(MAX_COVERED_HOLIDAY_YEAR >= 2027, true, "节假日日历至少需覆盖至 2027 年");
  assert.strictEqual(checkHolidayCoverage(new Date("2026-06-01")), true, "覆盖年限内应返回 true");
  assert.strictEqual(checkHolidayCoverage(new Date("2028-01-01")), false, "超出覆盖年限应触发护栏拦截并返回 false");
});

void test("evaluateAdaptiveThrottle - 休市与无行情变动自适应降频评估", () => {
  const normalTradingUtc = new Date("2026-09-07T02:00:00Z"); // A股开盘
  const holidayUtc = new Date("2026-10-01T02:00:00Z"); // 国庆休市

  // 1. 股票市场开市期间：维持标准高频，不降频
  const r1 = evaluateAdaptiveThrottle({
    aShareEnabled: true,
    hkStockEnabled: false,
    usStockEnabled: false,
    has24HourCrypto: false,
    hasPriceChanged: false,
    consecutiveUnchangedCount: 1,
    now: normalTradingUtc,
  });
  assert.strictEqual(r1.isThrottled, false, "开市期间应维持高频");
  assert.strictEqual(r1.consecutiveUnchangedCount, 2);

  // 2. 纯股票标的，在节假日休市：检测到休市且无变动，立即降频
  const r2 = evaluateAdaptiveThrottle({
    aShareEnabled: true,
    hkStockEnabled: false,
    usStockEnabled: false,
    has24HourCrypto: false,
    hasPriceChanged: false,
    consecutiveUnchangedCount: 0,
    now: holidayUtc,
  });
  assert.strictEqual(r2.isThrottled, true, "节假日休市纯股票持仓应立即激活降频");
  assert.strictEqual(r2.consecutiveUnchangedCount, 1);

  // 3. 包含 24/7 加密资产：在股市休市期间，前 2 次无变动不降频，连续第 3 次无变动触发降频节能
  let cryptoThrottle = evaluateAdaptiveThrottle({
    aShareEnabled: true,
    hkStockEnabled: false,
    usStockEnabled: false,
    has24HourCrypto: true,
    hasPriceChanged: false,
    consecutiveUnchangedCount: 1,
    now: holidayUtc,
  });
  assert.strictEqual(cryptoThrottle.isThrottled, false, "加密资产第2次无变动暂不降频");
  assert.strictEqual(cryptoThrottle.consecutiveUnchangedCount, 2);

  cryptoThrottle = evaluateAdaptiveThrottle({
    aShareEnabled: true,
    hkStockEnabled: false,
    usStockEnabled: false,
    has24HourCrypto: true,
    hasPriceChanged: false,
    consecutiveUnchangedCount: 2,
    now: holidayUtc,
  });
  assert.strictEqual(cryptoThrottle.isThrottled, true, "连续3次无变动应自适应降频至 60s");
  assert.strictEqual(cryptoThrottle.consecutiveUnchangedCount, 3);

  // 4. 一旦行情发生价格波动：立即恢复标准高频并重置计数
  const rPriceChange = evaluateAdaptiveThrottle({
    aShareEnabled: true,
    hkStockEnabled: false,
    usStockEnabled: false,
    has24HourCrypto: true,
    hasPriceChanged: true,
    consecutiveUnchangedCount: 3,
    now: holidayUtc,
  });
  assert.strictEqual(rPriceChange.isThrottled, false, "价格波动应立即解除降频");
  assert.strictEqual(rPriceChange.consecutiveUnchangedCount, 0, "计数器归零");

  // 5. 基金支持：用户关闭 A 股、仅保留基金，A 股开市期间仍应维持高频，不发生错误降频
  const rFundOnly = evaluateAdaptiveThrottle({
    fundEnabled: true,
    aShareEnabled: false,
    hkStockEnabled: false,
    usStockEnabled: false,
    has24HourCrypto: false,
    hasPriceChanged: false,
    consecutiveUnchangedCount: 1,
    now: normalTradingUtc,
  });
  assert.strictEqual(rFundOnly.isThrottled, false, "仅开基金且在交易时段应维持高频");
  assert.strictEqual(rFundOnly.consecutiveUnchangedCount, 2);
});

void test("chunkArray - 大批量标的切片保护与边界分块校验", () => {
  // 1. 空数组或非法大小容错
  assert.deepStrictEqual(chunkArray([], 40), []);
  assert.deepStrictEqual(chunkArray(["a"], 0), []);
  assert.deepStrictEqual(chunkArray(["a"], -1), []);

  // 2. 数量小于切片大小时单批返回
  const small = ["sh600519", "sz000001", "hk00700"];
  assert.deepStrictEqual(chunkArray(small, 40), [small]);

  // 3. 数量刚好整除
  const exact80 = Array.from({ length: 80 }, (_, i) => `s${i}`);
  const chunks80 = chunkArray(exact80, 40);
  assert.strictEqual(chunks80.length, 2);
  assert.strictEqual(chunks80[0].length, 40);
  assert.strictEqual(chunks80[1].length, 40);

  // 4. 数量有余数（如 95 个标的切片为 40 + 40 + 15）
  const items95 = Array.from({ length: 95 }, (_, i) => `s${i}`);
  const chunks95 = chunkArray(items95, 40);
  assert.strictEqual(chunks95.length, 3);
  assert.strictEqual(chunks95[0].length, 40);
  assert.strictEqual(chunks95[1].length, 40);
  assert.strictEqual(chunks95[2].length, 15);
  assert.deepStrictEqual(chunks95.flat(), items95);
});

void test("decodeGbk - 原生零依赖 GBK 解码与多级容错兜底", () => {
  // 1. 标准 ASCII 腾讯数据流解析（最关键的行情数字/符号验证）
  const asciiData = 'v_sh600519="1~Moutai~600519~1700.50~1680.00~1690.00~1000~...~";';
  const asciiBuf = Buffer.from(asciiData, "utf-8");
  assert.strictEqual(decodeGbk(asciiBuf), asciiData);

  // 2. 支持 ArrayBuffer 与 Uint8Array
  const u8Array = new Uint8Array(asciiBuf);
  assert.strictEqual(decodeGbk(u8Array), asciiData);
  assert.strictEqual(decodeGbk(u8Array.buffer), asciiData);

  // 3. 空 Buffer 边界防护
  assert.strictEqual(decodeGbk(new Uint8Array(0)), "");

  // 4. GBK 编码中文字符（Node.js full-icu 环境测试）
  const gbkDecoder = new TextDecoder("gbk");
  if (gbkDecoder.encoding === "gbk") {
    // 模拟一段 GBK 字节流
    const gbkBytes = new Uint8Array([
      118, 95, 115, 104, 54, 48, 48, 53, 49, 57, 61, 34, 49, 126, // v_sh600519="1~
      0xb9, 0xf3, 0xd4, 0xdd, 0xc3, 0xa9, 0xcc, 0xa8,
      126, 54, 48, 48, 53, 49, 57, 126, 49, 55, 48, 48, 46, 48, 48, 126, 34, 59 // ~600519~1700.00~";
    ]);
    const decoded = decodeGbk(gbkBytes);
    // 验证核心 ASCII 股票代码与数值未损坏
    assert.ok(decoded.includes("600519"));
    assert.ok(decoded.includes("1700.00"));
  }
});

void test("inferAShareExchange - A股交易所前缀精确推断（修复 ETF/债券/深B 被误判为北交所）", () => {
  // ── 1. 沪市：5xxxxx 基金/ETF、6xxxxx 股票、9xxxxx B股 ──
  assert.strictEqual(inferAShareExchange("600519"), "sh"); // 贵州茅台
  assert.strictEqual(inferAShareExchange("601318"), "sh"); // 中国平安
  assert.strictEqual(inferAShareExchange("603686"), "sh"); // 福龙马
  assert.strictEqual(inferAShareExchange("688981"), "sh"); // 中芯国际(科创板)
  assert.strictEqual(inferAShareExchange("510300"), "sh"); // 沪深300ETF
  assert.strictEqual(inferAShareExchange("512880"), "sh"); // 证券ETF
  assert.strictEqual(inferAShareExchange("900901"), "sh"); // 沪市B股

  // ── 2. 深市：0xxxxx 股票、3xxxxx 创业板、1xxxxx 债/基金、2xxxxx B股 ──
  assert.strictEqual(inferAShareExchange("000001"), "sz"); // 平安银行
  assert.strictEqual(inferAShareExchange("002385"), "sz"); // 大北农
  assert.strictEqual(inferAShareExchange("300750"), "sz"); // 宁德时代
  assert.strictEqual(inferAShareExchange("159915"), "sz"); // 创业板ETF（旧逻辑误判为 bj）
  assert.strictEqual(inferAShareExchange("159919"), "sz"); // 沪深300ETF(深)
  assert.strictEqual(inferAShareExchange("200011"), "sz"); // 深市B股（旧逻辑误判为 bj）

  // ── 3. 北交所：43/83/87/88/92 开头 ──
  assert.strictEqual(inferAShareExchange("430047"), "bj");
  assert.strictEqual(inferAShareExchange("830799"), "bj");
  assert.strictEqual(inferAShareExchange("871981"), "bj");
  assert.strictEqual(inferAShareExchange("920002"), "bj");

  // ── 4. 可转债与债券：明确段位优先于首位兜底 ──
  assert.strictEqual(inferAShareExchange("113050"), "sh"); // 沪市可转债
  assert.strictEqual(inferAShareExchange("110043"), "sh"); // 沪市可转债
  assert.strictEqual(inferAShareExchange("123456"), "sz"); // 深市可转债
  assert.strictEqual(inferAShareExchange("127045"), "sz"); // 深市可转债
  assert.strictEqual(inferAShareExchange("128145"), "sz"); // 深市可转债

  // ── 5. 边界与非 6 位输入兜底 ──
  assert.strictEqual(inferAShareExchange(""), "sh");
  assert.strictEqual(inferAShareExchange("60051"), "sh");
  assert.strictEqual(inferAShareExchange("6005199"), "sh");
});

void test("normalizeAShareCode - 输入解析端与行情抓取端前缀规则绝对一致", () => {
  // 已带前缀：原样返回，不做二次推断
  assert.strictEqual(normalizeAShareCode("sh600519"), "sh600519");
  assert.strictEqual(normalizeAShareCode("sz159915"), "sz159915");
  assert.strictEqual(normalizeAShareCode("bj830799"), "bj830799");
  assert.strictEqual(normalizeAShareCode("SH600519"), "sh600519");

  // 裸 6 位代码：按代码段补齐正确交易所
  assert.strictEqual(normalizeAShareCode("600519"), "sh600519");
  assert.strictEqual(normalizeAShareCode("000001"), "sz000001");
  assert.strictEqual(normalizeAShareCode("510300"), "sh510300");
  assert.strictEqual(normalizeAShareCode("159915"), "sz159915");
  assert.strictEqual(normalizeAShareCode("200011"), "sz200011");
  assert.strictEqual(normalizeAShareCode("830799"), "bj830799");

  // 非标准位数：保持历史兜底语义
  assert.strictEqual(normalizeAShareCode("60051"), "sh60051");
  assert.strictEqual(normalizeAShareCode("001"), "sz001");
});

void test("validateAndParseInput - ETF/债券代码端到端前缀正确（P0 回归守卫）", () => {
  // 用户直接输入裸 6 位 ETF / 债券代码，必须落到正确交易所
  assert.strictEqual(validateAndParseInput("159915").parsed?.symbol, "sz159915");
  assert.strictEqual(validateAndParseInput("510300").parsed?.symbol, "sh510300");
  assert.strictEqual(validateAndParseInput("200011").parsed?.symbol, "sz200011");
  assert.strictEqual(validateAndParseInput("113050").parsed?.symbol, "sh113050");
  assert.strictEqual(validateAndParseInput("830799").parsed?.symbol, "bj830799");

  // 类型均为 A_SHARE；场内 ETF（159915/510300）默认归入基金分组、A股 为备选，
  // B股/可转债/北交所股票归入 A股 分组
  const expectedGroup: Record<string, string> = {
    "159915": "基金", "510300": "基金", "200011": "A股", "113050": "A股", "830799": "A股",
  };
  for (const code of ["159915", "510300", "200011", "113050", "830799"]) {
    const res = validateAndParseInput(code);
    assert.strictEqual(res.parsed?.type, "A_SHARE", `${code} 应识别为 A_SHARE`);
    assert.strictEqual(res.parsed?.defaultGroup, expectedGroup[code], `${code} 默认分组不正确`);
    if (expectedGroup[code] === "基金") {
      assert.strictEqual(res.parsed?.alternativeGroup, "A股", `${code} 应保留 A股 备选分组`);
    }
  }

  // 用户显式带前缀时，尊重用户输入，不覆盖
  assert.strictEqual(validateAndParseInput("sh600519").parsed?.symbol, "sh600519");
  assert.strictEqual(validateAndParseInput("sz000001").parsed?.symbol, "sz000001");

  // 解析出的 A 股代码再经抓取端规范化，结果必须保持幂等（两端零漂移）
  for (const code of ["159915", "510300", "200011", "113050", "830799", "600519", "000001"]) {
    const parsed = validateAndParseInput(code).parsed!.symbol;
    assert.strictEqual(normalizeAShareCode(parsed), parsed, `${code} 解析与抓取端前缀应完全一致`);
  }
});

void test("escapeHtml - Webview 预警矩阵与 HTML 转义防御校验 (CWE-79)", () => {
  // 基础特殊字符转义
  assert.strictEqual(escapeHtml('<script>alert("xss")</script>'), "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  assert.strictEqual(escapeHtml("Tom & Jerry's \"Token\""), "Tom &amp; Jerry&#39;s &quot;Token&quot;");
  assert.strictEqual(escapeHtml(null), "");
  assert.strictEqual(escapeHtml(undefined), "");
  assert.strictEqual(escapeHtml(123.45), "123.45");

  // 属性双引号逃逸防御（恶意代币名称注入样式与标签）
  const maliciousTokenName = 'DEX" style="position:fixed;top:0" data-fake="';
  const escaped = escapeHtml(maliciousTokenName);
  assert.strictEqual(escaped.includes('"'), false);
  assert.strictEqual(escaped.includes("&quot;"), true);

  // 标签注入防御（图片外链与内联事件）
  const maliciousImg = '<img src="https://attacker.com/x" onerror="alert(1)">';
  const escapedImg = escapeHtml(maliciousImg);
  assert.strictEqual(escapedImg.includes("<"), false);
  assert.strictEqual(escapedImg.includes(">"), false);
  assert.strictEqual(escapedImg, "&lt;img src=&quot;https://attacker.com/x&quot; onerror=&quot;alert(1)&quot;&gt;");
});

void test("shouldSkipMarketPolling - 闭市跳过轮询 5 维决策矩阵边界测试", () => {
  // 1. 满足全部 5 项条件：开启闭市停止 + 闭市中 + 已拉取过首轮 + 非强制刷新 + 非单组刷新 => 允许跳过
  assert.strictEqual(
    shouldSkipMarketPolling({
      stopOnMarketClosed: true,
      isMarketOpen: false,
      hasLoadedInitialQuotes: true,
      forceAll: false,
      specificGroupName: undefined,
    }),
    true
  );

  // 2. 开市时段 (isMarketOpen: true) => 绝不跳过
  assert.strictEqual(
    shouldSkipMarketPolling({
      stopOnMarketClosed: true,
      isMarketOpen: true,
      hasLoadedInitialQuotes: true,
      forceAll: false,
    }),
    false
  );

  // 3. 用户关闭了「闭市时停止轮询」配置项 (stopOnMarketClosed: false) => 绝不跳过
  assert.strictEqual(
    shouldSkipMarketPolling({
      stopOnMarketClosed: false,
      isMarketOpen: false,
      hasLoadedInitialQuotes: true,
      forceAll: false,
    }),
    false
  );

  // 4. 冷启动阶段首次拉取 (hasLoadedInitialQuotes: false) => 绝不跳过（必须拉取收盘价填充盘面）
  assert.strictEqual(
    shouldSkipMarketPolling({
      stopOnMarketClosed: true,
      isMarketOpen: false,
      hasLoadedInitialQuotes: false,
      forceAll: false,
    }),
    false
  );

  // 5. 用户触发全局强制刷新 (forceAll: true) => 绝不跳过
  assert.strictEqual(
    shouldSkipMarketPolling({
      stopOnMarketClosed: true,
      isMarketOpen: false,
      hasLoadedInitialQuotes: true,
      forceAll: true,
    }),
    false
  );

  // 6. 用户触发指定分组定向刷新 (specificGroupName: "A股") => 绝不跳过
  assert.strictEqual(
    shouldSkipMarketPolling({
      stopOnMarketClosed: true,
      isMarketOpen: false,
      hasLoadedInitialQuotes: true,
      forceAll: false,
      specificGroupName: "A股",
    }),
    false
  );
});

void test("Active-Set Prune 内存基准与堆内存稳定性测试", () => {
  const quoteCache = new Map<string, any>();
  const initialHeap = process.memoryUsage().heapUsed;

  // 模拟 1000 轮高频自选变动与缓存注入
  for (let i = 0; i < 1000; i++) {
    const activeSymbols = [`sym_${i % 10}`, `sym_${(i + 1) % 10}`];
    const dummyWatchlist = {
      "动态测试组": activeSymbols.map((s) => ({ symbol: s, name: `标的_${s}` })),
    };

    // 注入当前轮次新行情 + 混入已被删除的孤儿历史标的
    quoteCache.set(`sym_${i % 10}`, { price: 100 + i, symbol: `sym_${i % 10}` });
    quoteCache.set(`sym_${(i + 1) % 10}`, { price: 200 + i, symbol: `sym_${(i + 1) % 10}` });
    quoteCache.set(`orphan_dead_${i}`, { price: 999, symbol: `orphan_dead_${i}` });

    // 执行活跃集对齐与死缓存回收
    pruneQuoteCache(dummyWatchlist, quoteCache);

    // 断言活跃集中仅保留当前有效标的与其标准 Key
    assert.ok(quoteCache.size <= 4, `缓存大小应严格受控 (当前: ${quoteCache.size})`);
    assert.strictEqual(quoteCache.has(`orphan_dead_${i}`), false);
  }

  const finalHeap = process.memoryUsage().heapUsed;
  const heapDeltaMB = (finalHeap - initialHeap) / 1024 / 1024;

  // 1000 次循环后增量堆内存应严格低于 10MB（通常近乎 0 增量）
  assert.ok(heapDeltaMB < 10, `循环后堆内存增量过大: ${heapDeltaMB.toFixed(2)} MB`);
});

void test("分组自选排序逻辑 - 涨幅/跌幅/名称/现价/默认 稳定排序规则", () => {
  const items = [
    { name: "贵州茅台", confSymbol: "sh600519", item: { price: 1800, changePercent: -1.2, name: "贵州茅台", symbol: "sh600519" } },
    { name: "比亚迪", confSymbol: "sz002594", item: { price: 260, changePercent: 5.8, name: "比亚迪", symbol: "sz002594" } },
    { name: "宁德时代", confSymbol: "sz300750", item: { price: 210, changePercent: 2.3, name: "宁德时代", symbol: "sz300750" } },
    { name: "阿里巴巴", confSymbol: "hk09988", item: { price: 80, changePercent: -3.5, name: "阿里巴巴", symbol: "hk09988" } },
  ];

  // 1. 默认顺序（保持配置原序）
  const defaultList = [...items];
  assert.strictEqual(defaultList[0].name, "贵州茅台");
  assert.strictEqual(defaultList[1].name, "比亚迪");

  // 2. 按涨幅排序（降序）：比亚迪(+5.8%) -> 宁德时代(+2.3%) -> 贵州茅台(-1.2%) -> 阿里巴巴(-3.5%)
  const changeDescList = [...items].sort((a, b) => (b.item.changePercent ?? 0) - (a.item.changePercent ?? 0));
  assert.deepStrictEqual(
    changeDescList.map((x) => x.name),
    ["比亚迪", "宁德时代", "贵州茅台", "阿里巴巴"]
  );

  // 3. 按跌幅排序（升序）：阿里巴巴(-3.5%) -> 贵州茅台(-1.2%) -> 宁德时代(+2.3%) -> 比亚迪(+5.8%)
  const changeAscList = [...items].sort((a, b) => (a.item.changePercent ?? 0) - (b.item.changePercent ?? 0));
  assert.deepStrictEqual(
    changeAscList.map((x) => x.name),
    ["阿里巴巴", "贵州茅台", "宁德时代", "比亚迪"]
  );

  // 4. 按名称拼音排序：阿里巴巴 (A) -> 比亚迪 (B) -> 贵州茅台 (G) -> 宁德时代 (N)
  const nameAscList = [...items].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }));
  assert.deepStrictEqual(
    nameAscList.map((x) => x.name),
    ["阿里巴巴", "比亚迪", "贵州茅台", "宁德时代"]
  );

  // 5. 按现价排序（降序）：贵州茅台(1800) -> 比亚迪(260) -> 宁德时代(210) -> 阿里巴巴(80)
  const priceDescList = [...items].sort((a, b) => (b.item.price ?? 0) - (a.item.price ?? 0));
  assert.deepStrictEqual(
    priceDescList.map((x) => x.name),
    ["贵州茅台", "比亚迪", "宁德时代", "阿里巴巴"]
  );
});

void test("基金分组与场内ETF - 资产推导、输入提示与分组层级校验", () => {
  // 1. 组名推导：基金与 ETF 组名推导为 A_SHARE
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "基金"), "A_SHARE");
  assert.strictEqual(resolveItemAssetType({ symbol: "" }, "核心ETF"), "A_SHARE");
  assert.strictEqual(resolveItemAssetType({ symbol: "510300" }, "基金"), "A_SHARE");

  // 2. 输入解析提示：场内基金代码段精准识别提示
  const fund1 = validateAndParseInput("510300");
  assert.ok(fund1.parsed?.hint?.includes("场内基金/ETF"), "510300 应提示场内基金/ETF");
  assert.strictEqual(fund1.parsed?.symbol, "sh510300");

  const fund2 = validateAndParseInput("159915");
  assert.ok(fund2.parsed?.hint?.includes("场内基金/ETF"), "159915 应提示场内基金/ETF");
  assert.strictEqual(fund2.parsed?.symbol, "sz159915");

  // 3. 腾讯抓取端与输入解析端前缀完全一致
  assert.strictEqual(fund1.parsed?.symbol, normalizeAShareCode("510300"));
  assert.strictEqual(fund2.parsed?.symbol, normalizeAShareCode("159915"));
});

void test("基金板块设置与状态栏轮播/分桶抓取联动", () => {
  const mockWatchlist = {
    "基金": [
      { symbol: "sh510050", name: "上证50ETF" },
      { symbol: "sz159915", name: "创业板ETF" },
    ],
    "A股": [
      { symbol: "sh600036", name: "招商银行" },
    ],
  };
  const mockQuoteCache = new Map<string, any>([
    ["sh510050", { symbol: "sh510050", name: "上证50ETF", price: 2.6, changePercent: 1.5 }],
    ["sz159915", { symbol: "sz159915", name: "创业板ETF", price: 1.8, changePercent: -0.5 }],
    ["sh600036", { symbol: "sh600036", name: "招商银行", price: 35.0, changePercent: 0.2 }],
  ]);

  // 1. 基金开启轮播，A股关闭轮播
  const quotes1 = extractStatusBarQuotes(mockWatchlist, mockQuoteCache, {
    fund: { enabled: true, statusBar: true },
    aShare: { enabled: true, statusBar: false },
  });
  assert.strictEqual(quotes1.length, 2);
  assert.deepStrictEqual(quotes1.map((q) => q.symbol), ["sh510050", "sz159915"]);

  // 2. 基金关闭轮播，A股开启轮播
  const quotes2 = extractStatusBarQuotes(mockWatchlist, mockQuoteCache, {
    fund: { enabled: true, statusBar: false },
    aShare: { enabled: true, statusBar: true },
  });
  assert.strictEqual(quotes2.length, 1);
  assert.strictEqual(quotes2[0].symbol, "sh600036");

  // 3. 基金板块禁用，抓取分桶应跳过基金
  const targets = extractTargetsFromWatchlist(mockWatchlist, {
    enabled: { fund: false, aShare: true },
  });
  assert.deepStrictEqual(targets.funds, []);
  assert.deepStrictEqual(targets.aShares, ["sh600036"]);

  // 4. 基金板块启用，应独立进入 funds 桶，而非混入 aShares
  const targetsWithFund = extractTargetsFromWatchlist(mockWatchlist, {
    enabled: { fund: true, aShare: true },
  });
  assert.deepStrictEqual(targetsWithFund.funds, ["sh510050", "sz159915"]);
  assert.deepStrictEqual(targetsWithFund.aShares, ["sh600036"]);
});

void test("scheduler - 闭市全板块跳过轮询时不应清空已缓存收盘行情（防止状态栏全部归零）", () => {
  const mockWatchlist = {
    "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
    "美股": [{ symbol: "AAPL", name: "Apple", type: "US_STOCK" }],
  };

  // 1. 全板块休市/跳过抓取：targets 全部为空
  const targets = extractTargetsFromWatchlist(mockWatchlist, {
    enabled: {
      fund: true,
      aShare: true,
      hkStock: true,
      usStock: true,
      binance: false,
      alpha: false,
    },
    skip: { fund: true, aShare: true, hkStock: true, usStock: true },
  });
  assert.strictEqual(targets.aShares.length, 0);
  assert.strictEqual(targets.usStocks.length, 0);

  // 2. 内存已有的收盘行情缓存
  const quoteCache = new Map<string, any>();
  quoteCache.set("sh600519", { symbol: "sh600519", name: "贵州茅台", price: 1800, changePercent: 1.5 });
  quoteCache.set("aapl", { symbol: "AAPL", name: "Apple", price: 230, changePercent: 0.8 });

  // 3. 验证此时判断自选是否为空：不应为空
  const isWatchlistCompletelyEmpty =
    !mockWatchlist ||
    Object.values(mockWatchlist).every((list) => !Array.isArray(list) || list.length === 0);
  assert.strictEqual(isWatchlistCompletelyEmpty, false, "用户配置了标的，不应判定为完全空自选");

  // 4. pruneQuoteCache 不会误删闭市标的
  pruneQuoteCache(mockWatchlist, quoteCache);
  assert.strictEqual(quoteCache.size, 2, "闭市标的收盘行情应完好保留在缓存中");

  // 5. 状态栏提取依然能获取到有效报价，杜绝归零
  const statusBarQuotes = extractStatusBarQuotes(mockWatchlist, quoteCache, {
    statusBarEnabled: true,
    aShare: { statusBar: true },
    usStock: { statusBar: true },
  });
  assert.strictEqual(statusBarQuotes.length, 2);
  assert.strictEqual(statusBarQuotes[0].price, 1800);
  assert.strictEqual(statusBarQuotes[1].price, 230);
});

void test("scripts/sync-version - package.json 版本变更全自动同步测试", () => {
  const req = createRequire(import.meta.url);
  const { syncVersion } = req("../scripts/sync-version.js");

  // 1. 测试当前仓库版本读取（使用 dryRun: true 确保绝对不写盘、不删除本地已有 vsix 包）
  const resCurrent = syncVersion(undefined, false, true);
  assert.strictEqual(typeof resCurrent.version, "string");
  assert.strictEqual(resCurrent.version.length > 0, true);
  assert.strictEqual(Array.isArray(resCurrent.modifiedFiles), true);
  assert.strictEqual(Array.isArray(resCurrent.deletedVsix), true);

  // 2. 隔离环境：测试 package.json 版本变动时，自动更新 README.md 与 RELEASE.md
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marketlens-sync-test-"));
  try {
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ version: "2.5.0" }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "README.md"),
      '<img src="https://img.shields.io/badge/Release-v1.1.5-blue.svg" alt="Version">',
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "README.en.md"),
      '<img src="https://img.shields.io/badge/Release-v1.1.5-blue.svg" alt="Version">',
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "RELEASE.md"),
      "npx @vscode/vsce package -o marketlens-1.1.5.vsix\ngit tag v1.1.5 && git push origin v1.1.5",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### 🚀 新特性\n- 示例改动\n",
      "utf8"
    );
    // 创建历史版本与当前版本的 vsix 测试文件
    fs.writeFileSync(path.join(tempDir, "marketlens-1.0.0.vsix"), "old-pkg-1", "utf8");
    fs.writeFileSync(path.join(tempDir, "marketlens-2.4.0.vsix"), "old-pkg-2", "utf8");
    fs.writeFileSync(path.join(tempDir, "marketlens-2.5.0.vsix"), "current-pkg", "utf8");

    // 2.1 先测试 dryRun = true 模式下的无损预检行为（零磁盘写入与删除）
    const dryRunRes = syncVersion(tempDir, false, true);
    assert.strictEqual(dryRunRes.version, "2.5.0");
    assert.strictEqual(dryRunRes.modifiedFiles.length, 4);
    assert.strictEqual(dryRunRes.deletedVsix.length, 2);
    const unmodReadme = fs.readFileSync(path.join(tempDir, "README.md"), "utf8");
    assert.strictEqual(unmodReadme.includes("Release-v1.1.5-blue.svg"), true, "dryRun 模式下不得写盘");
    const unmodChangelog = fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8");
    assert.strictEqual(unmodChangelog.includes("## [Unreleased]"), true);
    assert.strictEqual(unmodChangelog.includes("## [2.5.0]"), false, "dryRun 模式下不得写盘");
    assert.strictEqual(fs.existsSync(path.join(tempDir, "marketlens-1.0.0.vsix")), true, "dryRun 模式下不得删除文件");

    // 2.2 正式落盘执行同步
    const syncRes = syncVersion(tempDir);
    assert.strictEqual(syncRes.version, "2.5.0");
    assert.strictEqual(syncRes.modifiedFiles.length, 4);
    assert.strictEqual(syncRes.modifiedFiles.includes("README.md"), true);
    assert.strictEqual(syncRes.modifiedFiles.includes("README.en.md"), true);
    assert.strictEqual(syncRes.modifiedFiles.includes("RELEASE.md"), true);
    assert.strictEqual(syncRes.modifiedFiles.includes("CHANGELOG.md"), true);

    // 验证旧版本 vsix 自动清理，当前版本安全保留
    assert.strictEqual(Array.isArray(syncRes.deletedVsix), true);
    assert.strictEqual(syncRes.deletedVsix.length, 2);
    assert.strictEqual(syncRes.deletedVsix.includes("marketlens-1.0.0.vsix"), true);
    assert.strictEqual(syncRes.deletedVsix.includes("marketlens-2.4.0.vsix"), true);
    assert.strictEqual(fs.existsSync(path.join(tempDir, "marketlens-1.0.0.vsix")), false, "旧版 vsix 应被删除");
    assert.strictEqual(fs.existsSync(path.join(tempDir, "marketlens-2.4.0.vsix")), false, "旧版 vsix 应被删除");
    assert.strictEqual(fs.existsSync(path.join(tempDir, "marketlens-2.5.0.vsix")), true, "当前版本的 vsix 应被安全保留");

    const updatedReadme = fs.readFileSync(path.join(tempDir, "README.md"), "utf8");
    assert.strictEqual(
      updatedReadme.includes("Release-v2.5.0-blue.svg"),
      true,
      "README badge 应被自动同步为新版本号"
    );

    const updatedRelease = fs.readFileSync(path.join(tempDir, "RELEASE.md"), "utf8");
    assert.strictEqual(
      updatedRelease.includes("marketlens-2.5.0.vsix"),
      true,
      "RELEASE vsix 包名应被自动同步为新版本号"
    );
    assert.strictEqual(
      updatedRelease.includes("git tag v2.5.0 && git push origin v2.5.0"),
      true,
      "RELEASE git tag 应被自动同步为新版本号"
    );

    const updatedChangelog = fs.readFileSync(path.join(tempDir, "CHANGELOG.md"), "utf8");
    assert.strictEqual(
      updatedChangelog.includes("## [2.5.0]"),
      true,
      "CHANGELOG 应被自动同步为新版本号"
    );
    assert.strictEqual(
      updatedChangelog.includes("## [Unreleased]"),
      true,
      "CHANGELOG 顶部应保留空的 Unreleased 模板"
    );

    // 3. 测试 cleanAll = true 时，打包前彻底清理所有版本 vsix（含当前版本同名残留包）
    fs.writeFileSync(path.join(tempDir, "marketlens-2.5.0.vsix"), "current-stale-pkg", "utf8");
    const cleanAllRes = syncVersion(tempDir, true);
    assert.strictEqual(cleanAllRes.deletedVsix.includes("marketlens-2.5.0.vsix"), true);
    assert.strictEqual(fs.existsSync(path.join(tempDir, "marketlens-2.5.0.vsix")), false, "cleanAll 时当前版本 vsix 也应被彻底删除");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

void test("scripts/sync-version - 漂移判定缺口回归：CHANGELOG 缺段、语言包键集合、过期 vsix 与门禁只读", () => {
  const req = createRequire(import.meta.url);
  const { syncVersion } = req("../scripts/sync-version.js");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marketlens-sync-drift-"));
  try {
    // 1. CHANGELOG 缺当前版本段且没有 [Unreleased]：无可转化来源，必须计入无法自动修复的漂移
    fs.writeFileSync(path.join(tempDir, "package.json"), JSON.stringify({ version: "3.1.0" }, null, 2), "utf8");
    fs.writeFileSync(path.join(tempDir, "CHANGELOG.md"), "# Changelog\n\n## [3.0.0] - 2026-01-01\n", "utf8");
    let res = syncVersion(tempDir, false, true);
    assert.strictEqual(res.modifiedFiles.includes("CHANGELOG.md"), false, "无 [Unreleased] 时不得凭空改写 CHANGELOG");
    assert.strictEqual(
      res.unresolvedDrift.some((issue: string) => issue.includes("CHANGELOG.md")),
      true,
      "缺版本段且无 [Unreleased] 必须进入 unresolvedDrift"
    );

    // 2. 语言包键集合：占位符缺键、基准多出的键未翻译、语言包多出的键都必须报告
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ version: "3.1.0", displayName: "%displayName%", description: "%description%" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "package.nls.json"),
      JSON.stringify({ displayName: "MarketLens", legacyKey: "legacy" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "package.nls.zh-cn.json"),
      JSON.stringify({ displayName: "市场透镜", staleKey: "过期键" }),
      "utf8"
    );
    res = syncVersion(tempDir, false, true);
    const nlsIssues: string[] = res.unresolvedDrift;
    assert.strictEqual(
      nlsIssues.some((issue) => issue.includes("package.nls.json 缺少占位符键 %description%")),
      true,
      "package.json 引用的占位符必须在基准语言包里有键"
    );
    assert.strictEqual(
      nlsIssues.some((issue) => issue.includes("package.nls.zh-cn.json 缺少键 legacyKey")),
      true,
      "其他语言包缺键必须报告"
    );
    assert.strictEqual(
      nlsIssues.some((issue) => issue.includes("package.nls.zh-cn.json 存在基准语言包没有的键 staleKey")),
      true,
      "其他语言包多出的键必须报告"
    );

    // 2.1 完全缺少基准语言包但 package.json 引用了占位符
    fs.rmSync(path.join(tempDir, "package.nls.json"));
    fs.rmSync(path.join(tempDir, "package.nls.zh-cn.json"));
    res = syncVersion(tempDir, false, true);
    assert.strictEqual(
      res.unresolvedDrift.some((issue: string) => issue.includes("缺少 package.nls.json")),
      true
    );

    // 3. 过期 vsix 必须参与漂移判定，且 --fail-on-drift（不带 --dry-run）绝不能写盘或删包
    fs.writeFileSync(path.join(tempDir, "package.json"), JSON.stringify({ version: "3.1.0" }, null, 2), "utf8");
    fs.writeFileSync(
      path.join(tempDir, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n## [3.1.0] - 2026-01-02\n",
      "utf8"
    );
    const syncedReadme = '<img src="https://img.shields.io/badge/Release-v3.1.0-blue.svg" alt="Version">';
    fs.writeFileSync(path.join(tempDir, "README.md"), syncedReadme, "utf8");
    fs.writeFileSync(path.join(tempDir, "marketlens-3.0.0.vsix"), "stale-pkg", "utf8");

    res = syncVersion(tempDir, false, true);
    assert.strictEqual(res.modifiedFiles.length, 0, "文档与版本已同步时不应有可自动修复项");
    assert.deepStrictEqual(res.unresolvedDrift, []);
    assert.deepStrictEqual(res.deletedVsix, ["marketlens-3.0.0.vsix"], "过期 vsix 必须在预检中被识别");

    fs.mkdirSync(path.join(tempDir, "scripts"));
    fs.copyFileSync(path.join(repoRoot, "scripts", "sync-version.js"), path.join(tempDir, "scripts", "sync-version.js"));
    const failRun = spawnSync(process.execPath, [path.join(tempDir, "scripts", "sync-version.js"), "--fail-on-drift"], {
      encoding: "utf8",
    });
    assert.strictEqual(failRun.status, 1, "过期 vsix 存在时门禁必须以非零码退出");
    assert.strictEqual((failRun.stderr || "").includes("Version drift detected"), true);
    assert.strictEqual(fs.existsSync(path.join(tempDir, "marketlens-3.0.0.vsix")), true, "门禁模式不得删除 vsix");
    assert.strictEqual(fs.readFileSync(path.join(tempDir, "README.md"), "utf8"), syncedReadme, "门禁模式不得写盘");

    // 3.1 完全同步的仓库门禁必须通过
    fs.rmSync(path.join(tempDir, "marketlens-3.0.0.vsix"));
    const passRun = spawnSync(process.execPath, [path.join(tempDir, "scripts", "sync-version.js"), "--fail-on-drift"], {
      encoding: "utf8",
    });
    assert.strictEqual(passRun.status, 0, "无漂移时门禁必须以零码退出");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

void test("scripts/check-vsix - 锁文件、源码目录与 source map 必须被拦截，合规产物必须放行", () => {
  const req = createRequire(import.meta.url);
  const { readZipEntryNames, findForbiddenEntries, findDistSizeViolation, DIST_HARD_LIMIT_BYTES } = req("../scripts/check-vsix.js");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  // 1. 当前真实产物的条目集合必须零违规
  assert.deepStrictEqual(
    findForbiddenEntries([
      "extension.vsixmanifest",
      "[Content_Types].xml",
      "extension/changelog.md",
      "extension/LICENSE.txt",
      "extension/package.json",
      "extension/package.nls.json",
      "extension/package.nls.zh-cn.json",
      "extension/readme.md",
      "extension/assets/icon.png",
      "extension/assets/icon.svg",
      "extension/dist/extension.js",
    ]),
    []
  );

  // 2. 锁文件、源码/测试/脚本/文档目录与 source map 必须逐条命中
  const violations: string[] = findForbiddenEntries([
    "extension/pnpm-lock.yaml",
    "extension/package-lock.json",
    "extension/.nvmrc",
    "extension/src/extension.ts",
    "extension/test/unit.test.ts",
    "extension/test-electron/suite/activation.test.js",
    "extension/out/test-electron/runTest.js",
    "extension/scripts/build.js",
    "extension/docs/项目全面体检报告.md",
    "extension/dist/extension.js.map",
  ]);
  assert.strictEqual(violations.length, 10, `10 条非发布资产必须全部被识别，实际：${violations.join(" | ")}`);

  // 3. 解析器：合成 zip 的中央目录必须能读出全部条目名
  const buildStoreZip = (names: string[]): Buffer => {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const name of names) {
      const nameBuf = Buffer.from(name, "utf8");
      const data = Buffer.from("x", "utf8");
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(data.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(offset, 42);
      locals.push(local, nameBuf, data);
      centrals.push(central, nameBuf);
      offset += local.length + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(names.length, 8);
    eocd.writeUInt16LE(names.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralBuf, eocd]);
  };

  const zipNames = ["extension/package.json", "extension/pnpm-lock.yaml"];
  assert.deepStrictEqual(readZipEntryNames(buildStoreZip(zipNames)), zipNames);
  assert.throws(() => readZipEntryNames(Buffer.from("not a zip at all")), /不是有效的 zip 文件/);

  // 3.5 单文件体积门禁：红线内放行，超限必须给出含阈值字节数的说明
  assert.strictEqual(findDistSizeViolation(DIST_HARD_LIMIT_BYTES), null, "恰好等于红线必须放行");
  assert.strictEqual(findDistSizeViolation(DIST_HARD_LIMIT_BYTES - 1), null, "红线以内必须放行");
  assert.match(
    String(findDistSizeViolation(DIST_HARD_LIMIT_BYTES + 1)),
    /450000/,
    "超过单文件红线必须拦截，并给出阈值字节数"
  );
  assert.strictEqual(findDistSizeViolation(Number.NaN), null, "非法输入不得误判为超限");

  // 4. CLI：违规产物必须以非零码退出，合规产物必须通过
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marketlens-vsix-check-"));
  try {
    const badPath = path.join(tempDir, "marketlens-9.9.9.vsix");
    const goodPath = path.join(tempDir, "marketlens-9.9.8.vsix");
    fs.writeFileSync(badPath, buildStoreZip(["extension/package.json", "extension/pnpm-lock.yaml"]));
    fs.writeFileSync(goodPath, buildStoreZip(["extension/package.json", "extension/dist/extension.js"]));

    const scriptPath = path.join(repoRoot, "scripts", "check-vsix.js");
    const badRun = spawnSync(process.execPath, [scriptPath, badPath], { encoding: "utf8" });
    assert.strictEqual(badRun.status, 1, "含锁文件的产物必须让门禁失败");
    assert.strictEqual((badRun.stderr || "").includes("pnpm-lock.yaml"), true);

    const goodRun = spawnSync(process.execPath, [scriptPath, goodPath], { encoding: "utf8" });
    assert.strictEqual(goodRun.status, 0, "合规产物必须通过门禁");

    const missingRun = spawnSync(process.execPath, [scriptPath, path.join(tempDir, "missing.vsix")], {
      encoding: "utf8",
    });
    assert.strictEqual(missingRun.status, 1, "产物缺失必须让门禁失败");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

void test("scripts/prepare-release-changelog - CHANGELOG 有未提交改动时必须拒绝切片，干净工作区与非 git 环境按原流程工作", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marketlens-changelog-"));
  try {
    fs.mkdirSync(path.join(tempDir, "scripts"));
    fs.copyFileSync(
      path.join(repoRoot, "scripts", "prepare-release-changelog.js"),
      path.join(tempDir, "scripts", "prepare-release-changelog.js")
    );
    const changelogPath = path.join(tempDir, "CHANGELOG.md");
    const backupPath = path.join(tempDir, ".CHANGELOG.full.bak");
    const fullChangelog =
      "# Changelog\n\n## [Unreleased]\n\n## [1.0.3] - 2026-01-03\n\n## [1.0.2] - 2026-01-02\n\n## [1.0.1] - 2026-01-01\n\n## [1.0.0] - 2025-12-31\n";
    fs.writeFileSync(changelogPath, fullChangelog, "utf8");

    // 阻止 git 向上层目录查找仓库，保证「非 git 环境」这一分支可确定复现
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(tempDir) };
    const runScript = (args: string[]) =>
      spawnSync(process.execPath, [path.join(tempDir, "scripts", "prepare-release-changelog.js"), ...args], {
        encoding: "utf8",
        env,
      });
    const git = (args: string[]) =>
      spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: tempDir,
        encoding: "utf8",
        env,
      });

    // 1. 非 git 环境：无法校验时告警并继续切片
    const noGitRun = runScript([]);
    assert.strictEqual(noGitRun.status, 0, "非 git 环境应告警后继续");
    assert.strictEqual((noGitRun.stderr || "").includes("无法通过 git 校验"), true);
    assert.strictEqual(fs.readFileSync(changelogPath, "utf8").includes("## [1.0.0]"), false, "应只保留最近 3 个版本");
    assert.strictEqual(fs.existsSync(backupPath), true);

    // 2. --restore 必须还原全量日志并清理备份
    const restoreRun = runScript(["--restore"]);
    assert.strictEqual(restoreRun.status, 0);
    assert.strictEqual(fs.readFileSync(changelogPath, "utf8"), fullChangelog);
    assert.strictEqual(fs.existsSync(backupPath), false);

    // 3. git 仓库且 CHANGELOG 已提交：正常切片
    assert.strictEqual(git(["init", "-q"]).status, 0);
    assert.strictEqual(git(["add", "CHANGELOG.md"]).status, 0);
    assert.strictEqual(git(["commit", "-q", "-m", "init"]).status, 0);
    const cleanRun = runScript([]);
    assert.strictEqual(cleanRun.status, 0, "CHANGELOG 已提交时应允许切片");
    assert.strictEqual(fs.readFileSync(changelogPath, "utf8").includes("## [1.0.0]"), false);
    assert.strictEqual(runScript(["--restore"]).status, 0);

    // 4. CHANGELOG 存在未提交改动：必须拒绝切片，且不得留下备份或截断文件
    fs.appendFileSync(changelogPath, "\n- 尚未提交的改动\n", "utf8");
    const dirtyContent = fs.readFileSync(changelogPath, "utf8");
    const dirtyRun = runScript([]);
    assert.strictEqual(dirtyRun.status, 1, "未提交改动时必须拒绝切片");
    assert.strictEqual((dirtyRun.stderr || "").includes("存在未提交改动"), true);
    assert.strictEqual(fs.readFileSync(changelogPath, "utf8"), dirtyContent, "拒绝切片时不得改动 CHANGELOG");
    assert.strictEqual(fs.existsSync(backupPath), false, "拒绝切片时不得生成备份");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

void test("ASSET_TYPE_TO_SECTION_MAP - 资产底层类型与市场板块映射覆盖性校验", () => {
  assert.strictEqual(ASSET_TYPE_TO_SECTION_MAP["A_SHARE"], "aShare");
  assert.strictEqual(ASSET_TYPE_TO_SECTION_MAP["HK_STOCK"], "hkStock");
  assert.strictEqual(ASSET_TYPE_TO_SECTION_MAP["US_STOCK"], "usStock");
  assert.strictEqual(ASSET_TYPE_TO_SECTION_MAP["CRYPTO"], "binance");
  assert.strictEqual(ASSET_TYPE_TO_SECTION_MAP["BSC_TOKEN"], "alpha");
  assert.strictEqual(ASSET_TYPE_TO_SECTION_MAP["ALPHA_TOKEN"], "alpha");
});

void test("NORMALIZE_SYMBOL_KEY_CLIENT_SCRIPT - 前端 Webview 注入脚本与后端 TS 实现 100% 同源无漂移校验", () => {
  // 使用 Function 动态评估客户端脚本提取出的 getSymbolKey
  const clientEvalFn = new Function(`${NORMALIZE_SYMBOL_KEY_CLIENT_SCRIPT}; return getSymbolKey;`)() as (sym: string) => string;

  const testCases = [
    "00700",
    "hk00700",
    "hk700",
    "06030",
    "hk06030",
    "AAPL",
    "usAAPL",
    "us.AAPL",
    "us_AAPL",
    "us-AAPL",
    "usAMD",
    "AMD",
    "USB",
    "usUSB",
    "us.USB",
    "sh600519",
    "600519",
    "sz000001",
    "bj920002",
    "BTCUSDT",
    "btcusdt",
    "SOL/USDT",
    "0x2170ed0880ac9a755fd29b2688956bd959f933f8",
    "usBRK.B",
    "us.BRK.B",
    "",
  ];

  for (const sym of testCases) {
    const backendResult = normalizeSymbolKey(sym);
    const clientResult = clientEvalFn(sym);
    assert.strictEqual(
      clientResult,
      backendResult,
      `标的 "${sym}" 在前端脚本中的归一化结果 "${clientResult}" 与后端 TS 结果 "${backendResult}" 不一致！`
    );
  }
});

void test("scripts/sync-readme-en - Markdown 语法隔离保护与专有名词映射测试", async () => {
  const req = createRequire(import.meta.url);
  const { computeHash, protectMarkdown, restoreMarkdown, GLOSSARY_MAP, syncReadmeEn } = req("../scripts/sync-readme-en.js");

  // 1. 哈希计算一致性
  const hash1 = computeHash("hello world");
  const hash2 = computeHash("hello world");
  const hash3 = computeHash("hello world 2");
  assert.strictEqual(hash1, hash2, "相同内容哈希值应严格相等");
  assert.notStrictEqual(hash1, hash3, "不同内容哈希值不应相等");

  // 2. Markdown 占位保护与还原（代码块、内联代码、HTML标签、图片徽章、链接URL）
  const sampleMarkdown = [
    "# Title",
    "<p align=\"center\"><img src=\"icon.png\"></p>",
    "Use `npm test` to run tests.",
    "```typescript",
    "const a = 1;",
    "```",
    "Visit [GitHub](https://github.com/DevQQQQQ/marketLens).",
    "![Badge](https://img.shields.io/badge/1-2)",
  ].join("\n");

  const { processed, tokens } = protectMarkdown(sampleMarkdown);
  assert.strictEqual(tokens.length >= 5, true, "应识别并提取至少 5 个受保护的 Markdown 占位符");
  assert.strictEqual(processed.includes("https://github.com/DevQQQQQ/marketLens"), false, "URL应被占位符替换保护");
  assert.strictEqual(processed.includes("const a = 1;"), false, "代码块内容应被占位符替换保护");

  const restored = restoreMarkdown(processed, tokens);
  assert.strictEqual(restored, sampleMarkdown, "还原后内容应与原 Markdown 100% 字节无损匹配");

  // 3. 专有名词映射字典覆盖校验
  let testText = "支持老板键一键隐藏，提供摸鱼模式和颜色脱敏，具备活跃集修剪与六合一全能行情。";
  for (const [pattern, replacement] of GLOSSARY_MAP) {
    testText = testText.replace(pattern, replacement);
  }
  assert.strictEqual(testText.includes("Boss Key"), true, "老板键应映射为 Boss Key");
  assert.strictEqual(testText.includes("Active-Set Pruning"), true, "活跃集修剪应映射为 Active-Set Pruning");
  assert.strictEqual(testText.includes("6-in-1 Unified Market Coverage"), true, "六合一全能行情应映射为 6-in-1 Unified Market Coverage");

  // 4. 沙盒隔离环境下的同步与幂等性测试（杜绝真实仓库写盘副作用）
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marketlens-readme-sync-"));
  try {
    fs.mkdirSync(path.join(tempDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, "README.md"),
      "# MarketLens\nhttps://img.shields.io/badge/Release-v1.1.7-blue.svg\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "README.en.md"),
      "# MarketLens EN\nhttps://img.shields.io/badge/Release-v1.1.6-blue.svg\n",
      "utf8"
    );

    const syncResult = await syncReadmeEn(tempDir, false);
    assert.strictEqual(syncResult, true, "沙盒目录下同步应返回 true");

    const updatedEn = fs.readFileSync(path.join(tempDir, "README.en.md"), "utf8");
    assert.strictEqual(
      updatedEn.includes("Release-v1.1.7-blue.svg"),
      true,
      "README.en.md 徽章应与 README.md 同步更新为 v1.1.7"
    );
    assert.strictEqual(
      fs.existsSync(path.join(tempDir, "scripts", ".readme-hash")),
      true,
      ".readme-hash 应在沙盒 scripts 目录下生成"
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

void test("autoCollapseClosedGroups - 休市自动折叠与状态栏过滤纯算法测试", () => {
  // 1. 测试时间基准
  // 周日 10:00 UTC (北京时间 18:00 周日，A股/港股/美股全休市，加密资产全天开盘)
  const sundayClosed = new Date("2026-09-20T10:00:00.000Z");
  // 周五 02:00 UTC (北京时间 10:00 周五，A股/基金盘中正常开盘)
  const fridayOpen = new Date("2026-09-18T02:00:00.000Z");

  // 2. isItemMarketClosed 标的级休市判定
  assert.strictEqual(isItemMarketClosed({ symbol: "sh600519", type: "A_SHARE" }, "A股", sundayClosed), true);
  assert.strictEqual(isItemMarketClosed({ symbol: "hk00700", type: "HK_STOCK" }, "港股", sundayClosed), true);
  assert.strictEqual(isItemMarketClosed({ symbol: "usAAPL", type: "US_STOCK" }, "美股", sundayClosed), true);
  assert.strictEqual(isItemMarketClosed({ symbol: "510300" }, "场内基金", sundayClosed), true);
  // 加密资产 24/7 永不休市
  assert.strictEqual(isItemMarketClosed({ symbol: "BTCUSDT", type: "CRYPTO" }, "Binance", sundayClosed), false);
  assert.strictEqual(isItemMarketClosed({ symbol: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", type: "ALPHA_TOKEN" }, "Alpha", sundayClosed), false);

  // 开盘时段
  assert.strictEqual(isItemMarketClosed({ symbol: "sh600519", type: "A_SHARE" }, "A股", fridayOpen), false);
  assert.strictEqual(isItemMarketClosed({ symbol: "510300" }, "场内基金", fridayOpen), false);

  // 3. isGroupMarketClosed 分组级休市判定
  assert.strictEqual(
    isGroupMarketClosed("🇨🇳 A股", [{ symbol: "sh600519", type: "A_SHARE" }, { symbol: "sz000001", type: "A_SHARE" }], sundayClosed),
    true
  );
  assert.strictEqual(
    isGroupMarketClosed("📁 场内基金", [{ symbol: "510300" }], sundayClosed),
    true
  );
  assert.strictEqual(
    isGroupMarketClosed("💰 Binance", [{ symbol: "BTCUSDT", type: "CRYPTO" }], sundayClosed),
    false
  );
  // 混杂资产分组：只要组内包含 24/7 开盘标的，该组即不判定为全休市
  assert.strictEqual(
    isGroupMarketClosed("自选", [{ symbol: "sh600519", type: "A_SHARE" }, { symbol: "BTCUSDT", type: "CRYPTO" }], sundayClosed),
    false
  );
  // 空组推导
  assert.strictEqual(isGroupMarketClosed("A股", [], sundayClosed), true);
  assert.strictEqual(isGroupMarketClosed("Binance", [], sundayClosed), false);

  // 4. extractStatusBarQuotes 在 autoCollapseClosedGroups 开启时的状态栏过滤
  const mockWatchlist = {
    "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
    "场内基金": [{ symbol: "510300", name: "300ETF" }],
    "美股": [{ symbol: "usAAPL", name: "苹果", type: "US_STOCK" }],
    "Binance": [{ symbol: "BTCUSDT", name: "BTC", type: "CRYPTO" }],
  };
  const mockCache = new Map<string, any>();
  mockCache.set("sh600519", { symbol: "sh600519", name: "贵州茅台", price: 1780, changePercent: 1.2 });
  mockCache.set("510300", { symbol: "510300", name: "300ETF", price: 3.5, changePercent: 0.5 });
  mockCache.set("aapl", { symbol: "usAAPL", name: "苹果", price: 220, changePercent: -0.8 });
  mockCache.set("btcusdt", { symbol: "BTCUSDT", name: "BTC", price: 65000, changePercent: 2.5 });

  // 4.1 未开启休市过滤：4 个标的全量参与轮播
  const allQuotes = extractStatusBarQuotes(mockWatchlist, mockCache, {
    statusBarEnabled: true,
    autoCollapseClosedGroups: false,
    now: sundayClosed,
  });
  assert.strictEqual(allQuotes.length, 4);

  // 4.2 开启休市过滤：A股/基金/美股休市被自动剔除，仅保留 24/7 的 BTCUSDT
  const filteredQuotes = extractStatusBarQuotes(mockWatchlist, mockCache, {
    statusBarEnabled: true,
    autoCollapseClosedGroups: true,
    now: sundayClosed,
  });
  assert.strictEqual(filteredQuotes.length, 1);
  assert.strictEqual(filteredQuotes[0].symbol, "BTCUSDT");

  // 4.3 若用户仅关注 A 股与基金，且处于休市时：返回空数组（状态栏静默隐藏）
  const aShareOnlyWatchlist = {
    "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
    "场内基金": [{ symbol: "510300", name: "300ETF" }],
  };
  const emptyClosedQuotes = extractStatusBarQuotes(aShareOnlyWatchlist, mockCache, {
    statusBarEnabled: true,
    autoCollapseClosedGroups: true,
    now: sundayClosed,
  });
  assert.strictEqual(emptyClosedQuotes.length, 0);
});

void test("buildGroupNodeId - 休市分组节点 id 随会话失效以规避 VS Code 展开记忆", () => {
  // 1. 休市 + 自动折叠开启：id 必须携带会话标识。
  //    否则 VS Code 会按同一节点句柄恢复用户上一次的手动展开，覆盖「休市默认折叠」语义
  assert.strictEqual(buildGroupNodeId("基金", true, true, "s1"), "group_基金@closed#s1");
  assert.notStrictEqual(
    buildGroupNodeId("基金", true, true, "s1"),
    buildGroupNodeId("基金", true, true, "s2")
  );

  // 2. 开盘分组：id 保持稳定，用户手动折叠的偏好得以跨会话保留
  assert.strictEqual(buildGroupNodeId("Binance", true, false, "s1"), "group_Binance");
  assert.strictEqual(
    buildGroupNodeId("Binance", true, false, "s1"),
    buildGroupNodeId("Binance", true, false, "s2")
  );

  // 3. 自动折叠开关关闭：即使处于休市也退回稳定 id
  assert.strictEqual(buildGroupNodeId("基金", false, true, "s1"), "group_基金");
  assert.strictEqual(
    buildGroupNodeId("基金", false, true, "s1"),
    buildGroupNodeId("基金", false, true, "s2")
  );

  // 4. 同一会话内不同分组的 id 互不冲突
  assert.notStrictEqual(
    buildGroupNodeId("基金", true, true, "s1"),
    buildGroupNodeId("🇨🇳 A股", true, true, "s1")
  );

  // 5. 用户显式「全部展开」：所有分组（含开盘分组）都必须换 id，
  //    否则 VS Code 会沿用「用户上一次折叠」的记忆，导致 collapsibleState=Expanded 被覆盖
  assert.strictEqual(buildGroupNodeId("基金", true, true, "s1", true), "group_基金@open#s1");
  assert.strictEqual(buildGroupNodeId("Binance", true, false, "s1", true), "group_Binance@open#s1");
  assert.notStrictEqual(
    buildGroupNodeId("基金", true, true, "s1", true),
    buildGroupNodeId("基金", true, true, "s1", false)
  );

  // 6. forceExpanded 默认参数向后兼容：不传时与显式传 false 完全一致
  assert.strictEqual(
    buildGroupNodeId("基金", true, true, "s1"),
    buildGroupNodeId("基金", true, true, "s1", false)
  );
});

void test("backupHelper - 配置导出与导入校验契约", () => {
  const sampleConfig: any = {
    autoRefresh: true,
    refreshInterval: 6000,
    maskMode: false,
    colorNeutral: false,
    colorScheme: "redUpGreenDown",
    autoCollapseClosedGroups: true,
    proxyPort: 7890,
    proxyUrl: "http://127.0.0.1:7890",
    fund: { enabled: true, networkMode: "direct", proxyUrl: "http://127.0.0.1:7890", stopOnMarketClosed: true, statusBar: true },
    aShare: { enabled: true, networkMode: "direct", proxyUrl: "http://127.0.0.1:7890", stopOnMarketClosed: true, statusBar: true },
    hkStock: { enabled: true, networkMode: "direct", proxyUrl: "http://127.0.0.1:7890", stopOnMarketClosed: true, statusBar: true },
    usStock: { enabled: true, networkMode: "direct", proxyUrl: "http://127.0.0.1:7890", stopOnMarketClosed: true, statusBar: true },
    binance: { enabled: true, networkMode: "proxy", proxyUrl: "http://127.0.0.1:7890", statusBar: true },
    alpha: { enabled: true, networkMode: "proxy", proxyUrl: "http://127.0.0.1:7890", statusBar: true },
    watchlist: {
      "A股": [
        { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" },
        { symbol: "sz000001", name: "平安银行", type: "A_SHARE" },
      ],
      "Binance": [
        { symbol: "BTCUSDT", name: "BTC/USDT", type: "CRYPTO" },
      ],
    },
    alerts: {
      "sh600519": { symbol: "sh600519", name: "贵州茅台", above: 2000, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 15,
    statusBar: { enabled: true, compact: true, holdingEnabled: true, holdingInterval: 5 },
    portfolio: { baseCurrency: "USD", sidebarSummaryEnabled: true },
  };

  const sampleSortModes: any = {
    "A股": "changeDesc",
    "Binance": "priceDesc",
  };

  // 1. 生成备份对象
  const backup = generateBackupData(sampleConfig, sampleSortModes, "1.1.11");
  assert.strictEqual(backup.version, "1.1.11");
  assert.strictEqual(backup.schemaVersion, 1);
  assert.ok(typeof backup.exportedAt === "string");
  assert.strictEqual(backup.settings.autoRefresh, true);
  assert.strictEqual(backup.settings.refreshInterval, 6000);
  assert.strictEqual(backup.settings.colorScheme, "redUpGreenDown");
  assert.strictEqual(backup.settings.proxyPort, 7890);
  assert.strictEqual(backup.settings.statusBarCompact, true);
  assert.strictEqual(backup.settings.portfolio?.baseCurrency, "USD");
  assert.strictEqual(backup.settings.watchlist?.["A股"]?.length, 2);
  assert.strictEqual(backup.settings.alerts?.["sh600519"]?.above, 2000);
  assert.strictEqual(backup.groupSortModes?.["A股"], "changeDesc");

  // 2. 校验标准备份对象
  const val1 = validateBackupData(backup);
  assert.strictEqual(val1.valid, true);
  assert.strictEqual(val1.summary?.totalSymbols, 3);
  assert.strictEqual(val1.summary?.groupCount, 2);
  assert.strictEqual(val1.summary?.alertCount, 1);
  assert.strictEqual(val1.data?.settings.colorScheme, "redUpGreenDown");
  assert.strictEqual(val1.data?.settings.statusBarCompact, true);
  assert.strictEqual(val1.data?.settings.portfolio?.baseCurrency, "USD");
  assert.strictEqual(val1.data?.groupSortModes?.["A股"], "changeDesc");

  // 3. 校验平铺结构（无 settings 包装，直接顶层配置）兼容
  const flatConfig = {
    watchlist: {
      "港股": ["hk00700"],
    },
    alerts: {
      "hk00700": { symbol: "hk00700", below: 300, enabled: true },
    },
    colorScheme: "greenUpRedDown",
  };
  const val2 = validateBackupData(flatConfig);
  assert.strictEqual(val2.valid, true);
  assert.strictEqual(val2.summary?.totalSymbols, 1);
  assert.strictEqual(val2.summary?.alertCount, 1);
  assert.strictEqual(val2.data?.settings.watchlist?.["港股"]?.[0]?.symbol, "hk00700");

  // 4. 非法数据防御
  assert.strictEqual(validateBackupData(null).valid, false);
  assert.strictEqual(validateBackupData("").valid, false);
  assert.strictEqual(validateBackupData([]).valid, false);
  assert.strictEqual(validateBackupData({ watchlist: "not an object" }).valid, false);
  assert.strictEqual(validateBackupData({ watchlist: { "A股": "not an array" } }).valid, false);
  assert.strictEqual(validateBackupData({ alerts: "not an object" }).valid, false);

  // 4.0 schemaVersion 显式校验：仅接受数字 1；未来版本或非数字类型一律拒绝，不得按 v1 静默误读
  assert.strictEqual(validateBackupData({ schemaVersion: 1, settings: { watchlist: {} } }).valid, true);
  assert.strictEqual(validateBackupData({ schemaVersion: 2, settings: { watchlist: {} } }).valid, false);
  assert.strictEqual(validateBackupData({ schemaVersion: "1", settings: { watchlist: {} } }).valid, false);
  assert.strictEqual(validateBackupData({ schemaVersion: null, settings: { watchlist: {} } }).valid, false);

  // 5. 平铺结构缺失 watchlist/alerts 时不回填空对象（避免导入时清空现有自选和预警）
  const noWatchlist = validateBackupData({ autoRefresh: false });
  assert.strictEqual(noWatchlist.valid, true);
  assert.strictEqual(noWatchlist.data?.settings.watchlist, undefined);
  assert.strictEqual(noWatchlist.data?.settings.alerts, undefined);

  // 6. 脏数组元素清洗：只保留有效 string symbol 或带合法 symbol 的对象
  const dirtyWatchlist = validateBackupData({
    watchlist: {
      "A股": ["sh600030", null, { symbol: 123 }, { symbol: "sz000001", type: "A_SHARE" }],
      "美股": [{ symbol: "  AAPL  ", name: 123 as any, type: "US_STOCK" }, null, "非法保留"],
    },
    alerts: {
      "sh600030": { symbol: "sh600030", above: 100, enabled: true },
      bad: null,
      bad2: { symbol: 456 },
    },
  });
  assert.strictEqual(dirtyWatchlist.valid, true);
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["A股"]?.length, 2);
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["A股"]?.[0]?.symbol, "sh600030");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["A股"]?.[0]?.type, "A_SHARE");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["A股"]?.[1]?.symbol, "sz000001");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["A股"]?.[1]?.type, "A_SHARE");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["美股"]?.length, 2);
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["美股"]?.[0]?.symbol, "AAPL");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["美股"]?.[0]?.name, undefined);
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["美股"]?.[0]?.type, "US_STOCK");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["美股"]?.[1]?.symbol, "非法保留");
  assert.strictEqual(dirtyWatchlist.data?.settings.watchlist?.["美股"]?.[1]?.type, "US_STOCK");
  assert.strictEqual(dirtyWatchlist.data?.settings.alerts?.["sh600030"]?.above, 100);
  assert.strictEqual(dirtyWatchlist.data?.settings.alerts?.["sh600030"]?.enabled, true);
  assert.strictEqual(dirtyWatchlist.data?.settings.alerts?.["bad"], undefined);
  assert.strictEqual(dirtyWatchlist.data?.settings.alerts?.["bad2"], undefined);
});

void test("sanitizeWatchlist - 容错清洗、null过滤与裸字符串规整", () => {
  // 1. 根级别非法数据兜底
  assert.deepStrictEqual(sanitizeWatchlist(null), {});
  assert.deepStrictEqual(sanitizeWatchlist(undefined), {});
  assert.deepStrictEqual(sanitizeWatchlist("string"), {});
  assert.deepStrictEqual(sanitizeWatchlist(123), {});
  assert.deepStrictEqual(sanitizeWatchlist([]), {});

  // 2. 分组为 null / 非数组时规整为空数组
  const nonArrayGroup = sanitizeWatchlist({
    "A股": null,
    "港股": "not-an-array",
    "美股": { symbol: "AAPL" },
  });
  assert.deepStrictEqual(nonArrayGroup, {
    "A股": [],
    "港股": [],
    "美股": [],
  });

  // 3. 裸字符串自动包装为合规 WatchConfigItem 并正确推导板块
  const rawStringWatchlist = sanitizeWatchlist({
    "自选A股": ["sh600519", "000001", "  601318  "],
    "港股": ["00700", "hk09988"],
    "美股": ["AAPL", "TSLA"],
    "Crypto": ["BTCUSDT", "ETHUSDT"],
  });
  assert.strictEqual(rawStringWatchlist["自选A股"].length, 3);
  assert.strictEqual(rawStringWatchlist["自选A股"][0].symbol, "sh600519");
  assert.strictEqual(rawStringWatchlist["自选A股"][0].type, "A_SHARE");
  assert.strictEqual(rawStringWatchlist["自选A股"][2].symbol, "601318");

  assert.strictEqual(rawStringWatchlist["港股"][0].symbol, "00700");
  assert.strictEqual(rawStringWatchlist["港股"][0].type, "HK_STOCK");

  assert.strictEqual(rawStringWatchlist["美股"][0].symbol, "AAPL");
  assert.strictEqual(rawStringWatchlist["美股"][0].type, "US_STOCK");

  assert.strictEqual(rawStringWatchlist["Crypto"][0].symbol, "BTCUSDT");
  assert.strictEqual(rawStringWatchlist["Crypto"][0].type, "CRYPTO");

  // 4. 脏元素过滤（null, undefined, 数字, 无 symbol, symbol 为空）
  const dirtyItems = sanitizeWatchlist({
    "A股": [
      null,
      undefined,
      123,
      {},
      { name: "只有名称没有代码" },
      { symbol: "   " },
      { symbol: 456 },
      { symbol: "sh600030", name: "  中信证券  ", type: "A_SHARE" },
      { symbol: "sz000001", name: "", type: "UNKNOWN_TYPE" as any },
    ],
  });
  assert.strictEqual(dirtyItems["A股"].length, 2);
  assert.strictEqual(dirtyItems["A股"][0].symbol, "sh600030");
  assert.strictEqual(dirtyItems["A股"][0].name, "中信证券");
  assert.strictEqual(dirtyItems["A股"][0].type, "A_SHARE");
  assert.strictEqual(dirtyItems["A股"][1].symbol, "sz000001");
  assert.strictEqual(dirtyItems["A股"][1].name, undefined);
  assert.strictEqual(dirtyItems["A股"][1].type, "A_SHARE");
});

void test("batchReorderWatchlist - 脏元素（含 null/空对象）防御与同组拖拽安全性", () => {
  const dirtyWatchlist: Record<string, any[]> = {
    "A股": [
      null,
      { symbol: "sh600519", type: "A_SHARE" },
      undefined,
      { symbol: "sz000001", type: "A_SHARE" },
      {},
    ],
  };

  // 尝试将 sz000001 移动到 sh600519 前面，即使组内含有 null/undefined 也绝不抛出 TypeError
  const reordered = batchReorderWatchlist(dirtyWatchlist, [
    { sourceGroup: "A股", sourceSymbol: "sz000001" },
  ], "A股", "sh600519");

  assert.notStrictEqual(reordered, null);
  const symbols = reordered!["A股"].map((x) => x?.symbol).filter(Boolean);
  assert.deepStrictEqual(symbols, ["sz000001", "sh600519"]);
});

void test("scheduler - 网络持续故障退避计数与自动复位守卫", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const mockMarketManager: any = {
    clearInvalidCache: () => {},
    pruneInvalidCaches: () => {},
    // 失败必须以通道级清单表达：空行情本身可能是失效标的被抑制，不再猜测为网络故障
    pollAll: async () => ({ quotes: [], failedTencentSections: ["A股"], failedCryptoSections: [] }),
  };
  const mockTreeProvider: any = {
    setAlerts: () => {},
    buildTree: () => {},
    applyQuotes: () => {},
    isEmpty: () => false,
  };
  const mockStatusBar: any = {
    setQuotes: () => {},
    show: () => {},
    hide: () => {},
    isBossKeyActive: () => false,
    isMaskModeActive: () => false,
  };
  const mockTreeView: any = { visible: true };

  const scheduler = new RefreshScheduler({
    marketManager: mockMarketManager,
    treeProvider: mockTreeProvider,
    statusBar: mockStatusBar,
    treeView: mockTreeView,
  });

  const vscode = await import("vscode");
  const originalWatchlist = vscode.workspace.getConfiguration("marketlens").get("watchlist");
  await vscode.workspace.getConfiguration("marketlens").update("watchlist", {
    "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }]
  }, vscode.ConfigurationTarget.Global);

  try {
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 0);

    // 1. 模拟通道级全失败：failedTencentSections 非空时递增
    await scheduler.refresh(true);
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 1);

    await scheduler.refresh(true);
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 2);

    // 2. 模拟拉取成功：quotes > 0 时立即自动复位为 0
    mockMarketManager.pollAll = async () => ({
      quotes: [
        { id: "sh600519", symbol: "sh600519", name: "茅台", type: "A_SHARE", price: 1800, changePercent: 1.5 }
      ],
      failedTencentSections: [],
      failedCryptoSections: [],
    });
    await scheduler.refresh(true);
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 0, "成功抓取后失败计数必须立即复位为 0");

    // 2b. 空行情但无通道失败（失效标的被抑制）：不得误计网络故障
    mockMarketManager.pollAll = async () => ({ quotes: [], failedTencentSections: [], failedCryptoSections: [] });
    await scheduler.refresh(true);
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 0, "空行情且无通道失败不得递增退避计数");

    // 3. stop 也会清零
    mockMarketManager.pollAll = async () => ({ quotes: [], failedTencentSections: ["A股"], failedCryptoSections: [] });
    await scheduler.refresh(true);
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 1);
    scheduler.stop();
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 0, "stop 必须重置连续网络失败计数");
  } finally {
    scheduler.dispose();
    await vscode.workspace.getConfiguration("marketlens").update("watchlist", originalWatchlist, vscode.ConfigurationTarget.Global);
  }
});

void test("scheduler - refreshInterval 为 0 或负数时安全兜底 >= 1000ms 且 refreshGroup 并发冲突入队补跑", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { GroupItem } = await import("../src/ui/watchlistProvider.ts");
  const vscode = await import("vscode");

  let groupPolled = 0;
  let releaseSlowRefresh: (() => void) | undefined;

  const mockMarketManager: any = {
    clearInvalidCache: () => {},
    pruneInvalidCaches: () => {},
    pollAll: async (targets: any) => {
      if (releaseSlowRefresh) {
        const waitPromise = new Promise<void>((res) => {
          const prev = releaseSlowRefresh!;
          releaseSlowRefresh = () => {
            prev();
            res();
          };
        });
        await waitPromise;
      }
      if (targets.aShares?.includes("sh600519") && targets.usStocks?.length === 0) {
        groupPolled++;
      }
      return { quotes: [], failedTencentSections: ["A股", "美股"], failedCryptoSections: [] };
    },
  };
  const mockTreeProvider: any = {
    setAlerts: () => {},
    buildTree: () => {},
    applyQuotes: () => {},
    isEmpty: () => false,
  };
  let backoffArgs: { failures: number; seconds: number } | undefined;
  const mockStatusBar: any = {
    setQuotes: () => {},
    show: () => {},
    hide: () => {},
    setNetworkBackoff: (failures: number, seconds: number) => {
      backoffArgs = { failures, seconds };
    },
    isBossKeyActive: () => false,
    isMaskModeActive: () => false,
  };
  const mockTreeView: any = { visible: true };

  const scheduler = new RefreshScheduler({
    marketManager: mockMarketManager,
    treeProvider: mockTreeProvider,
    statusBar: mockStatusBar,
    treeView: mockTreeView,
  });

  const cfg = vscode.workspace.getConfiguration("marketlens");
  const origInterval = cfg.get("refreshInterval");
  const origWatchlist = cfg.get("watchlist");

  try {
    // 1. 验证 refreshInterval 设为 0 或负数时，scheduleNextTick 兜底 >= 1000ms，且退避状态同步到 StatusBar
    await cfg.update("refreshInterval", -500, vscode.ConfigurationTarget.Global);
    await cfg.update("watchlist", {
      "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
      "美股": [{ symbol: "usAAPL", name: "Apple", type: "US_STOCK" }],
    }, vscode.ConfigurationTarget.Global);

    await scheduler.refresh(true);
    await scheduler.refresh(true);
    assert.strictEqual(scheduler.getConsecutiveNetworkFailures(), 2);
    assert.ok(backoffArgs, "scheduleNextTick 必须调用 statusBar.setNetworkBackoff");
    assert.strictEqual(backoffArgs!.failures, 2);
    // standardInterval 兜底 >= 1000ms（当 refreshInterval = -500 时回退 5000ms 或 >= 1000ms），绝不为 0 或负数
    assert.ok(backoffArgs!.seconds >= 1, `退避秒数必须 >= 1s (实际: ${backoffArgs!.seconds}s)`);

    // 2. 验证 refreshGroup 在全量刷新进行中（isRefreshing = true）时不会静默丢弃，
    // 而是进入 pendingGroupRefreshes 队列，由在飞轮次的 finishRefreshCycle 补跑
    // （旧 retryTimer 窗口耗尽会静默丢弃意图，已被持久队列取代）
    (scheduler as any).isRefreshing = true;
    const dummyGroup = new GroupItem("A股", []);
    await scheduler.refreshGroup(dummyGroup);

    assert.strictEqual(groupPolled, 0, "在飞期间不得并发执行分组刷新");
    assert.strictEqual((scheduler as any).pendingGroupRefreshes.size, 1, "refreshGroup 并发冲突时应入队等待");
    assert.ok((scheduler as any).pendingGroupRefreshes.has("A股"));

    // 模拟在飞全量刷新结束：finishRefreshCycle 必须补跑排队的分组刷新
    (scheduler as any).finishRefreshCycle(false);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(groupPolled, 1, "在飞轮次结束后应自动补执行被排队的 refreshGroup");
    assert.strictEqual((scheduler as any).pendingGroupRefreshes.size, 0, "补跑后队列应清空");
  } finally {
    scheduler.dispose();
    await cfg.update("refreshInterval", origInterval, vscode.ConfigurationTarget.Global);
    await cfg.update("watchlist", origWatchlist, vscode.ConfigurationTarget.Global);
  }
});

void test("StatusBar & Extension - 网络退避 Tooltip 呈现与老板键期间 Webview 修改 maskMode 联动退出专注模式", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const { activate, deactivate } = await import("../src/extension.ts");
  const { SettingsWebviewPanel } = await import("../src/ui/settingsWebview.ts");
  const vscode = await import("vscode");

  // 1. 验证 StatusBar.setNetworkBackoff 在正常模式下追加退避告警 Tooltip，在伪装模式下不泄露
  const bar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    bar.setQuotes([
      { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1800, changePercent: 1.2 },
    ]);
    bar.setNetworkBackoff(3, 12);
    const normalTooltip = String((bar as any).barItem.tooltip || "");
    assert.ok(
      normalTooltip.includes("行情连接异常") && normalTooltip.includes("连续失败 3 次") && normalTooltip.includes("12s 后重试"),
      `正常模式下状态栏 Tooltip 应包含网络退避重试提示，实际: ${normalTooltip}`
    );

    // 恢复正常后退避提示消失
    bar.setNetworkBackoff(0, 0);
    const recoveredTooltip = String((bar as any).barItem.tooltip || "");
    assert.strictEqual(recoveredTooltip.includes("行情连接异常"), false, "网络恢复后应清除退避提示");
  } finally {
    bar.dispose();
  }

  // 2. 验证老板键（专注模式）激活期间，Webview 触发 onDidUpdateSetting("maskMode", true) 会自动解除老板键
  const subscriptions: { dispose(): void }[] = [];
  const mockContext: any = {
    subscriptions,
    extensionUri: vscode.Uri.file("/mock"),
    extension: { packageJSON: { version: "1.2.6" } },
    globalState: {
      get: (_k: string, def: unknown) => def,
      update: async () => {},
    },
  };

  setCachedIpoForTesting([]);
  setFxRateFetcherForTesting(async () => undefined);
  await activate(mockContext);
  try {
    // 先触发老板键进入隐身状态
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    // 此时通过 SettingsWebviewPanel.onDidUpdateSetting 修改 maskMode
    assert.ok(typeof SettingsWebviewPanel.onDidUpdateSetting === "function");
    SettingsWebviewPanel.onDidUpdateSetting!("maskMode", true);

    // 再次调用 toggleBossKey 应当是从 false -> true（说明方才 maskMode 修改已自动将 bossKey 复位为 false）
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
    // 再次恢复
    await vscode.commands.executeCommand("marketlens.toggleBossKey");
  } finally {
    deactivate();
    resetIpoCache();
    setFxRateFetcherForTesting(undefined);
    for (const sub of subscriptions) {
      try { sub.dispose(); } catch {}
    }
  }
});

void test("R2026-12-P1-6 时区口径回归 - 节假日覆盖护栏的年份必须与查表时区同源", () => {
  // 同一瞬间 2027-12-31T20:00Z：纽约侧仍是 2027-12-31（覆盖内），北京侧已跨入 2028-01-01（超限）
  const instant = new Date("2027-12-31T20:00:00Z");
  assert.strictEqual(
    checkHolidayCoverage(instant, newYorkDateFormatter),
    true,
    "美股查表键按美东取年，护栏必须同口径，否则会因宿主机时区误报超限"
  );
  assert.strictEqual(
    checkHolidayCoverage(instant, beijingDateFormatter),
    false,
    "A股/港股查表键按北京取年，跨年边界必须判定为已超出覆盖上限"
  );

  // 默认参数保持向后兼容（北京口径，与 A股/港股调用点一致）
  assert.strictEqual(checkHolidayCoverage(new Date("2026-06-01T04:00:00Z")), true);

  // 占位预测年份护栏：2027 已对照官方公告核准并从预测集合移除
  assert.strictEqual(FORECAST_HOLIDAY_YEARS.has(2027), false, "2027 日历已完成官方终版核准，必须移出预测集合");
  assert.strictEqual(FORECAST_HOLIDAY_YEARS.has(MAX_COVERED_HOLIDAY_YEAR - 1), false);
  assert.strictEqual(
    A_SHARE_HOLIDAYS.has("2027-02-05"),
    true,
    "2027 除夕 A 股为全日休市"
  );
  assert.strictEqual(
    HK_HOLIDAYS.has("2027-02-05"),
    false,
    "2027 除夕港股为半日市（上午开市），严禁列入全天休市集合"
  );
  assert.strictEqual(
    HK_HOLIDAYS.has("2027-12-28"),
    false,
    "2027-12-28 港股正常开市"
  );
  assert.strictEqual(
    isHKMarketOpen(new Date("2027-02-05T02:00:00Z")),
    true,
    "2027-02-05 10:00 北京时间港股半日市早盘应当开市"
  );
  assert.strictEqual(
    isHKMarketOpen(new Date("2027-02-05T06:00:00Z")),
    false,
    "2027-02-05 14:00 北京时间港股半日市午盘应当休市"
  );
});

void test("audit - 魔法数字常量化与休市日历年度过期护栏验证 (M3 & M4)", () => {
  // 1. 验证网络超时三元组常量、探活超时与预警冷却常量
  assert.strictEqual(DEFAULT_REQUEST_TIMEOUT_MS, 5000);
  assert.strictEqual(SYSTEM_PROXY_FALLBACK_TIMEOUT_MS, 2500);
  assert.strictEqual(QUICK_PROXY_PROBE_TIMEOUT_MS, 1500);
  assert.strictEqual(PORT_PROBE_TIMEOUT_MS, 600);
  assert.strictEqual(DEFAULT_ALERT_COOLDOWN_MINUTES, 15);

  // 2. 验证休市日历年度过期护栏：有效年份返回 true，超出上限年份返回 false 并按年度独立护栏拦截
  assert.strictEqual(checkHolidayCoverage(new Date("2026-10-13")), true);
  assert.strictEqual(checkHolidayCoverage(new Date("2027-12-31")), true);
  assert.strictEqual(checkHolidayCoverage(new Date("2028-01-01")), false);
  assert.strictEqual(checkHolidayCoverage(new Date("2029-01-01")), false);

  // 3. 验证 stripMarketPrefix 跨格式统一剥离前缀 (P-3)
  assert.strictEqual(stripMarketPrefix("hk00700"), "00700");
  assert.strictEqual(stripMarketPrefix("hk/00700"), "00700");
  assert.strictEqual(stripMarketPrefix("us.BRK/B"), "brk/b");
  assert.strictEqual(stripMarketPrefix("us/AAPL"), "aapl");
  assert.strictEqual(stripMarketPrefix("sh600519"), "600519");
  assert.strictEqual(stripMarketPrefix("sz000001"), "000001");
  assert.strictEqual(stripMarketPrefix("bj830799"), "830799");
  assert.strictEqual(stripMarketPrefix("AAPL"), "aapl");
  assert.strictEqual(stripMarketPrefix(""), "");

  // 4. 验证 getWatchlistFingerprint 规范化一致性 (P-4)
  const fp1 = getWatchlistFingerprint({ "美股": ["us.AAPL"] });
  const fp2 = getWatchlistFingerprint({ "美股": ["AAPL"] });
  assert.strictEqual(fp1, fp2, "不同前缀形式的同一标的指纹应完全相同，避免无意义全量重启");
});

void test("F1 & F2: 持仓成本浮动盈亏计算、脱敏遮罩与大盘指数导入契约", async () => {
  // 前序用例 deactivate 后快照回落 fail-safe 脱敏态；addCommonIndices 有模块级守卫，须显式注入未脱敏快照
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const vscode = await import("vscode");

  // 1. sanitizeWatchlist 正确保留有效 cost 与 shares，过滤非法负数与 NaN
  const sanitized = sanitizeWatchlist({
    "A股": [
      { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", cost: 1600, shares: 100 },
      { symbol: "sz000001", name: "平安银行", type: "A_SHARE", cost: -10, shares: "invalid" },
      { symbol: "sh61398", name: "工商银行", type: "A_SHARE", cost: 5.5, shares: 1000 },
    ],
  });
  assert.strictEqual(sanitized["A股"][0].cost, 1600);
  assert.strictEqual(sanitized["A股"][0].shares, 100);
  assert.strictEqual(sanitized["A股"][1].cost, undefined, "负数成本应被过滤");
  assert.strictEqual(sanitized["A股"][1].shares, undefined, "非数字持仓应被过滤");
  assert.strictEqual(sanitized["A股"][2].cost, 5.5);
  assert.strictEqual(sanitized["A股"][2].shares, 1000);

  // 2. StockItem 盈利状态渲染 (现价 1800, 成本 1600, 100 股)
  const itemProfit: MarketItem = {
    id: "sh600519",
    name: "贵州茅台",
    symbol: "sh600519",
    type: "A_SHARE",
    price: 1800,
    changePercent: 1.5,
    currency: "CNY",
  };
  const nodeProfit = new StockItem(
    itemProfit,
    "A股",
    "sh600519",
    false, // maskMode
    false,
    undefined,
    "贵州茅台",
    "greenUpRedDown",
    1600,
    100
  );
  // 浮盈: (1800 - 1600) * 100 = 20,000 = 2.00万，收益率: +12.5%
  assert.ok(nodeProfit.description?.toString().includes("+¥2.00万 (+12.5%)"), "盈利应格式化输出万分位与收益率");
  const tooltipProfit = (nodeProfit.tooltip as any)?.value || String(nodeProfit.tooltip || "");
  assert.ok(tooltipProfit.includes("持仓盈亏对账"), "Tooltip 应包含持仓盈亏对账");
  assert.ok(tooltipProfit.includes("今日盈亏"), "Tooltip 应包含今日盈亏");
  assert.ok(tooltipProfit.includes("累计浮盈"), "Tooltip 应包含累计浮盈");
  assert.ok(tooltipProfit.includes("+¥2.00万"), "Tooltip 应包含累计浮盈金额");

  // 3.1 测试 Alpha 链上代币 Tooltip 持仓盈亏对账与双货币符号防回归
  const itemAlpha: MarketItem = {
    id: "0x73b84f7e3901f39fc29f3704a03126d317ab4444",
    name: "PUP",
    symbol: "PUP",
    type: "ALPHA_TOKEN",
    price: 0.000291,
    changePercent: -6.59,
    currency: "USD",
  };
  const nodeAlpha = new StockItem(
    itemAlpha,
    "Alpha",
    "0x73b84f7e3901f39fc29f3704a03126d317ab4444",
    false,
    false,
    undefined,
    "PUP",
    "greenUpRedDown",
    0.000300,
    3000000
  );
  const tooltipAlpha = (nodeAlpha.tooltip as any)?.value || String(nodeAlpha.tooltip || "");
  assert.ok(tooltipAlpha.includes("持仓盈亏对账"), "Alpha Tooltip 应包含持仓盈亏对账");
  assert.ok(tooltipAlpha.includes("$0.000300"), "Alpha Tooltip 应包含持仓均价");
  assert.ok(tooltipAlpha.includes("3,000,000"), "Alpha Tooltip 应包含千分位持仓数量");
  assert.ok(tooltipAlpha.includes("今日盈亏"), "Alpha Tooltip 应包含今日盈亏");
  assert.ok(tooltipAlpha.includes("累计浮盈"), "Alpha Tooltip 应包含累计浮盈");
  assert.strictEqual(tooltipAlpha.includes("$$"), false, "Alpha Tooltip 严禁出现双货币符号 $$");

  // 3. StockItem 亏损状态渲染 (现价 1500, 成本 1600, 100 股)
  const itemLoss: MarketItem = {
    id: "sh600519",
    name: "贵州茅台",
    symbol: "sh600519",
    type: "A_SHARE",
    price: 1500,
    changePercent: -2.0,
    currency: "CNY",
  };
  const nodeLoss = new StockItem(
    itemLoss,
    "A股",
    "sh600519",
    false,
    false,
    undefined,
    "贵州茅台",
    "greenUpRedDown",
    1600,
    100
  );
  // 浮亏: (1500 - 1600) * 100 = -10,000 = -1.00万，收益率: -6.25% -> -6.3%
  assert.ok(nodeLoss.description?.toString().includes("-¥1.00万 (-6.3%)"), "亏损应正确渲染负号");

  // 4. 摸鱼脱敏模式 (maskMode = true) 下一票否决持仓数字泄露
  const nodeMasked = new StockItem(
    itemProfit,
    "A股",
    "sh600519",
    true, // maskMode = true
    false,
    undefined,
    "贵州茅台",
    "greenUpRedDown",
    1600,
    100
  );
  assert.ok(nodeMasked.description?.toString().includes("[***]"), "脱敏模式下持仓浮盈应打码为 [***]");
  assert.strictEqual(nodeMasked.description?.toString().includes("2.00万"), false, "脱敏模式严禁泄露真实盈亏");
  assert.strictEqual(nodeMasked.description?.toString().includes("1800"), false, "脱敏模式严禁泄露现价");

  // 5. WatchlistOps addCommonIndices 一键导入大盘指数
  let savedWatchlist: WatchlistConfig = {};
  await vscode.workspace.getConfiguration("marketlens").update("watchlist", {
    "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
  }, vscode.ConfigurationTarget.Global);

  const ops = new WatchlistOps({
    quoteCache: new Map(),
    rebuildTree: (wl) => {
      if (wl) savedWatchlist = wl;
    },
  });
  await ops.addCommonIndices();
  assert.ok(savedWatchlist["A股"].some((it: WatchConfigItem) => it.symbol === "sh000001"), "应导入上证指数");
  assert.ok(savedWatchlist["港股"].some((it: WatchConfigItem) => it.symbol === "hkHSI"), "应导入恒生指数");
  assert.ok(savedWatchlist["美股"].some((it: WatchConfigItem) => it.symbol === "us.IXIC"), "应导入纳斯达克");
  assert.ok(savedWatchlist[SECTION_DEFAULT_GROUP_NAMES.binance].some((it: WatchConfigItem) => it.symbol === "BTCUSDT"), "应导入比特币");

  // 再次执行应幂等防重
  const originalCount = savedWatchlist["A股"].length;
  await vscode.workspace.getConfiguration("marketlens").update("watchlist", savedWatchlist, vscode.ConfigurationTarget.Global);
  await ops.addCommonIndices();
  assert.strictEqual(savedWatchlist["A股"].length, originalCount, "重复执行不应重复追加已有指数");

  // 6. 验证通用与全局设置 Webview 面板包含一键导入大盘指数按钮
  const { getSettingsWebviewHtml } = await import("../src/ui/settingsHtml.ts");
  const html = getSettingsWebviewHtml("nonce123", "1.2.6", "vscode-resource://", {} as any);
  assert.ok(html.includes("btnAddCommonIndices"), "Webview HTML 必须包含 btnAddCommonIndices 按钮");
  assert.ok(html.includes("一键导入全球大盘指数"), "Webview HTML 必须包含一键导入全球大盘指数说明");
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
});

void test("F3: 状态栏持仓盈亏独立轮播条 (方案3智能混合模式 + 模式B摸鱼伪装安全防线 + 自定义间隔)", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const { readConfig } = await import("../src/utils/config.ts");
  const { getSettingsWebviewHtml } = await import("../src/ui/settingsHtml.ts");

  // 1. 初始化 StatusBar
  const bar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
  try {
    const mockHoldings = [
      {
        name: "贵州茅台",
        symbol: "sh600519",
        currency: "CNY" as const,
        cost: 1600,
        shares: 100,
        price: 1800,
        changePercent: 1.25,
        change: 22.5,
      },
      {
        name: "PUP",
        symbol: "PUPUSDT",
        currency: "USD" as const,
        cost: 0.000300,
        shares: 3000000,
        price: 0.000291,
        changePercent: -6.59,
        change: -0.0000205,
      },
    ];

    // 2. setHoldings 触发渲染 Frame 0 (全账户总账)
    bar.setHoldings(mockHoldings, true, 3);
    const holdingItem = (bar as any).holdingBarItem;
    assert.ok(holdingItem.text.includes("今日:"), "第0帧应展示全账户今日盈亏总账");
    assert.ok(holdingItem.text.includes("浮盈:"), "第0帧应展示全账户累计浮盈总账");
    assert.ok(holdingItem.text.includes("¥"), "第0帧应展示主导币种符号");
    assert.ok(bar.isHoldingCarouselRunning(), "轮播定时器应当处于运行中");

    // 3. 悬停 Tooltip 验证
    const tooltip = holdingItem.tooltip?.value || String(holdingItem.tooltip || "");
    assert.ok(tooltip.includes("持仓盈亏独立对账看板"), "Tooltip 应包含持仓对账标题");
    assert.ok(tooltip.includes("贵州茅台"), "Tooltip 应包含茅台持仓明细");
    assert.ok(tooltip.includes("PUP"), "Tooltip 应包含 PUP 持仓明细");

    // 4. 模拟轮播下一帧 Frame 1 (单标的茅台)
    (bar as any).holdingIndex = 1;
    (bar as any).renderHolding();
    assert.ok(holdingItem.text.includes("贵州茅台"), "第1帧应展示贵州茅台");
    assert.ok(holdingItem.text.includes("[1/2]"), "第1帧应展示标的序号 [1/2]");

    // 5. 模拟轮播下一帧 Frame 2 (单标的 PUP)
    (bar as any).holdingIndex = 2;
    (bar as any).renderHolding();
    assert.ok(holdingItem.text.includes("PUP"), "第2帧应展示 PUP");
    assert.ok(holdingItem.text.includes("[2/2]"), "第2帧应展示标的序号 [2/2]");

    // 6. 模式 B 守卫验证：切换摸鱼伪装模式 (maskMode = true)，一票否决彻底隐藏
    bar.setMaskMode(true);
    assert.strictEqual(holdingItem.text, "", "摸鱼模式下持仓状态栏条目文本必须清空");
    assert.strictEqual(bar.isHoldingCarouselRunning(), false, "摸鱼模式下轮播定时器必须停止");

    // 切回正常模式
    bar.setMaskMode(false);
    assert.ok(holdingItem.text.length > 0, "切回正常模式后应恢复持仓显示");
    assert.ok(bar.isHoldingCarouselRunning(), "切回正常模式后应重启轮播定时器");

    // 7. 老板键守卫验证：按下老板键 (bossKey = true)，一票否决彻底隐藏
    bar.toggleBossKey(true);
    assert.strictEqual(holdingItem.text, "", "老板键激活下持仓状态栏条目必须清空");
    assert.strictEqual(bar.isHoldingCarouselRunning(), false, "老板键激活下轮播定时器必须停止");

    // 再次按下恢复
    bar.toggleBossKey(false);
    assert.ok(holdingItem.text.length > 0, "解除老板键后应恢复持仓展示");

    // 8. 无持仓时自动静默隐藏
    bar.setHoldings([], true, 3);
    assert.strictEqual(holdingItem.text, "", "无持仓标的时应自动静默隐藏");
    assert.strictEqual(bar.isHoldingCarouselRunning(), false, "无持仓标的时定时器应停止");
  } finally {
    bar.dispose();
  }

  // 9. 配置与设置 Webview 验证
  const cfg = readConfig();
  assert.strictEqual(cfg.statusBar.holdingEnabled, true, "holdingEnabled 默认应为 true");
  assert.strictEqual(cfg.statusBar.holdingInterval, 3, "holdingInterval 默认应为 3 秒");

  const html = getSettingsWebviewHtml("test-nonce", "1.2.6", "vscode-resource://", {} as any);
  assert.ok(html.includes("statusBarHoldingEnabled"), "设置面板必须包含 statusBarHoldingEnabled 开关");
  assert.ok(html.includes("statusBarHoldingInterval"), "设置面板必须包含 statusBarHoldingInterval 输入框");
  assert.ok(html.includes("持仓盈亏独立轮播条"), "设置面板必须包含持仓盈亏独立轮播条标题");
});

void test("Portfolio Summary - 状态栏第 0 帧升级、侧边栏总览组与配置链路回归", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const { WatchlistProvider, PortfolioSummaryItem } = await import("../src/ui/watchlistProvider.ts");
  const { computePortfolioSummary, formatPortfolioAmount } = await import("../src/utils/portfolio.ts");
  const { readConfig } = await import("../src/utils/config.ts");
  const { getSettingsWebviewHtml } = await import("../src/ui/settingsHtml.ts");
  const { ALLOWED_CONFIG_KEYS } = await import("../src/ui/settingsWebview.ts");

  const holdings = [
    { name: "贵州茅台", symbol: "sh600519", currency: "CNY" as const, cost: 1600, shares: 100, price: 1800, changePercent: 1.25, change: 22.5, section: "aShare" as const },
    { name: "AAPL", symbol: "AAPL", currency: "USD" as const, cost: 200, shares: 10, price: 210, changePercent: 5, change: 10, section: "usStock" as const },
  ];

  // 1. 状态栏第 0 帧：仅有 setHoldings（启动时序）时回退旧原生币种格式
  const bar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
  try {
    bar.setHoldings(holdings, true, 3);
    const holdingItem = (bar as any).holdingBarItem;
    assert.ok(holdingItem.text.includes("今日:"), "未推送总账时应回退旧的原生币种总览格式");

    // 2. 推送统一折算总账后第 0 帧升级为「总资产」格式
    const summary = computePortfolioSummary(holdings, "CNY");
    bar.setPortfolioSummary(summary);
    assert.ok(holdingItem.text.includes("总资产"), "推送总账后第 0 帧应展示统一折算总资产");
    assert.ok(holdingItem.text.includes("¥"), "基准 CNY 应展示人民币符号");
    assert.ok(holdingItem.text.includes("%"), "第 0 帧应展示今日盈亏比");
    // 第 0 帧升级为总账后不得只剩百分比，今日盈亏金额必须一并保留
    assert.ok(holdingItem.text.includes("｜ 今日"), "第 0 帧应保留今日盈亏金额");
    assert.ok(
      holdingItem.text.includes(formatPortfolioAmount(summary.total.todayProfit)),
      `今日盈亏金额应走统一格式化出口: ${holdingItem.text}`
    );

    // 2b. 紧凑模式让位给宽度：省略金额段，但总资产与百分比仍在
    bar.setCompact(true);
    bar.setPortfolioSummary(summary);
    assert.ok(holdingItem.text.includes("总资产"), "紧凑模式下总资产仍应展示");
    assert.ok(!holdingItem.text.includes("｜ 今日"), "紧凑模式应省略今日盈亏金额以节省宽度");
    bar.setCompact(false);
    bar.setPortfolioSummary(summary);

    // 3. Tooltip 应追加统一折算总账汇总行
    const tooltip = holdingItem.tooltip?.value || String(holdingItem.tooltip || "");
    assert.ok(tooltip.includes("统一折算总账"), "Tooltip 应包含统一折算总账区块");

    // 4. 脱敏一票否决：既有守卫必须覆盖新格式
    bar.setMaskMode(true);
    assert.strictEqual(holdingItem.text, "", "简洁展示模式下总账第 0 帧必须清空");
    bar.setMaskMode(false);

    // 5. 清空总账回退：移除全部持仓后应恢复空静默
    bar.setHoldings([], true, 3);
    bar.setPortfolioSummary(undefined);
    assert.strictEqual(holdingItem.text, "", "清空持仓与总账后持仓条应静默隐藏");
  } finally {
    bar.dispose();
  }

  // 6. 侧边栏总览组：getChildren 首位插入、开关关闭移除、脱敏打码
  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  const quoteMap = new Map<string, MarketItem>();
  provider.buildTree(
    { "A股": [{ symbol: "sh600519", type: "A_SHARE", name: "贵州茅台" }] },
    quoteMap,
    { aShare: true, fund: true, hkStock: true, usStock: true, binance: true, alpha: true }
  );
  const summary = computePortfolioSummary(holdings, "CNY");

  provider.setPortfolioSummary(summary, true);
  let rootChildren = await provider.getChildren();
  assert.ok(rootChildren && rootChildren[0] instanceof PortfolioSummaryItem, "总览组必须位于树顶部首位");
  const summaryNode = rootChildren[0] as InstanceType<typeof PortfolioSummaryItem>;
  assert.ok(String(summaryNode.label).includes("总资产"), "总览组 label 应包含总资产");
  assert.strictEqual(summaryNode.id, PortfolioSummaryItem.NODE_ID, "总览组节点必须使用稳定常量 id");
  assert.notStrictEqual(summaryNode.id, undefined, "总览组节点 id 不得为空，避免展开记忆串号");
  const summaryRows = (await provider.getChildren(summaryNode))!;
  assert.strictEqual(summaryRows.length, 2, "子节点应按板块分桶（A股 + 美股）");

  provider.setPortfolioSummary(summary, false);
  rootChildren = await provider.getChildren();
  assert.ok(!rootChildren!.some((n) => n instanceof PortfolioSummaryItem), "sidebarSummaryEnabled=false 时不得插入总览组");

  provider.setPortfolioSummary(summary, true);
  provider.setMaskMode(true);
  const maskedNode = (await provider.getChildren())![0] as InstanceType<typeof PortfolioSummaryItem>;
  assert.ok(String(maskedNode.label).includes("****"), "脱敏态总览组 label 必须打码");
  const maskedTooltip =
    maskedNode.tooltip && typeof maskedNode.tooltip === "object"
      ? String((maskedNode.tooltip as { value?: string }).value ?? "")
      : String(maskedNode.tooltip ?? "");
  assert.ok(!maskedTooltip.includes("1800"), "脱敏态 Tooltip 不得暴露任何真实金额");
  provider.setMaskMode(false);

  // 7. 配置链路：默认值、非法值消毒、白名单与设置面板控件
  const cfg = readConfig();
  assert.strictEqual(cfg.portfolio.baseCurrency, "CNY", "baseCurrency 默认应为 CNY");
  assert.strictEqual(cfg.portfolio.sidebarSummaryEnabled, true, "sidebarSummaryEnabled 默认应为 true");

  assert.ok(ALLOWED_CONFIG_KEYS.has("portfolio.baseCurrency"), "设置更新白名单必须包含 portfolio.baseCurrency");
  assert.ok(ALLOWED_CONFIG_KEYS.has("portfolio.sidebarSummaryEnabled"), "设置更新白名单必须包含 portfolio.sidebarSummaryEnabled");

  const html = getSettingsWebviewHtml("test-nonce", "1.2.6", "vscode-resource://", {} as any);
  assert.ok(html.includes("portfolioBaseCurrency"), "设置面板必须包含基准货币下拉");
  assert.ok(html.includes("portfolioSidebarSummaryEnabled"), "设置面板必须包含侧边栏总览组开关");
  assert.ok(html.includes("Ctrl + Alt + P"), "设置面板快捷键速查必须包含 Ctrl + Alt + P");
  assert.ok(
    html.includes("成本价 + 持股数量"),
    "设置面板必须明示总账前置条件，避免默认无持仓时用户以为功能失效"
  );
  assert.ok(!html.includes("USD/CNY 7.23"), "设置面板不得写死已校准的旧静态牌价");
});

void test("Portfolio HUD - 总账浮窗句柄与脱敏状态联动（回归：showQuickPick 无法主动关闭）", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const {
    showPortfolioHud,
    closePortfolioHud,
    isPortfolioHudVisible,
  } = await import("../src/ui/portfolioHud.ts");

  const bar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
  // 与 extension.activate 同口径注入：HUD 守卫读 feedback 快照，必须与 bar 的真实状态同源，
  // 否则快照停留在 fail-safe 脱敏态，showPortfolioHud 永远被模块守卫拒绝
  setMaskSnapshotSource(() => ({
    bossKeyActive: bar.isBossKeyActive(),
    maskMode: bar.isMaskModeActive(),
  }));
  try {
    // 基线：纯展示型 QuickPick 打开后保持可见，不会被误当成 ESC 关闭
    showPortfolioHud([{ label: "💼 总资产" }]);
    assert.strictEqual(isPortfolioHudVisible(), true, "HUD 打开后应持有可见句柄");

    // 老板键激活 → 同帧关闭（老板键是一票否决，覆盖 maskMode 任意取值）
    assert.strictEqual(bar.toggleBossKey(true), true);
    assert.strictEqual(isPortfolioHudVisible(), false, "老板键激活必须关闭已打开的 HUD");

    // 解除老板键后重新打开 → 简洁展示模式激活也必须关闭
    bar.toggleBossKey(false);
    showPortfolioHud([{ label: "💼 总资产" }]);
    assert.strictEqual(isPortfolioHudVisible(), true, "解除老板键后应能重新打开 HUD");
    bar.setMaskMode(true);
    assert.strictEqual(isPortfolioHudVisible(), false, "maskMode 激活必须关闭已打开的 HUD");
    bar.setMaskMode(false);

    // 关闭幂等；重复 Alt+P 走单例替换，不叠加窗口
    closePortfolioHud();
    assert.strictEqual(isPortfolioHudVisible(), false);
    showPortfolioHud([{ label: "A" }]);
    showPortfolioHud([{ label: "B" }]);
    assert.strictEqual(isPortfolioHudVisible(), true, "重复打开应替换旧窗口而非叠加");
  } finally {
    closePortfolioHud();
    bar.dispose();
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  }
});

void test("P-12 ~ P-15: 状态栏持仓总控/板块过滤、Tooltip安全基线、order去冲突与边界钳制防线", async () => {
  const { extractHoldingQuotes } = await import("../src/utils/holdingQuotes.ts");
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const fs = await import("node:fs");

  const mockWatchlist = {
    "A股": [
      { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" as const, cost: 1600, shares: 100 },
    ],
    "美股": [
      { symbol: "usAAPL", name: "苹果", type: "US_STOCK" as const, cost: 150, shares: 10 },
    ],
    "基金": [
      { symbol: "sh510300", name: "沪深300ETF", type: "A_SHARE" as const, cost: 3.5, shares: 1000 },
    ],
  };

  const mockCache = new Map<string, any>([
    ["sh600519", { id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", price: 1800, changePercent: 1.0 }],
    ["usaapl", { id: "usAAPL", symbol: "usAAPL", name: "苹果", type: "US_STOCK", price: 200, changePercent: 2.0, currency: "USD" }],
    ["sh510300", { id: "sh510300", symbol: "sh510300", name: "沪深300ETF", type: "A_SHARE", price: 4.0, changePercent: 0.5 }],
  ]);

  // 1. P-12: statusBarEnabled = false 时 extractHoldingQuotes 必须直接返回空数组
  const noStatusBarHoldings = extractHoldingQuotes(mockWatchlist, mockCache, {
    statusBarEnabled: false,
  });
  assert.strictEqual(noStatusBarHoldings.length, 0, "总控关闭时持仓行情必须为空");

  // 2. P-12: 分板块开关过滤（例如关闭美股 statusBar）
  const noUsHoldings = extractHoldingQuotes(mockWatchlist, mockCache, {
    statusBarEnabled: true,
    usStock: { enabled: true, statusBar: false },
    aShare: { enabled: true, statusBar: true },
    fund: { enabled: true, statusBar: true },
  });
  assert.strictEqual(noUsHoldings.some((h) => h.symbol === "usAAPL"), false, "美股状态栏关闭时不应提取美股持仓");
  assert.strictEqual(noUsHoldings.some((h) => h.symbol === "sh600519"), true, "A股正常开启时应保留A股持仓");

  // 3. P-12: 基金板块关闭时过滤
  const noFundHoldings = extractHoldingQuotes(mockWatchlist, mockCache, {
    statusBarEnabled: true,
    fund: { enabled: false, statusBar: true },
    aShare: { enabled: true, statusBar: true },
  });
  assert.strictEqual(noFundHoldings.some((h) => h.symbol === "sh510300"), false, "基金板块关闭时不应提取基金持仓");

  // 4. P-13: Tooltip 安全基线验证 (isTrusted = false, supportHtml = false, 特殊字符名称转义)
  const bar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    bar.setHoldings([
      {
        name: "<img src=x onerror=alert(1)>测试标的",
        symbol: "sh000001",
        currency: "CNY",
        cost: 3000,
        shares: 100,
        price: 3200,
        changePercent: 1.0,
      },
    ]);
    const holdingItem = (bar as any).holdingBarItem;
    const tooltip = holdingItem.tooltip;
    assert.strictEqual(tooltip.isTrusted, false, "Tooltip isTrusted 必须为 false 贯彻最小权限");
    assert.strictEqual(tooltip.supportHtml, false, "Tooltip supportHtml 必须为 false 杜绝 HTML 注入");
    assert.strictEqual(tooltip.value.includes("<img src=x"), false, "外部标的名称必须转义，严禁原样输出 HTML 标签");
    assert.ok(tooltip.value.includes("&lt;img"), "特殊 HTML 字符必须被转义");
  } finally {
    bar.dispose();
  }

  // 5. P-14: package.json order 序号冲突验证 (holdingEnabled 64, holdingInterval 65, 不与 70/71 冲突)
  const pkgContent = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const props = pkgContent.contributes.configuration.properties;
  assert.strictEqual(props["marketlens.statusBar.holdingEnabled"].order, 64, "holdingEnabled order 应为 64");
  assert.strictEqual(props["marketlens.statusBar.holdingInterval"].order, 65, "holdingInterval order 应为 65");
  assert.strictEqual(props["marketlens.alerts"].order, 70, "alerts order 应为 70");
  assert.notStrictEqual(props["marketlens.statusBar.holdingEnabled"].order, props["marketlens.alerts"].order, "holdingEnabled 与 alerts 严禁 order 冲突");

  // 6. P-15: holdingInterval 边界钳制验证 (1~60s)
  const testBar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    testBar.setHoldings([{ name: "test", symbol: "test", currency: "CNY", cost: 1, shares: 1, price: 1, changePercent: 0 }], true, 100);
    assert.strictEqual((testBar as any).holdingInterval, 60, "超上限数值应钳制在 60s");
    testBar.setHoldings([{ name: "test", symbol: "test", currency: "CNY", cost: 1, shares: 1, price: 1, changePercent: 0 }], true, -10);
    assert.strictEqual((testBar as any).holdingInterval, 1, "负数应钳制在 1s");
    testBar.setHoldings([{ name: "test", symbol: "test", currency: "CNY", cost: 1, shares: 1, price: 1, changePercent: 0 }], true, NaN);
    assert.strictEqual((testBar as any).holdingInterval, 3, "NaN 应安全回退默认值 3s");
  } finally {
    testBar.dispose();
  }
});

void test("计价货币单一出口 - 显式 currency 优先，未知计价不冒充 USDT", async () => {
  const { resolveQuoteCurrency } = await import("../src/utils/format.ts");
  const { StatusBar } = await import("../src/ui/statusBar.ts");

  // 1. 类型兜底：法币市场按类型推导；加密/链上无显式 currency 时计价未知，
  //    返回 undefined，禁止冒充 USDT（非稳定币计价对会被误折算）
  assert.strictEqual(resolveQuoteCurrency({ type: "CRYPTO" }), undefined);
  assert.strictEqual(resolveQuoteCurrency({ type: "BSC_TOKEN" }), undefined);
  assert.strictEqual(resolveQuoteCurrency({ type: "ALPHA_TOKEN" }), undefined);
  assert.strictEqual(resolveQuoteCurrency({ currency: "USDT", type: "CRYPTO" }), "USDT");
  assert.strictEqual(resolveQuoteCurrency({ type: "A_SHARE" }), "CNY");
  assert.strictEqual(resolveQuoteCurrency({ type: "HK_STOCK" }), "HKD");
  assert.strictEqual(resolveQuoteCurrency({ type: "US_STOCK" }), "USD");

  // 2. 显式 currency 优先于类型推导（§5.5 资产类型裁决序）
  assert.strictEqual(resolveQuoteCurrency({ currency: "USD", type: "CRYPTO" }), "USD");

  // 3. 持仓看板按币种分桶：USDT 不得与美股美元混进同一桶，否则盈亏合计会串币种
  const bar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    bar.setHoldings([
      { name: "比特币", symbol: "BTCUSDT", currency: "USDT", cost: 60000, shares: 1, price: 65000, changePercent: 1.5 },
      { name: "苹果", symbol: "usAAPL", currency: "USD", cost: 180, shares: 10, price: 200, changePercent: 2.0 },
    ]);
    const buckets = (bar as any).aggregateHoldings() as Array<[string, { count: number }]>;
    const labels = buckets.map(([cur]) => cur);
    assert.ok(labels.includes("USDT"), "加密持仓必须独立成 U 本位桶");
    assert.strictEqual(buckets.find(([cur]) => cur === "USDT")?.[1].count, 1);
    assert.strictEqual(buckets.find(([cur]) => cur === "USD")?.[1].count, 1);
  } finally {
    bar.dispose();
  }
});

// AGENTS.md §5.1 红线：每一组已注册键位都必须在文档中可见。
// 旧版规约把这条写成「已有 unit.test.ts 用例」，但那个用例从未存在，只能靠人工跑 shell 探针。
// 本用例即为该缺口的收口：读 package.json 的 keybindings，逐条（含 win / mac 变体）
// 比对双语 README 与设置面板 About 速查段。
void test("§5.1 键位文档化契约 - 每个已注册键位都必须在双语 README 与设置面板速查中可见", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const pkg = JSON.parse(read("package.json").replace(/^\uFEFF/, ""));
  const keybindings: Array<{ command: string; key?: string; win?: string; mac?: string }> =
    pkg.contributes?.keybindings ?? [];

  assert.ok(keybindings.length > 0, "package.json 必须至少注册一组键位");

  // 与 README 快捷键表、About 速查段一致的展示写法：控制键首字母大写、以 " + " 连接、字母键大写
  const toDisplay = (raw: string) =>
    raw
      .split("+")
      .map((part) => {
        const p = part.trim().toLowerCase();
        if (p === "ctrl") return "Ctrl";
        if (p === "cmd") return "Cmd";
        if (p === "alt") return "Alt";
        if (p === "shift") return "Shift";
        return p.length === 1 ? p.toUpperCase() : p;
      })
      .join(" + ");

  const docs = [
    { file: "README.md", text: read("README.md") },
    { file: "README.en.md", text: read("README.en.md") },
    { file: "src/ui/settingsHtml.ts", text: read("src/ui/settingsHtml.ts") },
  ];

  const missing: string[] = [];
  for (const kb of keybindings) {
    for (const field of ["key", "win", "mac"] as const) {
      const raw = kb[field];
      if (!raw) continue;
      const display = toDisplay(raw);
      for (const doc of docs) {
        if (!doc.text.includes(display)) {
          missing.push(`${kb.command} 的 ${field}="${raw}"（文档写法「${display}」）缺失于 ${doc.file}`);
        }
      }
    }
  }

  assert.deepStrictEqual(missing, [], `以下已注册键位未在文档中露出（AGENTS.md §5.1）：\n${missing.join("\n")}`);
});

// ── AGENTS.md §5.4 脱敏红线 / §5.6 异步与生命周期 回归补口（体检报告 R2026-12-P1-2、R2026-12-P2-1、R2026-12-P2-2、R2026-12-P2-3、R2026-12-P2-5）──

/**
 * 捕获 logger sink 落到宿主 console 的行。
 * mock 的 `OutputChannel.appendLine` 是空实现，日志取证只能走 console 侧；
 * 而 sink 刻意让两个通道共用同一行已清洗文本，所以这里取到的就是通道里的那一行。
 */
async function withCapturedConsole(run: () => void | Promise<void>): Promise<string[]> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await run();
  } finally {
    console.log = original;
  }
  return lines;
}

/** 让未被接住的 Promise 拒绝在本轮测试里显性失败，而不是悄悄冒成进程级 unhandledRejection */
async function assertNoUnhandledRejection(run: () => void | Promise<void>): Promise<void> {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  assert.deepStrictEqual(seen, [], "存在未被接住的 Promise 拒绝（AGENTS.md §5.6）");
}

void test("R2026-12-P1-2 回归 - 日志红线：标识只落不可逆标签，外部文本进 sink 前统一清洗", async () => {
  // 1. describeForLog：定长十六进制标签、跨调用可复现，且不保留原文可辨识片段
  const tag = describeForLog("sh600519");
  assert.match(tag, /^#[0-9a-f]{6}$/, "标签必须是 sha1 前 6 位十六进制");
  assert.strictEqual(tag, describeForLog("sh600519"), "同一标的在任何进程必须得到同一标签（跨行关联用）");
  assert.ok(!tag.includes("600519"), "标签不得回显标的代码");
  assert.notStrictEqual(describeForLog("sh600519"), describeForLog("sz000001"), "不同标的不得撞标签");
  assert.strictEqual(describeForLog(""), "#<empty>");
  assert.strictEqual(describeForLog(undefined), "#<empty>");

  // 2. describeListForLog：整幅自选清单折叠成「数量 + 最多 3 个标签」
  const symbols = ["sh600519", "sz000001", "hk00700", "usTSLA", "BTCUSDT", "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"];
  const collapsed = describeListForLog(symbols);
  assert.ok(collapsed.startsWith("6 项 ["), `应保留数量: ${collapsed}`);
  assert.strictEqual((collapsed.match(/#/g) ?? []).length, 3, "最多只允许 3 个标签");
  for (const sym of symbols) {
    assert.ok(!collapsed.includes(sym), `折叠结果不得回显 ${sym}`);
  }

  // 3. scrubForLog：URL（常把整批代码带在查询串）与长标识串被替换，短错误词保持可读
  const dirty = "getaddrinfo ECONNREFUSED https://qt.gtimg.cn/q=sh600519,sz000001 timeout of 15000ms";
  const cleaned = scrubForLog(dirty);
  assert.ok(!cleaned.includes("sh600519") && !cleaned.includes("sz000001"), cleaned);
  assert.ok(!cleaned.includes("qt.gtimg.cn"), `URL 本体也必须消失: ${cleaned}`);
  assert.ok(cleaned.includes("ECONNREFUSED") && cleaned.includes("timeout"), "可读诊断词不得被顺手哈希掉");
  const addr = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
  assert.ok(!scrubForLog(`token ${addr} failed`).includes(addr), "合约地址必须收敛为标签");

  // 4. 错误对象：只留错误名 + 清洗后的消息
  const axiosLike = Object.assign(new Error("请求 https://qt.gtimg.cn/q=sh600519 失败"), { name: "AxiosError" });
  const described = describeErrorForLog(axiosLike);
  assert.ok(described.startsWith("AxiosError: "), described);
  assert.ok(!described.includes("sh600519") && !described.includes("qt.gtimg.cn"), described);

  // 5. describeErrorNameForLog：JSON.parse 这类「消息内嵌被解析内容」的错误只留错误名
  assert.strictEqual(describeErrorNameForLog(new SyntaxError('Unexpected token } in JSON at position 42 "sh600519"')), "SyntaxError");
  assert.strictEqual(describeErrorNameForLog(undefined), "unknown");
  assert.strictEqual(describeErrorNameForLog("纯字符串错误"), "unknown");

  // 6. formatDetailForLog：字符串、Error.stack、普通对象三条分支都要清洗
  assert.ok(!formatDetailForLog("见 https://api.binance.com/api/v3/ticker?symbols=BTCUSDT").includes("BTCUSDT"));
  assert.ok(!formatDetailForLog(Object.assign(new Error("https://dexscreener.com/bsc/0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"))).includes("dexscreener.com"));
  assert.strictEqual(formatDetailForLog(null), "");
  assert.strictEqual(formatDetailForLog(undefined), "");

  // 7. sink 级取证：真实调用 logger 公共入口，两条通道必须共用同一行已清洗文本
  const sinkLines = await withCapturedConsole(async () => {
    logger.warn("行情请求失败", new Error("request to https://qt.gtimg.cn/q=sh600519,sz000001 failed: 503"));
    logger.info(`失效标的已抑制 ${describeForLog("sh600519")} 冷却 5 分钟`);
  });
  const joined = sinkLines.join("\n");
  assert.ok(joined.includes("[MarketLens] 行情请求失败"), joined);
  assert.ok(!joined.includes("sh600519") && !joined.includes("sz000001"), `日志行不得含标的代码: ${joined}`);
  assert.ok(!joined.includes("qt.gtimg.cn"), `日志行不得含完整 URL: ${joined}`);
  assert.match(joined, /失效标的已抑制 #?[0-9a-f]{6}/, "标签形态必须是 #xxxxxx");
});

void test("R2026-12-P2-2 回归 - Tooltip 富文本消毒：报文不得拼出 Markdown 链接或顶破表格行", async () => {
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");
  // 1. 行内消毒：方括号被反斜杠顶住，`[文案](url)` 与 `command:` 链接语法失效
  const linkPayload = escapeMarkdownInline("[取关](command:marketlens.clearWatchlist)");
  assert.ok(linkPayload.includes("\\[取关\\]"), linkPayload);
  const bareBrackets = linkPayload.replace(/\\[[\]`]/g, "");
  assert.ok(!bareBrackets.includes("[") && !bareBrackets.includes("]"), `方括号必须全部带反斜杠: ${linkPayload}`);

  // 2. 换行必须折叠，否则报文能顶破标题行与表格行注入新条目
  const newlinePayload = escapeMarkdownInline("茅台\n| 列A | 列B |\n|---|---|");
  assert.ok(!newlinePayload.includes("\n"), "行内文本不得保留换行");
  assert.ok(/茅台 .*\|/.test(newlinePayload), newlinePayload);

  // 3. HTML 实体继续被转义（supportHtml=false 之外的第二层防线）
  assert.strictEqual(escapeMarkdownInline(`<img src=x onerror="alert(1)">`), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  assert.strictEqual(escapeMarkdownInline(null), "");
  assert.strictEqual(escapeMarkdownInline(undefined), "");

  // 4. 代码段：反引号在代码段内无法用反斜杠转义，只能删除，防止报文提前闭合
  const codeSpan = toMarkdownCodeSpan("0xdead`beef\n`闭合");
  assert.ok(codeSpan.startsWith("`") && codeSpan.endsWith("`"), codeSpan);
  assert.ok(!codeSpan.slice(1, -1).includes("`"), `代码段内部不得残留反引号: ${codeSpan}`);
  assert.ok(!codeSpan.includes("\n"), "代码段不得跨行");
  assert.strictEqual(toMarkdownCodeSpan(null), "``", "缺失标识只留空代码段，不得写出 \"null\" 字样");

  // 5. 真实节点：标的名来自行情报文，注入链接必须被中和
  const evilName = "[付款](command:workbench.action.openGlobalSettings)";
  const item: MarketItem = {
    id: "sh600519",
    symbol: "sh600519",
    name: evilName,
    type: "A_SHARE",
    price: 1800,
    changePercent: 1.5,
    currency: "CNY",
  };
  const node = new StockItem(item, "A股", "sh600519", false, false, undefined, evilName, "greenUpRedDown");
  const tip = String((node.tooltip as any)?.value ?? "");
  assert.ok(tip.includes("\\[付款\\]"), `Tooltip 必须携带转义后的标的名: ${tip}`);
  assert.ok(!tip.includes(evilName), "报文原文不得原样进 Tooltip");

  // 6. Alpha 卡片：标的名走行内转义、合约地址走代码段，两条路都不能拼出可点链接
  const alphaItem: MarketItem = {
    id: "0xdeadbeef`[x](command:evil)",
    symbol: "PUP`",
    name: "PUP](command:x)",
    type: "ALPHA_TOKEN",
    price: 0.000291,
    changePercent: -6.59,
    currency: "USD",
    chain: "bsc",
    dex: "pancakeswap",
  };
  const alphaNode = new StockItem(alphaItem, "Alpha", alphaItem.id!, false, false, undefined, "PUP", "greenUpRedDown");
  const alphaTip = String((alphaNode.tooltip as any)?.value ?? "");
  assert.ok(alphaTip.includes("PUP\\]"), `行内文本的方括号必须带反斜杠: ${alphaTip}`);
  assert.ok(!alphaTip.includes("PUP]("), "标的名不得拼出可点击的 Markdown 链接");
  assert.ok(!alphaTip.includes("PUP``"), `标的代码内的反引号必须被剥离: ${alphaTip}`);
  // 反引号在代码段内无法转义，只能删除；否则报文可提前闭合代码段再拼富文本
  assert.ok(!alphaTip.includes("0xdeadbeef`"), `合约地址内的反引号必须被剥离: ${alphaTip}`);
  assert.ok(alphaTip.includes("`0xdeadbeef[x](command:evil)`"), "整段报文必须被完整关进一个代码段");
});

void test("R2026-12-P2-3 回归 - 脱敏态下预警铃铛与价格同等对待", async () => {
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");
  const item: MarketItem = {
    id: "sh600519",
    symbol: "sh600519",
    name: "贵州茅台",
    type: "A_SHARE",
    price: 1800,
    changePercent: 1.5,
    currency: "CNY",
  };
  const rule: PriceAlertItem = { symbol: "sh600519", name: "贵州茅台", above: 1900, enabled: true };

  const visible = new StockItem(item, "A股", "sh600519", false, false, rule, "贵州茅台", "greenUpRedDown");
  assert.ok(String(visible.description ?? "").includes("🔔"), "常态下铃铛应提示该标的设有预警");

  const masked = new StockItem(item, "A股", "sh600519", true, false, rule, "贵州茅台", "greenUpRedDown");
  const maskedDesc = String(masked.description ?? "");
  assert.ok(!maskedDesc.includes("🔔"), "脱敏 description 不得暴露「该标的有预警」这一关注信号");
  assert.ok(maskedDesc.includes("****"), maskedDesc);
  // Tooltip 走共享脱敏出口：既无铃铛也不得留真实标的信息
  assert.ok(!String(masked.tooltip ?? "").includes("贵州茅台"), "脱敏 Tooltip 必须走占位文本");
});

void test("P0-1 回归 - 脱敏态下 StockItem.label 不得回显真实标的名称", async () => {
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");
  const item: MarketItem = {
    id: "sh600519",
    symbol: "sh600519",
    name: "贵州茅台",
    type: "A_SHARE",
    price: 1800,
    changePercent: 1.5,
    currency: "CNY",
  };

  // 树视图每一行都以 label 为主体，只遮 description 等于把持仓清单原样摆在屏幕上。
  const masked = new StockItem(item, "A股", "sh600519", true, false, undefined, "贵州茅台", "greenUpRedDown");
  assert.strictEqual(String(masked.label), "****", "脱敏态 label 必须收敛为占位符");
  assert.ok(!String(masked.label).includes("茅台"), "label 不得含真实标的名称");
  assert.ok(!String(masked.label).includes("600519"), "label 不得含真实标的代码");

  // 行情接口回填的官方名称同样属于真实标的信息，无配置名时也不得漏出
  const noConfName = new StockItem(item, "A股", "sh600519", true, false, undefined, undefined, "greenUpRedDown");
  assert.strictEqual(String(noConfName.label), "****", "缺少配置名时也不得回退到接口名称");

  // 用户自设别名本就是为摸鱼防窥而生的伪装名，脱敏态应保留（否则别名功能失效）
  const withAlias = new StockItem(item, "A股", "sh600519", true, false, undefined, "贵州茅台", "greenUpRedDown", undefined, undefined, undefined, "模块架构");
  assert.strictEqual(String(withAlias.label), "模块架构", "脱敏态应保留用户自设别名");

  // 常态必须完全不受影响
  const visible = new StockItem(item, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown");
  assert.strictEqual(String(visible.label), "贵州茅台", "常态 label 应保持真实名称");
});

void test("R2026-12-P1-3 回归 - 脱敏态下图标不得透露涨跌方向", async () => {
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");
  const up: MarketItem = {
    id: "sh600519", symbol: "sh600519", name: "贵州茅台", type: "A_SHARE",
    price: 1800, changePercent: 1.5, currency: "CNY",
  };
  const down: MarketItem = { ...up, changePercent: -1.5 };

  const maskedUp = new StockItem(up, "A股", "sh600519", true, false, undefined, "贵州茅台", "greenUpRedDown");
  const maskedDown = new StockItem(down, "A股", "sh600519", true, false, undefined, "贵州茅台", "greenUpRedDown");
  const idOf = (node: any) => String(node.iconPath?.id ?? "");
  assert.strictEqual(idOf(maskedUp), idOf(maskedDown), "脱敏态上涨与下跌必须使用同一图标，否则方向仍会泄漏");
  assert.ok(!idOf(maskedUp).includes("arrow"), `脱敏态图标不得是箭头: ${idOf(maskedUp)}`);

  // 常态仍应保留方向箭头
  const visibleUp = new StockItem(up, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown");
  const visibleDown = new StockItem(down, "A股", "sh600519", false, false, undefined, "贵州茅台", "greenUpRedDown");
  assert.strictEqual(idOf(visibleUp), "arrow-up");
  assert.strictEqual(idOf(visibleDown), "arrow-down");
});

void test("R2026-12-P2-1 回归 - 状态栏脱敏判定收口到 maskState 共享谓词", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const holdings: any[] = [
    { name: "贵州茅台", symbol: "sh600519", currency: "CNY", cost: 1600, shares: 100, price: 1800, changePercent: 1.25, change: 22.5 },
  ];

  // 1. 简洁展示模式（maskMode）单独激活即必须屏蔽持仓条与预警闪光
  const maskedBar = new StatusBar({ maskMode: true, colorNeutral: false, colorScheme: "greenUpRedDown" });
  try {
    maskedBar.setHoldings(holdings, true, 3);
    const maskedItem = (maskedBar as any).holdingBarItem;
    assert.strictEqual(maskedItem.text, "", "简洁展示模式下持仓轮播条必须为空");
    assert.strictEqual(maskedItem.tooltip, undefined, "简洁展示模式下不得保留持仓 Tooltip");
    assert.strictEqual(maskedBar.isHoldingCarouselRunning(), false, "简洁展示模式下不得启动持仓轮播定时器");
    maskedBar.flashAlert("贵州茅台 突破 1900", 10);
    assert.strictEqual((maskedBar as any).holdingBarItem.text, "", "脱敏态下预警闪光必须静默");
    maskedBar.setColorNeutral(true);
    maskedBar.setColorScheme("redUpGreenDown");
    assert.strictEqual((maskedBar as any).holdingBarItem.text, "", "脱敏态下配色切换不得重新渲染持仓金额");

    // 2. 同一份持仓在老板键态下必须得到完全一致的结果（共享谓词的两条入参等价）
    const bossBar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "greenUpRedDown" });
    try {
      bossBar.setHoldings(holdings, true, 3);
      assert.notStrictEqual((bossBar as any).holdingBarItem.text, "", "常态下持仓条应有内容（对照组）");
      bossBar.toggleBossKey();
      assert.strictEqual((bossBar as any).holdingBarItem.text, "", "老板键激活后持仓条必须清空");
    } finally {
      bossBar.dispose();
    }
  } finally {
    maskedBar.dispose();
  }

  // 3. 反「平行实现」闸门：状态栏内部不得再手写 bossKeyActive || maskMode 等价条件
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const source = fs.readFileSync(path.join(repoRoot, "src/ui/statusBar.ts"), "utf8");
  const handWritten = source.split("\n").filter(
    (line) => /this\.bossKeyActive\s*\|\|\s*this\.maskMode/.test(line) || (/this\.maskMode\s*\|\|\s*this\.bossKeyActive/.test(line) && !/isDisplayMasked/.test(line))
  );
  assert.deepStrictEqual(handWritten, [], `状态栏存在手写等价脱敏条件，必须改走 displayMasked（AGENTS.md §5.4）:\n${handWritten.join("\n")}`);
  assert.ok(/private get displayMasked\(\): boolean \{\s*return isDisplayMasked\(/.test(source), "displayMasked 必须直接返回共享谓词");
});

void test("R2026-12-P1-3 回归 - 备份校验把代理地址收敛到共享规范化出口", () => {
  // 1. 全局代理：异形输入不得原样写回公开契约键
  const socks = validateBackupData({ settings: { proxyUrl: "socks5://127.0.0.1:10808" } });
  assert.strictEqual(socks.valid, true);
  assert.strictEqual(socks.data?.settings.proxyUrl, "http://127.0.0.1:10808", "socks5:// 必须转成 Node 侧 http 代理形态");

  // 远程 https 代理必须整体拒绝（S-3 / P-1），不得静默降级为明文 http
  const remoteHttps = validateBackupData({ proxyUrl: "https://proxy.corp.example:3128/" });
  assert.strictEqual(remoteHttps.valid, false, "远程 https 代理应被拒绝");
  assert.ok(remoteHttps.error, "拒绝时必须给出原因");

  const barePort = validateBackupData({ proxyUrl: "7890" });
  assert.strictEqual(barePort.data?.settings.proxyUrl, "http://127.0.0.1:7890", "纯端口输入必须补齐 host");

  const blank = validateBackupData({ proxyUrl: "   " });
  assert.strictEqual(blank.data?.settings.proxyUrl, undefined, "空白代理不得写成空串以外的任何形态");

  // 2. 分组排序模式必须按白名单收敛：非法值不得盲转类型灌进 globalState
  const sortModes = validateBackupData({
    groupSortModes: { "A股": "changeDesc", "港股": "DROP TABLE", "美股": 42, "Binance": "priceDesc" },
  });
  assert.strictEqual(sortModes.valid, true);
  assert.deepStrictEqual(sortModes.data?.groupSortModes, { "A股": "changeDesc", "Binance": "priceDesc" });

  // 3. 颜色方案同样只接受已发布枚举
  assert.strictEqual(validateBackupData({ colorScheme: "rainbow" }).data?.settings.colorScheme, undefined);
});

void test("R2026-12-P2-5 回归 - 预警浮窗 reject 与分组排序回调 reject 一律收敛为日志", async (t) => {
  // 预警只在对应市场开市时评估：固定在 2026-12-16（周三）10:00 北京时间，避免测试随真实时段漂移。
  const mockTimers = t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
    tick(ms: number): void;
  };
  mockTimers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 2, 0, 0) });
  const vscode = await import("vscode");
  const originalInfo = vscode.window.showInformationMessage;
  const originalWarn = vscode.window.showWarningMessage;
  try {
    // 1. 宿主在关闭窗口时可能 reject 通知 Promise；预警已落库，这里只须静默接住
    (vscode.window as any).showInformationMessage = async () => {
      throw new Error("host window closed");
    };
    const manager = new AlertManager();
    const config: any = {
      alerts: { sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1800, enabled: true } },
      alertNotificationMode: "notification",
      alertCooldownMinutes: 15,
    };
    const rejectLines = await withCapturedConsole(() =>
      assertNoUnhandledRejection(() => {
        const events = manager.checkQuotes(
          [{ id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1850, changePercent: 2.5 }] as any,
          config
        );
        assert.strictEqual(events.length, 1, "对照组：预警必须已触发");
      })
    );
    assert.ok(
      rejectLines.join("\n").includes("预警浮窗交互未完成"),
      `reject 必须被接住并留痕，而不是静默吞掉: ${rejectLines.join("\n")}`
    );

    // 2. 「静音」动作同样不得把 reject 冒成未处理 Promise
    (vscode.window as any).showInformationMessage = async () => "静音 15 分钟";
    const mutedManager = new AlertManager();
    await assertNoUnhandledRejection(async () => {
      const events = mutedManager.checkQuotes(
        [{ id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1850, changePercent: 2.5 }] as any,
        config
      );
      assert.strictEqual(events.length, 1);
    });
    assert.strictEqual(mutedManager.isMuted("sh600519"), true, "点击静音后该标的必须进入冷却");
  } finally {
    (vscode.window as any).showInformationMessage = originalInfo;
    (vscode.window as any).showWarningMessage = originalWarn;
  }

  // 3. 分组排序落盘回调 reject：树视图入口不能因为一次写盘失败冒出未处理拒绝
  const { WatchlistProvider } = await import("../src/ui/watchlistProvider.ts");
  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  provider.onGroupSortModeChangeCallback = async () => {
    throw new Error("globalState 写入失败");
  };
  const providerLogLines = await withCapturedConsole(() =>
    assertNoUnhandledRejection(() => {
      provider.setGroupSortMode("A股", "changeDesc");
    })
  );
  assert.ok(
    providerLogLines.join("\n").includes("分组排序落盘回调失败"),
    `写盘失败必须被接住并留痕: ${providerLogLines.join("\n")}`
  );
  assert.strictEqual((provider as any).groupSortModes.get("A股"), "changeDesc", "回调失败不影响内存排序态");
});

void test("R2026-12-P1-2 回归 - 拖拽报文解析失败只落错误名，不回显整幅自选清单", async () => {
  const { WatchlistProvider } = await import("../src/ui/watchlistProvider.ts");
  const provider = new WatchlistProvider(false, false, "greenUpRedDown");
  const leaked = '[{"groupName":"A股","confSymbol":"sh600519","name":"贵州茅台"},';

  const lines = await withCapturedConsole(async () => {
    await provider.handleDrop(
      undefined as any,
      {
        get: (_mimeType: string) => ({ value: leaked, asString: async () => leaked }),
      } as any,
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) } as any
    );
  });
  const joined = lines.join("\n");
  assert.ok(joined.includes("拖拽数据 JSON 解析失败"), `解析失败必须留痕: ${joined}`);
  assert.ok(joined.includes("SyntaxError"), `只留错误名: ${joined}`);
  assert.ok(!joined.includes("sh600519"), `日志不得回显被拖拽的标的代码: ${joined}`);
  assert.ok(!joined.includes("贵州茅台"), `日志不得回显被拖拽的标的名: ${joined}`);
});

void test("R2026-12-P2-3 回归 - 简洁展示模式下预警阈值遮值且禁用，且不得连带删除规则", async () => {
  const { getSettingsWebviewHtml } = await import("../src/ui/settingsHtml.ts");
  const html = getSettingsWebviewHtml("nonce-mask", "1.3.2", "vscode-resource://", {
    watchlist: { "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }] },
    alerts: { sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1900, below: 1700, changePercent: 5, enabled: true } },
    maskMode: true,
  } as any);

  // 1. 三个阈值输入框必须与成本/数量同构：脱敏态遮值 + disabled
  for (const cls of ["alert-above", "alert-below", "alert-pct"]) {
    const line = html.split("\n").find((l) => l.includes(`class="alert-input ${cls}"`));
    assert.ok(line, `预警表必须渲染 ${cls} 输入框`);
    assert.ok(line!.includes("'***'"), `${cls} 在脱敏态必须遮值`);
    assert.ok(line!.includes("isMasked ? 'disabled'"), `${cls} 在脱敏态必须禁用`);
  }

  // 2. 客户端读取出口：disabled/'***' 是「看不见」而不是「用户清空」，必须回读后端镜像
  const fnStart = html.indexOf("function readThresholdCell(");
  assert.ok(fnStart >= 0, "设置面板脚本必须包含 readThresholdCell 出口");
  let depth = 0;
  let fnEnd = -1;
  for (let i = html.indexOf("{", fnStart); i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}") {
      depth--;
      if (depth === 0) {
        fnEnd = i;
        break;
      }
    }
  }
  assert.ok(fnEnd > fnStart, "readThresholdCell 函数体必须可解析");
  const readThresholdCell = new Function(
    `${html.slice(fnStart, fnEnd + 1)}; return readThresholdCell;`
  )() as (input: { value: string; disabled: boolean } | null, mirrored: unknown) => number | undefined;

  assert.strictEqual(readThresholdCell({ value: "1900", disabled: false }, undefined), 1900, "常态输入框照常解析");
  assert.strictEqual(readThresholdCell({ value: "***", disabled: true }, 1900), 1900, "遮值禁用态必须回读镜像现值，否则开关一切换整条规则就被删");
  assert.strictEqual(readThresholdCell(null, 280), 280, "输入框缺失同样回读镜像");
  assert.strictEqual(readThresholdCell({ value: "***", disabled: true }, undefined), undefined, "镜像无值时保持未设置");
  assert.strictEqual(readThresholdCell({ value: "   ", disabled: false }, 1900), undefined, "用户主动清空仍须表达为删除该阈值");
});

void test("GroupItem - 代理挂起与离线状态呈现契约（方案 1）", async () => {
  const { GroupItem } = await import("../src/ui/watchlistProvider.ts");
  const vscode = await import("vscode");

  // 1. 正常状态 GroupItem
  const normalGroup = new GroupItem("Binance", [], "default", false, false, "", false, false);
  assert.strictEqual(normalGroup.description, "(0)");
  assert.strictEqual((normalGroup.iconPath as any)?.id, "folder");
  assert.strictEqual(normalGroup.tooltip, undefined);

  // 2. 挂起状态 GroupItem (带代理端口提示)
  const suspendedGroup = new GroupItem(
    "Binance",
    [],
    "default",
    false,
    false,
    "",
    false,
    true,
    "http://127.0.0.1:7890"
  );
  assert.ok(typeof suspendedGroup.description === "string" && suspendedGroup.description.includes("代理离线已暂停"), "挂起态描述必须包含代理离线已暂停");
  assert.strictEqual((suspendedGroup.iconPath as any)?.id, "debug-disconnect");
  assert.ok(suspendedGroup.tooltip instanceof (vscode as any).MarkdownString);
  const mdValue = String((suspendedGroup.tooltip as any).value || "");
  assert.ok(mdValue.includes("http://127.0.0.1:7890"), "Tooltip 中必须包含当前代理配置");
  assert.ok(mdValue.includes("🔄 (刷新)"), "Tooltip 中必须包含刷新重试指引");

  // 3. 动态切换挂起状态 setProxySuspended
  normalGroup.setProxySuspended(true, "http://127.0.0.1:10809");
  assert.ok(typeof normalGroup.description === "string" && normalGroup.description.includes("代理离线已暂停"));
  assert.strictEqual((normalGroup.iconPath as any)?.id, "debug-disconnect");

  normalGroup.setProxySuspended(false);
  assert.strictEqual(normalGroup.description, "(0)");
  assert.strictEqual((normalGroup.iconPath as any)?.id, "folder");
  assert.strictEqual(normalGroup.tooltip, undefined);
});

void test("GroupItem - 代理地址含凭据时 Tooltip 必须剥离 userinfo（安全红线）", async () => {
  const { GroupItem } = await import("../src/ui/watchlistProvider.ts");

  // 构造路径：含 userinfo 的代理地址不得在 Tooltip 明文暴露
  const withCredentials = new GroupItem(
    "Binance",
    [],
    "default",
    false,
    false,
    "",
    false,
    true,
    "http://alice:s3cr3t@127.0.0.1:7890"
  );
  const tip = String((withCredentials.tooltip as any)?.value || "");
  assert.ok(!tip.includes("alice"), "Tooltip 不得明文暴露代理用户名");
  assert.ok(!tip.includes("s3cr3t"), "Tooltip 不得明文暴露代理密码");
  assert.ok(!tip.includes("alice:s3cr3t@"), "Tooltip 不得明文暴露 userinfo");
  assert.ok(tip.includes("127.0.0.1:7890"), "Tooltip 应保留 host:port 供用户排查");

  // 动态切换路径：setProxySuspended 传入的地址同样必须剥离
  const dynamicGroup = new GroupItem("Alpha", [], "default", false, false, "", false, false);
  dynamicGroup.setProxySuspended(true, "http://bob:pw@proxy.example.com:8080");
  const dynamicTip = String((dynamicGroup.tooltip as any)?.value || "");
  assert.ok(!dynamicTip.includes("bob"), "动态切换路径不得明文暴露代理用户名");
  assert.ok(!dynamicTip.includes("pw@"), "动态切换路径不得明文暴露代理密码");
  assert.ok(dynamicTip.includes("proxy.example.com:8080"), "动态切换路径应保留 host:port");
});

void test("RefreshScheduler - 代理板块连续失败自动挂起、轮询跳过与手动刷新恢复测试（方案 1）", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { GroupItem } = await import("../src/ui/watchlistProvider.ts");
  const vscode = await import("vscode");

  const mockMarketManager: any = {
    clearInvalidCache: () => {},
    pruneInvalidCaches: () => {},
    // 失败场景必须通过通道级失败清单（failedCryptoSections）表达，调度器不再凭「没有报价」猜测代理不可达
    pollAll: async () => ({ quotes: [], failedTencentSections: [], failedCryptoSections: ["Binance"] }),
  };

  let lastRebuildSuspended: Set<string> | undefined;
  const mockTreeProvider: any = {
    setAlerts: () => {},
    buildTree: (_wl: any, _cache: any, _sections: any, _autoCollapse: any, suspended: Set<string>) => {
      lastRebuildSuspended = suspended;
    },
    applyQuotes: () => {},
    isEmpty: () => false,
  };
  const mockStatusBar: any = {
    setQuotes: () => {},
    show: () => {},
    hide: () => {},
    isBossKeyActive: () => false,
  };
  const mockTreeView: any = { visible: true };

  const scheduler = new RefreshScheduler({
    marketManager: mockMarketManager,
    treeProvider: mockTreeProvider,
    statusBar: mockStatusBar,
    treeView: mockTreeView,
  });

  const cfg = vscode.workspace.getConfiguration("marketlens");
  const origWatchlist = cfg.get("watchlist");
  const origBinance = cfg.get("binance");
  const origAShare = cfg.get("aShare");

  try {
    await cfg.update("watchlist", {
      "A股": [{ symbol: "sh600519", name: "贵州茅台", type: "A_SHARE" }],
      "Binance": [{ symbol: "BTCUSDT", name: "BTC", type: "CRYPTO" }],
    }, vscode.ConfigurationTarget.Global);
    await cfg.update("binance", { enabled: true, networkMode: "proxy", proxyUrl: "http://127.0.0.1:10808" }, vscode.ConfigurationTarget.Global);
    // A股闭市跳过与本用例无关：关掉 stopOnMarketClosed，避免断言随运行时刻（盘中/盘后）漂移
    await cfg.update("aShare", { enabled: true, statusBar: true, networkMode: "direct", proxyUrl: "", stopOnMarketClosed: false }, vscode.ConfigurationTarget.Global);

    assert.strictEqual(scheduler.isProxySuspended("binance"), false);

    // 1. 第一轮拉取失败（crypto 为 0）
    await scheduler.refresh(false);
    assert.strictEqual(scheduler.isProxySuspended("binance"), false, "第 1 次失败不应立刻挂起");

    // 2. 第二轮拉取连续失败，达到阈值触发代理挂起
    await scheduler.refresh(false);
    assert.strictEqual(scheduler.isProxySuspended("binance"), true, "连续 2 次失败后必须进入挂起状态");
    assert.ok(lastRebuildSuspended?.has("binance"), "rebuildTree 必须接收到挂起板块");

    const { readConfig } = await import("../src/utils/config.ts");
    // 3. 进入挂起状态后，下一次常规轮询（非强制）中 extractTargets 必须跳过 Binance
    const nextTargets = scheduler.extractTargets(readConfig(), undefined, false);
    assert.deepStrictEqual(nextTargets.cryptos, [], "挂起后常规轮询必须跳过 cryptos 提取");
    assert.ok(nextTargets.aShares.length > 0, "A 股正常轮询绝不受影响");

    // 4. 用户点击分组右侧 🔄 按钮重试（refreshGroup）：
    // 模拟代理仍未开启场景 -> 保持挂起
    const binanceGroupItem = new GroupItem("Binance", [], "default", false, false, "", false, true);
    await scheduler.refreshGroup(binanceGroupItem);
    assert.strictEqual(scheduler.isProxySuspended("binance"), true, "重试若仍失败必须继续保持挂起");

    // 5. 模拟用户启动代理客户端后点击 🔄 按钮重试 -> 成功拉取到行情 -> 恢复正常！
    mockMarketManager.pollAll = async () => ({
      quotes: [
        { id: "BTCUSDT", symbol: "BTCUSDT", name: "BTC", type: "CRYPTO", price: 68000, changePercent: 2.1 }
      ],
      failedTencentSections: [],
      failedCryptoSections: [],
    });
    await scheduler.refreshGroup(binanceGroupItem);
    assert.strictEqual(scheduler.isProxySuspended("binance"), false, "成功拉取后必须解除挂起状态");

    // 恢复正常后常规轮询正常提取
    const resumedTargets = scheduler.extractTargets(readConfig(), undefined, false);
    assert.deepStrictEqual(resumedTargets.cryptos, ["BTCUSDT"], "解除挂起后正常恢复 cryptos 轮询");

    // 6. 老板键激活状态下 refreshGroup 失败必须完全静默（AGENTS.md §5.4 守卫）
    // 必须真实模拟通道失败，否则这里「没有警告」只是因为没有走到告警分支，断言形同虚设
    mockMarketManager.pollAll = async () => ({ quotes: [], failedTencentSections: [], failedCryptoSections: ["Binance"] });
    let warningText = "";
    const origShowWarning = (vscode.window as any).showWarningMessage;
    (vscode.window as any).showWarningMessage = (msg: string) => {
      warningText += String(msg || "");
    };
    mockStatusBar.isBossKeyActive = () => true;
    try {
      await scheduler.refreshGroup(binanceGroupItem);
      assert.strictEqual(warningText, "", "老板键激活期间 refreshGroup 失败绝对禁止弹窗");
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
      mockStatusBar.isBossKeyActive = () => false;
    }

    // 7. 代理地址含凭据时，离线警告文本不得明文暴露 userinfo（安全红线）
    await cfg.update(
      "binance",
      { enabled: true, networkMode: "proxy", proxyUrl: "http://carol:s3cr3t@127.0.0.1:7891" },
      vscode.ConfigurationTarget.Global
    );
    let credentialWarning = "";
    (vscode.window as any).showWarningMessage = (msg: string) => {
      credentialWarning += String(msg || "");
    };
    try {
      await scheduler.refreshGroup(binanceGroupItem);
      assert.ok(credentialWarning.includes("127.0.0.1:7891"), "必须真的触发了代理离线警告");
      assert.ok(!credentialWarning.includes("carol"), "离线警告不得明文暴露代理用户名");
      assert.ok(!credentialWarning.includes("s3cr3t"), "离线警告不得明文暴露代理密码");
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
    }

    // 8. 回归（P2）：空行情但通道无网络失败时不得误判代理不可达（自选全是失效/被抑制标的时会返回空行情）
    // 8.1 先恢复成功态，确保起点未挂起
    mockMarketManager.pollAll = async () => ({
      quotes: [
        { id: "BTCUSDT", symbol: "BTCUSDT", name: "BTC", type: "CRYPTO", price: 68000, changePercent: 2.1 }
      ],
      failedTencentSections: [],
      failedCryptoSections: [],
    });
    await scheduler.refreshGroup(binanceGroupItem);
    assert.strictEqual(scheduler.isProxySuspended("binance"), false, "恢复成功态后不应处于挂起");

    // 8.2 全量刷新连续多轮空行情且无通道失败：不得累计失败计数或挂起
    mockMarketManager.pollAll = async () => ({ quotes: [], failedTencentSections: [], failedCryptoSections: [] });
    for (let i = 0; i < 3; i++) {
      await scheduler.refresh(false);
    }
    assert.strictEqual(scheduler.isProxySuspended("binance"), false, "空行情且无通道失败时连续刷新不得挂起 Binance");

    // 8.3 分组刷新空行情且无通道失败：不得挂起也不得弹代理离线警告
    let falseAlarm = "";
    (vscode.window as any).showWarningMessage = (msg: string) => {
      falseAlarm += String(msg || "");
    };
    try {
      await scheduler.refreshGroup(binanceGroupItem);
      assert.strictEqual(scheduler.isProxySuspended("binance"), false, "空行情且无通道失败时 refreshGroup 不得挂起板块");
      assert.strictEqual(falseAlarm, "", "空行情且无通道失败时不得误报代理离线");
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
    }
  } finally {
    scheduler.dispose();
    await cfg.update("watchlist", origWatchlist, vscode.ConfigurationTarget.Global);
    await cfg.update("binance", origBinance, vscode.ConfigurationTarget.Global);
    await cfg.update("aShare", origAShare, vscode.ConfigurationTarget.Global);
  }
});

void test("T1-1 ~ T1-5: 第一梯队能力回归 - 预警风暴合并、别名优先级、精简模式、独立展示开关与数据新鲜度", async (t) => {
  const vscode = await import("vscode");
  const { StatusBar } = await import("../src/ui/statusBar.ts");
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");

  // ==========================================
  // 1. T1-3: resolveItemDisplayName 别名优先级
  // ==========================================
  // 当配置了 confAlias 时，优先级高于 confName、quote.name 与 symbol
  const aliasName = resolveItemDisplayName("贵州茅台", "sh600519", { name: "贵州茅台", symbol: "sh600519" }, "飞天茅台");
  assert.strictEqual(aliasName, "飞天茅台", "confAlias 具有最高显示优先级");

  // 未配置 confAlias 时，回退到原有逻辑
  const regularName = resolveItemDisplayName("自定义名称", "sh600519", { name: "贵州茅台", symbol: "sh600519" });
  assert.strictEqual(regularName, "自定义名称", "无 alias 时应正常使用 confName");

  // ==========================================
  // 2. 组内全部标的均参与底部轮播（逐标的 showInStatusBar 不再过滤）
  // ==========================================
  const customWatchlist: WatchlistConfig = {
    "自选组": [
      { symbol: "sh600519", name: "贵州茅台", type: "A_SHARE", showInStatusBar: true },
      { symbol: "sz000001", name: "平安银行", type: "A_SHARE", showInStatusBar: false },
      { symbol: "hk00700", name: "腾讯控股", type: "HK_STOCK" }, // undefined 默认为展示
    ],
  };
  const mockCache: Record<string, MarketItem> = {
    sh600519: { id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 1800, changePercent: 1.5, type: "A_SHARE" },
    sz000001: { id: "sz000001", symbol: "sz000001", name: "平安银行", price: 12, changePercent: -0.5, type: "A_SHARE" },
    hk00700: { id: "hk00700", symbol: "hk00700", name: "腾讯控股", price: 380, changePercent: 2.1, type: "HK_STOCK" },
  };

  const cacheMap = new Map<string, MarketItem>(Object.entries(mockCache));
  const statusQuotes = extractStatusBarQuotes(customWatchlist, cacheMap, {
    aShare: { enabled: true, statusBar: true },
    hkStock: { enabled: true, statusBar: true },
  });
  assert.strictEqual(statusQuotes.length, 3, "组内全部标的都必须参与状态栏轮播，逐标的开关不再过滤");
  assert.ok(statusQuotes.some((q) => q.symbol === "sh600519"), "showInStatusBar=true 应保留");
  assert.ok(statusQuotes.some((q) => q.symbol === "hk00700"), "未显式指定 showInStatusBar 时默认保留");
  assert.ok(
    statusQuotes.some((q) => q.symbol === "sz000001"),
    "sz000001 即使 showInStatusBar=false 也必须参与轮播（开关仅保留以兼容旧配置）"
  );

  // sanitizeWatchlist 必须完整保留 showInStatusBar 与 alias 字段
  const sanitized = sanitizeWatchlist({
    "自选组": [
      { symbol: "sh600519", name: "茅台", type: "A_SHARE", showInStatusBar: false, alias: "飞天" },
    ],
  });
  assert.strictEqual(sanitized["自选组"]![0]!.showInStatusBar, false, "sanitizeWatchlist 必须保留 showInStatusBar");
  assert.strictEqual(sanitized["自选组"]![0]!.alias, "飞天", "sanitizeWatchlist 必须保留 alias");

  // ==========================================
  // 3. T1-3: StatusBar 精简模式 (compact mode)
  // ==========================================
  const testBar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    // 默认模式：包含价格与百分比
    testBar.setCompact(false);
    testBar.setQuotes([mockCache.sh600519!]);
    assert.match((testBar as any).barItem.text, /1800\.00/, "标准模式状态栏必须包含价格");
    assert.match((testBar as any).barItem.text, /\+1\.50%/, "标准模式状态栏必须包含涨跌幅");

    // 精简模式：不包含价格，仅保留标的名与涨跌幅
    testBar.setCompact(true);
    assert.ok(!(testBar as any).barItem.text.includes("1800.00"), "精简模式状态栏不得包含现价");
    assert.match((testBar as any).barItem.text, /\+1\.50%/, "精简模式状态栏必须保留涨跌幅");
  } finally {
    testBar.dispose();
  }

  // ==========================================
  // 4. T1-5: 数据新鲜度与刷新时刻展示
  // ==========================================
  const now = Date.now();
  const quoteWithTime: MarketItem = {
    ...mockCache.sh600519!,
    updateTime: now - 3500, // 3.5秒前更新
  };
  const stockNode = new StockItem(
    quoteWithTime,
    "自选组",
    "sh600519",
    false,
    false,
    undefined,
    "贵州茅台",
    "greenUpRedDown",
    undefined,
    undefined,
    false, // showInStatusBar: false
    "飞天茅台"
  );
  const tooltipVal = typeof stockNode.tooltip === "string" ? stockNode.tooltip : stockNode.tooltip?.value || "";
  assert.match(tooltipVal, /🕒 行情更新:/, "StockItem tooltip 应展示行情更新时间戳");
  assert.doesNotMatch(tooltipVal, /_更新时间:/, "旧的冗余更新时间必须彻底清理，杜绝双重时间戳");
  assert.match(tooltipVal, /3秒前|4秒前/, "StockItem tooltip 应展示人类可读的秒级新鲜度");
  assert.doesNotMatch(
    tooltipVal,
    /状态栏轮播展示：已停用/,
    "逐标的开关已不再影响底部轮播，tooltip 不得再出现「已停用」这种与实际行为矛盾的提示"
  );

  // 状态栏自身 tooltip 新鲜度
  const freshBar = new StatusBar({ maskMode: false, colorNeutral: false });
  try {
    freshBar.setQuotes([mockCache.sh600519!]);
    const rawTooltip = (freshBar as any).barItem.tooltip;
    const barTooltip = typeof rawTooltip === "string" ? rawTooltip : rawTooltip?.value || "";
    assert.match(barTooltip, /🕒 最后刷新:/, "StatusBar tooltip 应包含最后刷新时间戳");
  } finally {
    freshBar.dispose();
  }

  // ==========================================
  // 5. T1-1: 预警风暴合并 (Batch Alert Merging)
  // ==========================================
  // 预警只在对应市场开市时评估：前四段用真实时钟校验新鲜度，这里再把时钟固定在 2026-12-16（周三）10:00 北京时间。
  (t.mock.timers as unknown as {
    enable(opts?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number }): void;
  }).enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 2, 0, 0) });
  const alertMgr = new AlertManager();
  const stormQuotes: MarketItem[] = [
    { id: "sh600519", symbol: "sh600519", name: "贵州茅台", price: 2000, changePercent: 5.5, type: "A_SHARE" },
    { id: "sz000001", symbol: "sz000001", name: "平安银行", price: 15, changePercent: -6.0, type: "A_SHARE" },
  ];
  const stormConfig: any = {
    alerts: {
      sh600519: { symbol: "sh600519", name: "贵州茅台", above: 1900, enabled: true },
      sz000001: { symbol: "sz000001", name: "平安银行", below: 16, enabled: true },
    },
    alertNotificationMode: "notification",
    alertCooldownMinutes: 20,
  };

  let batchMsgCalled = false;
  let batchMsgText = "";
  let batchActions: string[] = [];
  const origShowInfo = (vscode.window as any).showInformationMessage;
  (vscode.window as any).showInformationMessage = (msg: string, ...actions: string[]) => {
    batchMsgCalled = true;
    batchMsgText = msg;
    batchActions = actions;
    // 模拟用户点击 "全部静音 20 分钟"
    return Promise.resolve(actions.find((a) => a.startsWith("全部静音")));
  };

  try {
    const events = alertMgr.checkQuotes(stormQuotes, stormConfig);
    assert.strictEqual(events.length, 2, "两个标的均达到预警阈值");
    assert.strictEqual(batchMsgCalled, true, "预警风暴应触发合并弹窗");
    assert.match(batchMsgText, /\[MarketLens 预警汇总\] 本轮共有 2 只标的触发预警/, "合并弹窗应显示聚合摘要");
    assert.ok(batchActions.includes("查看详情"), "操作按钮应包含查看详情");
    assert.ok(batchActions.some((a) => a.includes("全部静音 20 分钟")), "操作按钮应包含全部静音");
    assert.ok(batchActions.includes("管理预警"), "操作按钮应包含管理预警");

    // 下一轮检测：由于已全部静音 20 分钟，两个标的都不应再触发
    batchMsgCalled = false;
    const nextEvents = alertMgr.checkQuotes(stormQuotes, stormConfig);
    assert.strictEqual(nextEvents.length, 0, "静音后不得再次触发预警");
    assert.strictEqual(batchMsgCalled, false, "静音生效期间不弹窗");
  } finally {
    (vscode.window as any).showInformationMessage = origShowInfo;
  }
});

void test("T2-2: 中文名/拼音搜索添加标的 (Smartbox 报文解析、Unicode 解码、缓存与 QuickPick 联想)", async () => {
  const { parseSmartboxResponse, decodeUnicodeEscapes, searchSymbols, resetSearchCacheForTesting } = await import(
    "../src/services/symbolSearchService.ts"
  );
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const { readConfig } = await import("../src/utils/config.ts");
  const vscode = await import("vscode");

  // 1. Unicode 转义解码测试
  assert.strictEqual(decodeUnicodeEscapes("\\u8d35\\u5dde\\u8305\\u53f0"), "贵州茅台", "必须正确解码 Unicode 转义字符");
  assert.strictEqual(decodeUnicodeEscapes("Apple AAPL"), "Apple AAPL", "无转义字符时原样返回");

  // 2. parseSmartboxResponse 报文解析测试
  // 2.1 A 股常规标的
  const aRes = parseSmartboxResponse('v_hint="sh~600519~\\u8d35\\u5dde\\u8305\\u53f0~gzmt~GP-A";');
  assert.strictEqual(aRes.length, 1);
  assert.strictEqual(aRes[0]?.symbol, "sh600519");
  assert.strictEqual(aRes[0]?.name, "贵州茅台");
  assert.strictEqual(aRes[0]?.type, "A_SHARE");
  assert.strictEqual(aRes[0]?.defaultGroup, "A股");
  assert.strictEqual(aRes[0]?.pinyin, "gzmt");

  // 2.2 场内基金与 ETF (510300, 159915)
  const etfRes = parseSmartboxResponse('v_hint="sh~510300~\\u6caa\\u6df1300ETF~hs300etf~ETF^sz~159915~\\u521b\\u4e1a\\u677fETF~cybetf~ETF";');
  assert.strictEqual(etfRes.length, 2);
  assert.strictEqual(etfRes[0]?.symbol, "sh510300");
  assert.strictEqual(etfRes[0]?.defaultGroup, "基金", "沪深300ETF应归入基金分组");
  assert.strictEqual(etfRes[1]?.symbol, "sz159915");
  assert.strictEqual(etfRes[1]?.defaultGroup, "基金", "创业板ETF应归入基金分组");

  // 2.3 港股
  const hkRes = parseSmartboxResponse('v_hint="hk~00700~\\u817e\\u8baf\\u63a7\\u80a1~txkg~GP";');
  assert.strictEqual(hkRes.length, 1);
  assert.strictEqual(hkRes[0]?.symbol, "hk00700");
  assert.strictEqual(hkRes[0]?.name, "腾讯控股");
  assert.strictEqual(hkRes[0]?.type, "HK_STOCK");
  assert.strictEqual(hkRes[0]?.defaultGroup, "港股");

  // 2.4 美股 (自动去除 .oq / .n / .am 等交易所后缀，支持 BRK.B 类股)
  const usRes = parseSmartboxResponse('v_hint="us~tsla.oq~\\u7279\\u65af\\u62c9~tsl~GP^us~brk.b.n~\\u4f2f\\u514b\\u5e0c\\u5c14B~bkxeb~GP";');
  assert.strictEqual(usRes.length, 2);
  assert.strictEqual(usRes[0]?.symbol, "TSLA", "美股代码需剥离 .oq 交易所后缀并大写");
  assert.strictEqual(usRes[0]?.name, "特斯拉");
  assert.strictEqual(usRes[0]?.type, "US_STOCK");
  assert.strictEqual(usRes[1]?.symbol, "BRK.B", "美股双重类股点号需正确保留并剥离 .n 后缀");

  // 2.5 过滤权证/牛熊证 (QZ)
  const qzRes = parseSmartboxResponse('v_hint="hk~13005~腾讯认购证~txqz~QZ";');
  assert.strictEqual(qzRes.length, 0, "应过滤掉权证 QZ，避免散户误触");

  // 2.6 无匹配或空报文
  assert.deepStrictEqual(parseSmartboxResponse('v_hint="N";'), []);
  assert.deepStrictEqual(parseSmartboxResponse(''), []);

  // 2.7 多市场权重排序校验：A股 > 港股 > 美股（确保输入“中国银行”时 A 股置顶）
  const multiMarketRes = parseSmartboxResponse(
    'v_hint="us~bachy.otc~\\u4e2d\\u56fd\\u94f6\\u884c~zgyh~GP^hk~03988~\\u4e2d\\u56fd\\u94f6\\u884c~zgyh~GP^sh~601988~\\u4e2d\\u56fd\\u94f6\\u884c~zgyh~GP";'
  );
  assert.strictEqual(multiMarketRes.length, 3);
  assert.strictEqual(multiMarketRes[0]?.symbol, "sh601988", "A股中国银行必须置顶在第1位");
  assert.strictEqual(multiMarketRes[0]?.defaultGroup, "A股");
  assert.strictEqual(multiMarketRes[1]?.symbol, "hk03988", "港股中国银行紧随第2位");
  assert.strictEqual(multiMarketRes[1]?.defaultGroup, "港股");
  assert.strictEqual(multiMarketRes[2]?.symbol, "BACHY", "美股中国银行排在最后");
  assert.strictEqual(multiMarketRes[2]?.defaultGroup, "美股");

  // 2.8 Binance 与 Alpha 维持原有直接输入方式，不走股票 Smartbox 联想
  const cryptoSearchRes = await searchSymbols("BTCUSDT");
  assert.strictEqual(cryptoSearchRes.length, 0, "币对不触发股票联想请求");
  const alphaSearchRes = await searchSymbols("0x1234567890123456789012345678901234567890");
  assert.strictEqual(alphaSearchRes.length, 0, "合约地址不触发股票联想请求");

  // 3. 搜索短期 TTL 缓存测试
  resetSearchCacheForTesting();
  let networkCallCount = 0;
  try {
    setCustomHttpExecutor(async (_opts) => {
      networkCallCount++;
      return {
        data: 'v_hint="sh~600519~\\u8d35\\u5dde\\u8305\\u53f0~gzmt~GP";',
        status: 200,
        statusText: "OK",
        headers: {},
      };
    });

    const res1 = await searchSymbols("600519");
    const res2 = await searchSymbols("600519");
    assert.deepStrictEqual(res1, res2);
    assert.strictEqual(networkCallCount, 1, "命中 60s 缓存时不应重复触发网络请求");
    assert.strictEqual(res1[0]?.name, "贵州茅台");
  } finally {
    setCustomHttpExecutor(undefined);
  }

  // 4. QuickPick 选标的交互 happy path
  const origCreateQuickPick = vscode.window.createQuickPick;
  const origShowQuickPick = vscode.window.showQuickPick;
  const origShowInputBox = vscode.window.showInputBox;

  let inputDialogShown = false;

  try {
    // 确保测试标的不在原有自选中
    const curCfg = vscode.workspace.getConfiguration("marketlens");
    const curWl = { ...curCfg.get<any>("watchlist", {}) };
    curWl["A股"] = (curWl["A股"] || []).filter((it: any) => it.symbol !== "sh600036");
    await curCfg.update("watchlist", curWl, vscode.ConfigurationTarget.Global);

    // 模拟用户在 QuickPick 中选中 "招商银行 (sh600036)"
    (vscode.window as any).createQuickPick = () => {
      const qp = origCreateQuickPick();
      qp.show = () => {
        void Promise.resolve().then(() => {
          (qp as any).selectedItems = [
            {
              label: "招商银行 (sh600036)",
              detected: {
                symbol: "sh600036",
                type: "A_SHARE",
                defaultGroup: "A股",
                hint: "招商银行 (sh600036)",
              },
              suggestedName: "招商银行",
            },
          ];
          (qp as any)._onDidAccept.fire();
        });
      };
      return qp;
    };

    let offeredGroups: any[] = [];
    (vscode.window as any).showQuickPick = async (items: any[]) => {
      offeredGroups = items;
      return items[0];
    };

    (vscode.window as any).showInputBox = async (options: any) => {
      inputDialogShown = true;
      return options?.value;
    };

    const mockQuoteCache = new Map<string, any>();
    // addItem 有模块级脱敏守卫：显式注入未脱敏快照（前序 deactivate 后为 fail-safe 脱敏态）
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
    const ops = new WatchlistOps({
      quoteCache: mockQuoteCache,
      rebuildTree: () => {},
    });

    await ops.addItem();
    assert.strictEqual(inputDialogShown, false, "联想搜索命中官方名称且专属分组唯一时，一步直达自动落盘，无需多余弹窗与多次回车");
    assert.deepStrictEqual(offeredGroups, [], "专属分组唯一时无需弹出QuickPick重复确认");

    const watchlist = readConfig().watchlist["A股"] ?? [];
    const addedStock = watchlist.find((it: any) => it.symbol === "sh600036");
    assert.ok(addedStock, "招商银行必须成功落入 A股 分组");
    assert.strictEqual(addedStock.name, "招商银行", "标的名称必须为官方预填名称");
  } finally {
    (vscode.window as any).createQuickPick = origCreateQuickPick;
    (vscode.window as any).showQuickPick = origShowQuickPick;
    (vscode.window as any).showInputBox = origShowInputBox;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  }
});

void test("addItem - 标的与系统专属分组排他性约束与防呆守卫 (暂不支持自定义分组)", async () => {
  const { WatchlistOps } = await import("../src/watchlistOps.ts");
  const vscode = await import("vscode");

  const origCreateQuickPick = vscode.window.createQuickPick;
  const origShowQuickPick = vscode.window.showQuickPick;
  const origShowInputBox = vscode.window.showInputBox;

  // addItem 有模块级脱敏守卫：显式注入未脱敏快照，否则唯一分组用例会假过、多分组用例误报
  setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: false }));
  try {
    const testCases: Array<{
      inputLabel: string;
      detected: any;
      expectedOffered: string[]; // 当 length > 1 时弹窗供用户选择；length === 1 时自动直达
    }> = [
      {
        inputLabel: "特斯拉 (TSLA)",
        detected: { symbol: "TSLA", type: "US_STOCK", defaultGroup: "美股", hint: "美股 (TSLA)" },
        expectedOffered: [], // 唯一分组美股，自动直达不弹窗
      },
      {
        inputLabel: "腾讯控股 (hk00700)",
        detected: { symbol: "hk00700", type: "HK_STOCK", defaultGroup: "港股", hint: "港股 (hk00700)" },
        expectedOffered: [], // 唯一分组港股，自动直达不弹窗
      },
      {
        inputLabel: "300ETF (sh510300)",
        detected: { symbol: "sh510300", type: "A_SHARE", defaultGroup: "基金", hint: "场内基金 (sh510300)" },
        expectedOffered: ["基金", "A股"], // 多重可能，弹窗供用户二选一
      },
      {
        inputLabel: "BTC",
        detected: { symbol: "BTC", type: "CRYPTO", defaultGroup: "加密货币", alternativeGroup: "美股", hint: "BTC" },
        expectedOffered: ["加密货币", "美股"], // 多重可能，弹窗供用户二选一
      },
    ];

    for (const tc of testCases) {
      let offeredGroups: any[] = [];
      (vscode.window as any).createQuickPick = () => {
        const qp = origCreateQuickPick();
        qp.show = () => {
          void Promise.resolve().then(() => {
            (qp as any).selectedItems = [
              {
                label: tc.inputLabel,
                detected: tc.detected,
                suggestedName: tc.inputLabel.split(" ")[0],
              },
            ];
            (qp as any)._onDidAccept.fire();
          });
        };
        return qp;
      };

      (vscode.window as any).showQuickPick = async (items: any[]) => {
        offeredGroups = items;
        return undefined; // 选完组后取消，无需真正写盘
      };

      const ops = new WatchlistOps({
        quoteCache: new Map(),
        rebuildTree: () => {},
      });

      await ops.addItem();
      assert.deepStrictEqual(
        offeredGroups,
        tc.expectedOffered,
        `${tc.inputLabel} 的选组弹窗行为必须符合预期（多重候选时供选择，唯一候选时不打扰）`
      );
    }
  } finally {
    (vscode.window as any).createQuickPick = origCreateQuickPick;
    (vscode.window as any).showQuickPick = origShowQuickPick;
    (vscode.window as any).showInputBox = origShowInputBox;
    setMaskSnapshotSource(() => ({ bossKeyActive: false, maskMode: true }));
  }
});

void test("RefreshScheduler - fetchAndCacheSymbols 单标的即时定向拉取与缓存注入测试", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { WatchlistProvider } = await import("../src/ui/watchlistProvider.ts");
  const { StatusBar } = await import("../src/ui/statusBar.ts");

  let polledCodes: string[] = [];
  const mockMarketManager = {
    clearInvalidCache: () => {},
    clearInvalidForSymbols: () => {},
    pollAll: async (targets: any) => {
      polledCodes = targets.aShares || [];
      return {
        quotes: [
          {
            id: "sz002385",
            symbol: "002385",
            name: "大北农",
            price: 2.97,
            changePercent: 1.37,
            type: "A_SHARE" as const,
            open: 2.92,
            prevClose: 2.93,
            high: 3.00,
            low: 2.92,
            change: 0.04,
            volume: 43471000,
            currency: "CNY" as const,
          },
        ],
        failedTencentSections: [],
        failedCryptoSections: [],
      };
    },
  };

  const treeProvider = new WatchlistProvider(false, false);
  const statusBar = new StatusBar({ maskMode: false, colorNeutral: false });
  const mockTreeView = { visible: true } as any;

  const scheduler = new RefreshScheduler({
    marketManager: mockMarketManager as any,
    treeProvider,
    statusBar,
    treeView: mockTreeView,
  });

  // fetchAndCacheSymbols 的 finishRefreshCycle 会挂出下一轮轮询 timer：
  // 不 dispose 则 timer 无限自续、进程永不退出（unit 全量挂起根因）
  try {
    const quotes = await scheduler.fetchAndCacheSymbols([
      { symbol: "sz002385", type: "A_SHARE", groupName: "A股" },
    ]);

    assert.strictEqual(quotes.length, 1);
    assert.strictEqual(quotes[0]?.symbol, "002385");
    assert.strictEqual(polledCodes.length, 1);
    assert.strictEqual(polledCodes[0], "sz002385");

    // 验证成功存入 quoteCache
    const cached = scheduler.quoteCache.get("sz002385");
    assert.ok(cached, "大北农行情必须成功注入 quoteCache");
    assert.strictEqual(cached?.price, 2.97);
    assert.strictEqual(cached?.name, "大北农");
  } finally {
    scheduler.dispose();
    statusBar.dispose();
  }
});

void test("RefreshScheduler - 离线行情缓存持久化与冷启动秒开恢复测试", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { WatchlistProvider } = await import("../src/ui/watchlistProvider.ts");
  const { StatusBar } = await import("../src/ui/statusBar.ts");

  const mockState: Record<string, unknown> = {};
  const mockGlobalState = {
    get: <T>(key: string, def?: T) => (mockState[key] !== undefined ? (mockState[key] as T) : def),
    update: async (key: string, value: unknown) => {
      mockState[key] = value;
    },
  };

  const treeProvider = new WatchlistProvider(false, false);
  const statusBar = new StatusBar({ maskMode: false, colorNeutral: false });
  const mockTreeView = { visible: true } as any;

  // 1. 预先在 globalState 中放入离线持久化行情数据
  const pastUpdateTime = Date.now() - 3600000; // 1小时前
  mockState[GLOBAL_STATE_QUOTE_CACHE_KEY] = {
    sh600519: {
      id: "sh600519",
      name: "贵州茅台",
      symbol: "600519",
      type: "A_SHARE",
      price: 1466.8,
      changePercent: 1.25,
      updateTime: pastUpdateTime,
    },
    btc: {
      id: "btc",
      name: "Bitcoin",
      symbol: "BTCUSDT",
      type: "CRYPTO",
      price: 68000,
      changePercent: -0.5,
      updateTime: pastUpdateTime,
    },
    // 注入脏数据以测试防御容错
    corrupted: { price: "invalid" },
    nullItem: null,
  };

  const scheduler = new RefreshScheduler({
    marketManager: {} as any,
    treeProvider,
    statusBar,
    treeView: mockTreeView,
    globalState: mockGlobalState as any,
  });

  // 2. 测试 restoreQuoteCache
  scheduler.restoreQuoteCache();

  const cachedMoutai = scheduler.quoteCache.get("sh600519");
  assert.ok(cachedMoutai, "贵州茅台必须成功从离线缓存恢复");
  assert.strictEqual(cachedMoutai?.price, 1466.8);
  assert.strictEqual(
    cachedMoutai?.updateTime,
    pastUpdateTime,
    "恢复的历史缓存必须保留原 updateTime 时间戳，不得虚假伪装为当前时间"
  );

  const cachedBtc = scheduler.quoteCache.get("btcusdt");
  assert.ok(cachedBtc, "BTCUSDT 规范化 key 必须被成功索引");
  assert.strictEqual(cachedBtc?.price, 68000);

  // 验证脏数据被安全忽略
  assert.strictEqual(scheduler.quoteCache.get("corrupted"), undefined);

  // 3. 测试 flushPersistQuoteCache 正确序列化与去重落盘
  scheduler.saveToQuoteCache({
    id: "sz000001",
    name: "平安银行",
    symbol: "000001",
    type: "A_SHARE",
    price: 11.5,
    changePercent: 0.8,
  });

  await scheduler.flushPersistQuoteCache();

  const savedRecord = mockState[GLOBAL_STATE_QUOTE_CACHE_KEY] as Record<string, MarketItem>;
  assert.ok(savedRecord, "必须写入持久化存储");
  const pingan = savedRecord["sz000001"] || savedRecord["000001"];
  assert.ok(pingan, "平安银行必须被落盘保存");
  assert.strictEqual(pingan?.price, 11.5);

  // 4. 测试 schedulePersistQuoteCache 与 dispose() 生命周期自动清理与落盘
  scheduler.schedulePersistQuoteCache();
  scheduler.dispose();
  assert.strictEqual(scheduler.isDisposed(), true);
});

void test("RefreshScheduler - persist 防抖窗口到点强制落盘，避免 7×24 下快照只靠 dispose 兜底（R2026-12-P3-1）", async () => {
  const { RefreshScheduler } = await import("../src/scheduler.ts");
  const { WatchlistProvider } = await import("../src/ui/watchlistProvider.ts");
  const { StatusBar } = await import("../src/ui/statusBar.ts");

  const mockState: Record<string, unknown> = {};
  const mockGlobalState = {
    get: <T>(key: string, def?: T) => (mockState[key] !== undefined ? (mockState[key] as T) : def),
    update: async (key: string, value: unknown) => {
      mockState[key] = value;
    },
  };

  const scheduler = new RefreshScheduler({
    marketManager: {} as any,
    treeProvider: new WatchlistProvider(false, false),
    statusBar: new StatusBar({ maskMode: false, colorNeutral: false }),
    treeView: { visible: true } as any,
    globalState: mockGlobalState as any,
  });

  scheduler.saveToQuoteCache({
    id: "sz000001",
    name: "平安银行",
    symbol: "000001",
    type: "A_SHARE",
    price: 11.5,
    changePercent: 0.8,
  });

  // 首次进入防抖窗口：锁定截止时刻，3s 去抖未到期不得提前落盘
  scheduler.schedulePersistQuoteCache();
  assert.strictEqual(mockState[GLOBAL_STATE_QUOTE_CACHE_KEY], undefined, "去抖未到期不得提前落盘");

  // 模拟持续报价反复重置 debounce 直至窗口耗尽：把截止时刻拨到过去
  (scheduler as any).persistDeadline = Date.now() - 1;
  scheduler.schedulePersistQuoteCache();

  // 强制落盘为异步 void，等一拍让 globalState.update 完成
  await new Promise((resolve) => setTimeout(resolve, 5));

  const saved = mockState[GLOBAL_STATE_QUOTE_CACHE_KEY] as Record<string, MarketItem> | undefined;
  assert.ok(saved, "窗口耗尽后必须强制落盘，而非继续重置 3s 去抖");
  assert.strictEqual(saved?.["sz000001"]?.price, 11.5);

  scheduler.dispose();
});

void test("方案 A - formatPrice 与 toDisplayPrice 微小单价格式化与去尾零", () => {
  // 1. 微小单价（如 DONKEY 等 Alpha Meme 代币）：展开为定点小数，绝不显示为科学计数法
  assert.strictEqual(formatPrice(0.00009045, "USD"), "$0.00009045");
  assert.strictEqual(toDisplayPrice(0.00009045), "0.00009045");

  // 2. 0.0001 ~ 1 区间：侧边栏 6 位、状态栏按实际精度最多 8 位去尾零且至少保留 4 位
  assert.strictEqual(formatPrice(0.0003, "USD"), "$0.000300");
  assert.strictEqual(toDisplayPrice(0.0003), "0.0003");
  assert.strictEqual(toDisplayPrice(0.00012345), "0.00012345");
  assert.strictEqual(toDisplayPrice(0.123456), "0.123456");
  assert.strictEqual(formatPrice(0.4715, "USD"), "$0.471500");
  assert.strictEqual(toDisplayPrice(0.4715), "0.4715");

  // 3. 正常区间价格保持格式与至少2位小数
  assert.strictEqual(formatPrice(581.7, "USD"), "$581.70");
  assert.strictEqual(toDisplayPrice(581.7), "581.70");
  assert.strictEqual(formatPrice(9.876, "USD"), "$9.876");
  assert.strictEqual(toDisplayPrice(9.876), "9.876");
  assert.strictEqual(formatPrice(0.5, "USD"), "$0.500000");
  assert.strictEqual(toDisplayPrice(0.5), "0.5000");

  // 4. 8位内微小单价
  assert.strictEqual(formatPrice(0.00000012, "USD"), "$0.00000012");
  assert.strictEqual(toDisplayPrice(0.00000012), "0.00000012");

  // 5. 极端微小价格（< 1e-8）优雅回退至科学计数法
  assert.strictEqual(formatPrice(1.2e-9, "USD"), "$1.2000e-9");
  assert.strictEqual(toDisplayPrice(1e-9), "1.000e-9");

  // 6. 零与非法值保底
  assert.strictEqual(formatPrice(0), "0.00");
  assert.strictEqual(toDisplayPrice(0), "0.00");
  assert.strictEqual(formatPrice(Number.NaN), "0.00");
  assert.strictEqual(toDisplayPrice(Number.NaN), "0.00");

  // 7. 货币符号（CNY / HKD / USDT）
  assert.strictEqual(formatPrice(12.345, "CNY"), "¥12.35");
  assert.strictEqual(formatPrice(0.00009045, "HKD"), "HK$0.00009045");
  assert.strictEqual(formatPrice(0.00009045, "USDT"), "$0.00009045");
});

void test("B-1 回归 - scheduler 源码契约：schedulePersistQuoteCache 不得连续双重调用", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const schedulerCode = fs.readFileSync(path.join(repoRoot, "src", "scheduler.ts"), "utf-8");

  // 拦截形如重复调用的模式：schedulePersistQuoteCache 后紧跟另一个 schedulePersistQuoteCache
  const doubleCallPattern = /this\.schedulePersistQuoteCache\(\);\s*\}\s*if\s*\([^)]*\)\s*\{\s*this\.schedulePersistQuoteCache\(\);/;
  assert.strictEqual(
    doubleCallPattern.test(schedulerCode),
    false,
    "scheduler.ts 中不得存在复制残留的连续 schedulePersistQuoteCache 调用"
  );
});

void test("SafeTrade 标准化键前后端一致（含冒号后空白与分隔符）", () => {
  const getSymbolKey = new Function(`${NORMALIZE_SYMBOL_KEY_CLIENT_SCRIPT}; return getSymbolKey;`)() as (s: string) => string;
  for (const raw of ["safetrade:prlusdt", "SafeTrade:PRL-USDT", "safetrade: prl_usdt"]) {
    assert.strictEqual(normalizeSymbolKey(raw), "safetrade:prlusdt");
    assert.strictEqual(getSymbolKey(raw), "safetrade:prlusdt");
  }
});

void test("数据准确性与风控 - 美股半日市、日历到期状态、港美股延迟标注、ETF IOPV 与 DEX 低流动性警示", async () => {
  const { isUSMarketOpen, getHolidayCalendarStatus } = await import("../src/utils/marketHours.ts");
  const { StockItem } = await import("../src/ui/watchlistProvider.ts");

  // 1. 美股半日市（2026-11-27 感恩节次日：12:00 ET 开盘，14:00 ET 收盘）
  // 11 月底为美东冬令时 UTC-5：12:00 ET = 17:00 UTC，14:00 ET = 19:00 UTC
  assert.strictEqual(isUSMarketOpen(new Date("2026-11-27T17:00:00Z")), true, "美股半日市 12:00 ET 应开盘");
  assert.strictEqual(isUSMarketOpen(new Date("2026-11-27T19:00:00Z")), false, "美股半日市 14:00 ET 应已收盘");
  assert.strictEqual(isUSMarketOpen(new Date("2027-11-26T17:00:00Z")), true, "2027 感恩节次日 12:00 ET 应开盘");
  assert.strictEqual(isUSMarketOpen(new Date("2027-11-26T19:00:00Z")), false, "2027 感恩节次日 14:00 ET 应已收盘");

  // 2025 半日市条目（曾缺失，导致 2025 感恩节次日/平安夜 13:00 ET 收盘被判成 16:00 收盘）
  // 2025 为美东冬令时 UTC-5：13:00 ET = 18:00 UTC，16:00 ET = 21:00 UTC
  assert.strictEqual(isUSMarketOpen(new Date("2025-11-28T18:00:00Z")), true, "2025 感恩节次日 13:00 ET 应开盘");
  assert.strictEqual(isUSMarketOpen(new Date("2025-11-28T21:00:00Z")), false, "2025 感恩节次日 16:00 ET 应已收盘");
  assert.strictEqual(isUSMarketOpen(new Date("2025-12-24T18:00:00Z")), true, "2025 平安夜 13:00 ET 应开盘");
  assert.strictEqual(isUSMarketOpen(new Date("2025-12-24T21:00:00Z")), false, "2025 平安夜 16:00 ET 应已收盘");

  // 2. 日历覆盖健康状态
  assert.strictEqual(getHolidayCalendarStatus(new Date("2027-06-01T04:00:00Z")), "ok");
  assert.strictEqual(getHolidayCalendarStatus(new Date("2027-10-15T04:00:00Z")), "expiring");
  assert.strictEqual(getHolidayCalendarStatus(new Date("2028-01-01T04:00:00Z")), "expired");

  // 3. 港美股数据源延迟标注
  const hkSvc = new HKStockService();
  const hkParsed = hkSvc.parseResponse(
    'v_hk00700="100~腾讯控股~00700~400.00~395.00~398.00~1000000~0~0~400~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/11/26 16:00:00~5.00~1.27~402.00~396.00~";'
  );
  assert.strictEqual(hkParsed[0]?.dataSource, "腾讯财经 (免费延迟)");

  const usSvc = new USStockService();
  const usParsed = usSvc.parseResponse(
    'v_usAAPL="200~苹果~AAPL.OQ~230.00~228.00~229.00~1000000~0~0~230~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026-11-26 16:00:00~2.00~0.88~231.00~227.50~";'
  );
  assert.strictEqual(usParsed[0]?.dataSource, "腾讯财经 (免费延迟)");

  // 4. ETF IOPV 与溢价率解析与 Tooltip 展示
  const etfFields = new Array(88).fill("");
  etfFields[1] = "纳指ETF";
  etfFields[2] = "513100";
  etfFields[3] = "2.073";
  etfFields[4] = "2.050";
  etfFields[5] = "2.055";
  etfFields[6] = "10000";
  etfFields[31] = "0.023";
  etfFields[32] = "1.12";
  etfFields[33] = "2.080";
  etfFields[34] = "2.045";
  etfFields[77] = "19.11";
  etfFields[78] = "1.7404";
  const aSvc = new AShareService();
  const etfParsed = aSvc.parseResponse(`v_sh513100="${etfFields.join("~")}";`);
  const etf0 = etfParsed[0]!;
  assert.strictEqual(etf0.type, "A_SHARE");
  assert.strictEqual(etf0.iopv, 1.7404);
  assert.strictEqual(etf0.premiumRate, 19.11);

  const etfNode = new StockItem(etf0, "基金", "sh513100", false, false, undefined, "纳指ETF", "redUpGreenDown");
  const etfTip = (etfNode.tooltip as { value?: string })?.value || "";
  assert.ok(etfTip.includes("ETF 估值 / 溢价"), "ETF Tooltip 必须展示 IOPV 与溢价率");
  assert.ok(etfTip.includes("+19.11%"), "ETF Tooltip 必须展示正溢价率");

  // 5. DEX 低流动性警示
  const lowLiqAlpha = new StockItem(
    {
      id: "0xlow",
      symbol: "LOW",
      name: "LowLiq",
      type: "ALPHA_TOKEN",
      price: 0.001,
      changePercent: 5.0,
      chain: "bsc",
      dex: "pancakeswap",
      liquidity: 5000,
      turnover: 1200,
    },
    "Alpha",
    "0xlow",
    false,
    false,
    undefined,
    "LowLiq",
    "redUpGreenDown"
  );
  const lowLiqTip = (lowLiqAlpha.tooltip as { value?: string })?.value || "";
  assert.ok(lowLiqTip.includes("低流动性 (<$10K)"), "流动性低于 $10K 时必须展示低流动性警示");

  // 6. SafeTrade PEARL-USDT 链接与前缀解析
  const pearlUrlRes = validateAndParseInput("https://safetrade.com/exchange/PEARL-USDT");
  assert.strictEqual(pearlUrlRes.parsed?.symbol, "safetrade:pearlusdt");
  assert.strictEqual(pearlUrlRes.parsed?.type, "CRYPTO");
  assert.strictEqual(pearlUrlRes.parsed?.defaultGroup, "加密货币");
  const stSvc = new SafeTradeService();
  assert.strictEqual(stSvc.normalizeSymbol("safetrade:PEARL-USDT"), "pearlusdt");
});

void test("巡检安全与稳定性修复 - colorScheme 白名单、备份导出剥离代理凭据、腾讯解析失败不重试", async () => {
  // 1. colorScheme 白名单：readConfig 与 getPanoramaHtml 均须拦截非法值，防止脚本注入
  const { readConfig } = await import("../src/utils/config.ts");
  const { getPanoramaHtml } = await import("../src/ui/panoramaHtml.ts");
  const vscodeMod = await import("vscode");
  const cfg = vscodeMod.workspace.getConfiguration("marketlens");
  const origColorScheme = cfg.get("colorScheme");
  try {
    await cfg.update("colorScheme", "'; alert(1); //", vscodeMod.ConfigurationTarget.Global);
    const parsedCfg = readConfig();
    assert.strictEqual(parsedCfg.colorScheme, "redUpGreenDown", "readConfig 必须将非法 colorScheme 收敛为默认值");
  } finally {
    await cfg.update("colorScheme", origColorScheme, vscodeMod.ConfigurationTarget.Global);
  }

  const injectedHtml = getPanoramaHtml({
    nonce: "nonce-test",
    cspSource: "vscode-resource:",
    colorScheme: "'; alert(1); //" as unknown as "redUpGreenDown",
  });
  assert.ok(!injectedHtml.includes("alert(1)"), "getPanoramaHtml 不得把未校验的 colorScheme 拼入脚本或属性");
  assert.ok(injectedHtml.includes('data-color-scheme="redUpGreenDown"'));
  assert.ok(injectedHtml.includes("let currentColorScheme = 'redUpGreenDown';"));

  // 2. 备份导出剥离代理凭据（保留主机端口与空串）
  const { stripProxyCredentials } = await import("../src/utils/proxyUrl.ts");
  assert.strictEqual(stripProxyCredentials("http://alice:s3cr3t@127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.strictEqual(stripProxyCredentials(""), "");

  const fullCfg = readConfig();
  const backupWithCreds = generateBackupData(
    {
      ...fullCfg,
      proxyUrl: "http://alice:s3cr3t@127.0.0.1:7890",
      aShare: { ...fullCfg.aShare, proxyUrl: "http://bob:pw@proxy.local:8080" },
      binance: { ...fullCfg.binance, proxyUrl: "" },
    },
    {},
    "1.4.3"
  );
  assert.strictEqual(backupWithCreds.settings.proxyUrl, "http://127.0.0.1:7890", "全局代理导出必须剥离凭据");
  assert.strictEqual((backupWithCreds.settings.aShare as { proxyUrl?: string })?.proxyUrl, "http://proxy.local:8080", "板块代理导出必须剥离凭据");
  assert.strictEqual((backupWithCreds.settings.binance as { proxyUrl?: string })?.proxyUrl, "", "空代理配置应原样保留");

  // 3. 腾讯解析失败不触发网络重试
  const svc = new AShareService();
  const origParse = svc.parseResponse.bind(svc);
  let httpCalls = 0;
  try {
    setCustomHttpExecutor(async () => {
      httpCalls++;
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: Buffer.from("invalid", "utf-8"),
      };
    });
    svc.parseResponse = () => {
      throw new Error("simulated parse failure");
    };
    const res = await svc.fetchQuotesWithResult(["sh600519"], { mode: "direct" });
    assert.strictEqual(httpCalls, 1, "parseResponse 抛错属于确定性失败，不得重试网络请求");
    assert.strictEqual(res.hadError, true);
    assert.strictEqual(res.quotes.length, 0);
  } finally {
    svc.parseResponse = origParse;
    setCustomHttpExecutor(undefined);
  }
});

void test("P3 回归 - 伪装态价格 NaN 不得渲染成 'NaN'，内联长名称统一截断", async () => {
  const { StatusBar } = await import("../src/ui/statusBar.ts");

  // 1. 伪装态下 NaN 价格必须兜底为 0.0，不能自曝 "NaN"
  const camoBar = new StatusBar({ maskMode: true, colorNeutral: false, colorScheme: "redUpGreenDown" });
  try {
    camoBar.setQuotes([
      { id: "bad1", symbol: "bad1", name: "异常标的", type: "CRYPTO", price: Number.NaN, changePercent: 0 },
    ]);
    const camoText = (camoBar as any).barItem.text as string;
    assert.ok(!camoText.includes("NaN"), `伪装态不得渲染 "NaN": ${camoText}`);
    assert.ok(camoText.includes("0.0"), `伪装态 NaN 价格应兜底为 0.0: ${camoText}`);
  } finally {
    camoBar.dispose();
  }

  // 2. 内联模式下长名称必须按显示宽度截断（非 ASCII 计 2 宽、超 14 单位加 …）
  const inlineBar = new StatusBar({ maskMode: false, colorNeutral: false, colorScheme: "redUpGreenDown" });
  try {
    // "LongNameExceedingLimit" 前 14 个 ASCII 字符 = "LongNameExceed"，第 15 字符起超出
    inlineBar.setQuotes([
      { id: "x1", symbol: "x1", name: "LongNameExceedingLimit", type: "CRYPTO", price: 1.23, changePercent: 0 },
    ]);
    const inlineText = (inlineBar as any).barItem.text as string;
    assert.ok(inlineText.includes("LongNameExceed…"), `内联长名称应截断为 "LongNameExceed…": ${inlineText}`);
    assert.ok(!inlineText.includes("LongNameExceedingLimit"), `内联模式不得保留未截断的完整长名称: ${inlineText}`);
  } finally {
    inlineBar.dispose();
  }
});

void test("P3 回归 - 分布直方图窄画布下 gap 钳到非负，柱子不得回叠", async () => {
  const { renderDistributionSvg } = await import("../src/utils/panoramaSvg.ts");

  // 9 个 bin × 26 宽 = 234 > 200 - 20，旧逻辑 gap 为负导致柱子回叠
  const svg = renderDistributionSvg({
    upLimit: 1, upHigh: 1, upMid: 1, upLow: 1, flat: 1,
    downLow: 1, downMid: 1, downHigh: 1, downLimit: 1,
    upTotal: 4, downTotal: 4,
  }, 200, 180);

  const xs: number[] = [];
  const rectRe = /<rect x="([\d.]+)" y="[^"]*" width="26"/g;
  let m: RegExpExecArray | null;
  while ((m = rectRe.exec(svg)) !== null) {
    xs.push(Number(m[1]));
  }
  assert.strictEqual(xs.length, 9, "必须渲染 9 个分布柱");
  for (let i = 1; i < xs.length; i++) {
    assert.ok(xs[i]! >= xs[i - 1]!, `窄画布下柱子 x 坐标必须单调不减（第 ${i} 柱 ${xs[i]} < 前一柱 ${xs[i - 1]}，出现回叠）`);
  }
  assert.ok(xs.every((x) => x >= 0), "柱子 x 坐标不得为负");
});
















