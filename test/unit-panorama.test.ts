// test/unit-panorama.test.ts
import assert from "node:assert";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { setCustomHttpExecutor } from "../src/services/network.ts";
import { formatAmount } from "../src/services/panoramaService.ts";
import {
  migrateLegacyBinanceGroup,
  MIGRATION_BINANCE_GROUP_KEY,
  migrateLegacyColorScheme,
  MIGRATION_COLOR_SCHEME_KEY,
  SECTION_DEFAULT_GROUP_NAMES,
} from "../src/utils/config.ts";

void test("Squarified Treemap 矩形树图算法 - 几何切分与非法权重守卫", async () => {
  const { computeSquarifiedTreemap } = await import("../src/utils/treemap.ts");

  // 1. 空输入保护
  assert.deepStrictEqual(computeSquarifiedTreemap([], 600, 400), []);
  assert.deepStrictEqual(computeSquarifiedTreemap([{ name: "A", value: 10, change: 1 }], 0, 400), []);
  assert.deepStrictEqual(computeSquarifiedTreemap([{ name: "A", value: 10, change: 1 }], 600, -10), []);

  // 2. 负值与 NaN 权重过滤
  const dirtyItems = [
    { name: "正常A", value: 100, change: 2 },
    { name: "脏数据负数", value: -50, change: -1 },
    { name: "脏数据零", value: 0, change: 0 },
    { name: "脏数据NaN", value: NaN, change: 0 },
    { name: "正常B", value: 300, change: -3 },
  ];
  const rects = computeSquarifiedTreemap(dirtyItems, 400, 200);
  assert.strictEqual(rects.length, 2, "非法权重必须被安全过滤");
  assert.strictEqual(rects[0]!.name, "正常B", "必须按权重降序排列");
  assert.strictEqual(rects[1]!.name, "正常A");

  // 3. 几何面积守卫：各子矩形面积之和应等于总面积 W * H
  const totalArea = 400 * 200;
  const computedArea = rects.reduce((sum, r) => sum + r.w * r.h, 0);
  assert.ok(Math.abs(computedArea - totalArea) < 1, "子矩形总面积应等于画布面积");
  for (const r of rects) {
    assert.ok(r.w > 0 && r.h > 0, "矩形宽高必须严格为正");
    assert.ok(r.x >= 0 && r.y >= 0, "坐标不能为负");
    assert.ok(r.x + r.w <= 400.01 && r.y + r.h <= 200.01, "矩形不能超出画布边界");
  }
});

void test("行情中心纯原生 SVG 渲染器 - 直方图与恐慌贪婪仪表盘契约", async () => {
  const { renderDistributionSvg, renderFearGreedGaugeSvg, getFearGreedMeta } = await import("../src/utils/panoramaSvg.ts");

  // 1. 恐慌贪婪分级区间与文本映射
  assert.strictEqual(getFearGreedMeta(10).labelZh, "极度恐慌");
  assert.strictEqual(getFearGreedMeta(10).labelEn, "Extreme Fear");
  assert.strictEqual(getFearGreedMeta(35).labelZh, "恐慌");
  assert.strictEqual(getFearGreedMeta(50).labelZh, "中立");
  assert.strictEqual(getFearGreedMeta(68).labelZh, "贪婪");
  assert.strictEqual(getFearGreedMeta(85).labelZh, "极度贪婪");

  // 2. 恐慌贪婪半圆仪表盘 SVG 输出结构
  const gaugeSvg = renderFearGreedGaugeSvg({ score: 18, classification: "Extreme Fear" }, 240, 150);
  assert.ok(gaugeSvg.includes("<svg"), "必须输出合法的 SVG");
  assert.ok(gaugeSvg.includes("18"), "必须包含当前分数");
  assert.ok(gaugeSvg.includes("极度恐慌 (Extreme Fear)"), "必须包含中文与英文评级");
  assert.ok(gaugeSvg.includes("gaugeGrad"), "必须包含渐变刻度弧");

  // 3. A 股涨跌梯队直方图与比例条 SVG 输出结构
  const distSvg = renderDistributionSvg({
    upLimit: 27,
    upHigh: 36,
    upMid: 268,
    upLow: 311,
    flat: 59,
    downLow: 694,
    downMid: 3335,
    downHigh: 432,
    downLimit: 55,
    upTotal: 642,
    downTotal: 4516,
    turnover: "1.06万亿",
  });
  assert.ok(distSvg.includes("<svg"), "直方图必须为合法 SVG");
  assert.ok(distSvg.includes("上涨 642 只"), "必须正确渲染上涨总数");
  assert.ok(distSvg.includes("4516 只 下跌"), "必须正确渲染下跌总数");
  assert.ok(distSvg.includes("3335"), "必须正确渲染峰值区间数值");
  assert.ok(distSvg.includes("涨停"), "必须包含涨停梯队标签");
  assert.ok(distSvg.includes("跌停"), "必须包含跌停梯队标签");

  // 4. 全景面板 HTML 渲染器使用相对百分比铺满容器，并同步 colorScheme 配色
  const { getPanoramaHtml } = await import("../src/ui/panoramaHtml.ts");
  const panoramaHtml = getPanoramaHtml({ nonce: "n1", cspSource: "vscode-resource:" });
  assert.ok(panoramaHtml.includes("left:${leftPct}%; top:${topPct}%; width:${wPct}%; height:${hPct}%;"), "renderTreemap 必须使用百分比坐标铺满容器");
  assert.ok(panoramaHtml.includes('id="ashareIndexGrid"'), "A股页签必须包含核心宽基指数网格");
  assert.ok(panoramaHtml.includes('id="ashareRankGrid"'), "A股页签必须包含领涨行业榜");
  assert.ok(panoramaHtml.includes('id="globalFxGrid"'), "全球页签必须包含主要外汇汇率网格");
  assert.ok(panoramaHtml.includes('id="globalStatusGrid"'), "全球页签必须包含市场开闭市状态网格");
  assert.ok(panoramaHtml.includes('id="hkRankGrid"'), "港股页签必须包含成交额活跃榜");
  assert.ok(panoramaHtml.includes('id="usRankGrid"'), "美股页签必须包含市值榜");
  assert.ok(panoramaHtml.includes('id="fundBenchmarkGrid"'), "基金页签必须包含核心 ETF 速览");
  assert.ok(panoramaHtml.includes('id="fundRankGrid"'), "基金页签必须包含热门 ETF 成交额榜");
  assert.ok(panoramaHtml.includes('data-color-scheme="redUpGreenDown"'), "默认应使用 redUpGreenDown 配色");

  const panoramaGreenHtml = getPanoramaHtml({ nonce: "n2", cspSource: "vscode-resource:", colorScheme: "greenUpRedDown" });
  assert.ok(panoramaGreenHtml.includes('data-color-scheme="greenUpRedDown"'), "传入 greenUpRedDown 时必须反映到 body 属性");
  assert.ok(panoramaGreenHtml.includes("let currentColorScheme = 'greenUpRedDown';"), "传入 greenUpRedDown 时必须初始化脚本配色变量");

  const distSvgGreen = renderDistributionSvg({
    upLimit: 10, upHigh: 10, upMid: 10, upLow: 10, flat: 5,
    downLow: 10, downMid: 10, downHigh: 10, downLimit: 10,
    upTotal: 40, downTotal: 40,
  }, 310, 160, "greenUpRedDown");
  assert.ok(distSvgGreen.includes('fill="#2dd36f">上涨 40 只'), "greenUpRedDown 下上涨文案与柱色必须为绿色");
  assert.ok(distSvgGreen.includes('fill="#eb445a">40 只 下跌'), "greenUpRedDown 下下跌文案与柱色必须为红色");
});

void test("行情中心 Phase 2 - 全球/港股/美股/ETF 数据聚合与契约保护", async () => {
  const panorama = await import("../src/services/panoramaService.ts");

  // 1. 验证导出契约存在
  assert.strictEqual(typeof panorama.fetchGlobalPanorama, "function");
  assert.strictEqual(typeof panorama.fetchHkPanorama, "function");
  assert.strictEqual(typeof panorama.fetchUsPanorama, "function");
  assert.strictEqual(typeof panorama.fetchFundPanorama, "function");

  // 2. 模拟拉取或空回退防御（确保网络异常时不抛出未捕获异常）
  const [globalData, hkData, usData, fundData] = await Promise.all([
    panorama.fetchGlobalPanorama(),
    panorama.fetchHkPanorama(),
    panorama.fetchUsPanorama(),
    panorama.fetchFundPanorama(),
  ]);

  assert.ok(Array.isArray(globalData.indices), "全球指数应为数组");
  assert.ok(Array.isArray(globalData.commodities), "大宗商品应为数组");
  assert.ok(Array.isArray(globalData.fxRates), "主要外汇汇率应为数组");
  assert.ok(Array.isArray(globalData.marketStatuses), "全球市场状态应为数组");
  assert.strictEqual(globalData.marketStatuses.length, 6, "全球市场状态应包含 6 个板块");
  assert.ok(Array.isArray(hkData.indices), "港股指数应为数组");
  assert.ok(Array.isArray(hkData.leaders), "港股龙头资产应为数组");
  assert.ok(Array.isArray(usData.indices), "美股指数应为数组");
  assert.ok(Array.isArray(usData.mag7), "美股七巨头应为数组");
  assert.ok(Array.isArray(fundData.popularEtfs), "热门 ETF 应为数组");

  // 3. 模拟国际股指（英/德/法/日/韩/台）与白银/美元指数解析契约
  setCustomHttpExecutor(async (req) => {
    if (req.url.includes("qt.gtimg.cn")) {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: Buffer.from('v_s_usDJI="200~道琼斯~.DJI~49975.88~-42.82~-0.09~0~0~";', "utf8"),
      };
    }
    const sinaBody = [
      'var hq_str_b_UKX="英国富时100,10433.66,-33.41,-0.32";',
      'var hq_str_b_DAX="德国DAX,24735.92,-281.89,-1.13";',
      'var hq_str_b_CAC="法国CAC40,8000.43,-40.06,-0.50";',
      'var hq_str_b_NKY="日经225,57011.40,-1633.23,-2.78";',
      'var hq_str_b_KOSPI="韩国KOSPI,4697.51,-308.52,-6.16";',
      'var hq_str_b_TWSE="台湾加权,25580.32,-443.53,-1.70";',
      'var hq_str_hf_GC="3548.07,,,,,,,3591.10";',
      'var hq_str_hf_SI="39.874,,,,,,,41.252";',
      'var hq_str_hf_CL="83.54,,,,,,,82.05";',
      'var hq_str_hf_OIL="86.12,,,,,,,85.00";',
      'var hq_str_fx_susdcnh="01:45:00,6.67,,,6.67,,,6.668,6.67";',
      'var hq_str_DINIW="01:45:08,103.6295,103.6295,103.8250,5314,103.8333,104.1019,103.5705,103.6295,美元指数,2026-11-26";',
      'var hq_str_fx_seurusd="01:45:00,1.0523,,,1.0510,,,1.0520,1.0523";',
      'var hq_str_fx_sgbpusd="01:45:00,1.2680,,,1.2650,,,1.2675,1.2680";',
      'var hq_str_fx_susdjpy="01:45:00,150.25,,,150.80,,,150.20,150.25";',
      'var hq_str_fx_saudusd="01:45:00,0.6512,,,0.6500,,,0.6510,0.6512";',
      'var hq_str_fx_seurcnh="01:45:00,7.0180,,,7.0100,,,7.0170,7.0180";',
      'var hq_str_fx_shkdcnh="01:45:00,0.8565,,,0.8560,,,0.8564,0.8565";',
    ].join("\n");
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: Buffer.from(sinaBody, "utf8"),
    };
  });
  try {
    const mocked = await panorama.fetchGlobalPanorama();
    assert.strictEqual(mocked.indices.length, 7, "应聚合腾讯与英/德/法/日/韩/台 6 大国际股指");
    assert.ok(mocked.indices.some((i) => i.symbol === "UKX" && i.name === "英国富时100"));
    assert.ok(mocked.indices.some((i) => i.symbol === "NKY" && i.name === "日经225"));
    assert.ok(mocked.indices.some((i) => i.symbol === "KOSPI" && i.name === "韩国KOSPI"));
    assert.ok(mocked.indices.some((i) => i.symbol === "TWSE" && i.name === "台湾加权"));
    assert.strictEqual(mocked.commodities.length, 6, "应包含黄金、白银、WTI原油、布伦特原油、离岸人民币、美元指数 6 项");
    assert.ok(mocked.commodities.some((c) => c.symbol === "SI" && c.price === 39.874));
    assert.ok(mocked.commodities.some((c) => c.symbol === "OIL" && c.price === 86.12));
    assert.ok(mocked.commodities.some((c) => c.symbol === "DXY" && c.price === 103.6295));
    assert.strictEqual(mocked.fxRates.length, 6, "应包含 6 组主要外汇汇率");
    assert.ok(mocked.fxRates.some((f) => f.symbol === "EURUSD" && f.price === 1.0523));
    assert.ok(mocked.fxRates.some((f) => f.symbol === "USDJPY" && f.price === 150.25));
    assert.strictEqual(mocked.marketStatuses.length, 6, "应包含 6 个全球市场开闭市状态");

    // 4. 港股扩容指数（HSCCI/VHSI）与龙头标的解析契约
    setCustomHttpExecutor(async () => ({
      status: 200,
      statusText: "OK",
      headers: {},
      data: Buffer.from(
        [
          'v_s_hkHSI="100~恒生指数~HSI~21966.01~-253.64~-1.14~0~0~~0";',
          'v_s_hkHSCCI="100~红筹指数~HSCCI~3673.56~-31.18~-0.84~0~0~~0";',
          'v_s_hkVHSI="100~恒指波幅指数~VHSI~24.13~0.61~2.59~0~0~~0";',
          'v_s_hk09618="100~JD-SW~09618~100.30~3.25~3.35~17115264~1737944109~~2699";',
          'v_s_hk01211="100~BYD~01211~57.95~-2.35~-3.90~34577312~2050253194~~5283";',
        ].join("\n"),
        "utf8"
      ),
    }));
    const hkMocked = await panorama.fetchHkPanorama();
    assert.strictEqual(hkMocked.indices.length, 3);
    assert.ok(hkMocked.indices.some((i) => i.symbol === "HSCCI"));
    assert.ok(hkMocked.indices.some((i) => i.symbol === "VHSI"));
    assert.strictEqual(hkMocked.leaders.length, 2);
    assert.ok(hkMocked.leaders.some((l) => l.id === "09618"));
    assert.ok(hkMocked.leaders.some((l) => l.id === "01211"));
    assert.strictEqual(hkMocked.topTurnover.length, 2);
    assert.strictEqual(hkMocked.topTurnover[0]?.symbol, "01211");

    // 5. 美股扩容指数（.NDX/.VIX）与核心权重龙头、基金 ETF 扩容解析契约
    setCustomHttpExecutor(async () => ({
      status: 200,
      statusText: "OK",
      headers: {},
      data: Buffer.from(
        [
          'v_s_usNDX="200~NDX100~.NDX~25745.87~-468.30~-1.79~0~0~~";',
          'v_s_usVIX="200~VIX~.VIX~21.67~0.00~0.00~0~0~~";',
          'v_s_usAVGO="200~Broadcom~AVGO.OQ~290.30~-10.78~-3.58~16460963~4711462129~13857.85~";',
        ].join("\n"),
        "utf8"
      ),
    }));
    const usMocked = await panorama.fetchUsPanorama();
    assert.ok(usMocked.indices.some((i) => i.symbol === ".NDX"));
    assert.ok(usMocked.indices.some((i) => i.symbol === ".VIX"));
    assert.ok(usMocked.mag7.some((m) => m.id === "AVGO"));

    setCustomHttpExecutor(async () => ({
      status: 200,
      statusText: "OK",
      headers: {},
      data: Buffer.from(
        [
          'v_s_sh510500="1~ZZ500ETF~510500~5.922~-0.204~-3.33~15825124~951088~~809.52~ETF~";',
          'v_s_sh513050="1~KWEBETF~513050~0.846~-0.003~-0.35~30483469~262377~~331.09~ETF~";',
        ].join("\n"),
        "utf8"
      ),
    }));
    const fundMocked = await panorama.fetchFundPanorama();
    assert.ok(fundMocked.popularEtfs.some((e) => e.id === "510500"));
    assert.ok(fundMocked.popularEtfs.some((e) => e.id === "513050"));
  } finally {
    setCustomHttpExecutor(undefined);
  }
});

void test("行情中心脱敏与老板键联动契约测试", async () => {
  const { MarketPanoramaWebviewPanel } = await import("../src/ui/panoramaWebview.ts");
  // 静态 closeIfVisible 方法安全存在且空调用不抛异常
  assert.strictEqual(typeof MarketPanoramaWebviewPanel.closeIfVisible, "function");
  assert.doesNotThrow(() => {
    MarketPanoramaWebviewPanel.closeIfVisible();
  });

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const statusBarCode = fs.readFileSync(path.join(repoRoot, "src", "ui", "statusBar.ts"), "utf-8");

  assert.ok(
    statusBarCode.includes("MarketPanoramaWebviewPanel.closeIfVisible()"),
    "statusBar.toggleBossKey 必须在激活专注模式时联动关闭行情中心面板"
  );
});

void test("行情中心加密货币 24h 领涨/领跌榜契约测试", async () => {
  const panorama = await import("../src/services/panoramaService.ts");
  const cryptoData = await panorama.fetchCryptoPanorama();

  assert.ok(Array.isArray(cryptoData.topGainers), "topGainers 必须为数组");
  assert.ok(Array.isArray(cryptoData.topLosers), "topLosers 必须为数组");
  assert.ok(Array.isArray(cryptoData.topVolume), "topVolume 必须为数组");
  assert.ok(cryptoData.topGainers.length <= 5, "领涨榜最多展示前 5 名");
  assert.ok(cryptoData.topLosers.length <= 5, "领跌榜最多展示前 5 名");
  assert.ok(cryptoData.topVolume.length <= 8, "成交额榜最多展示前 8 名");

  for (const item of cryptoData.topGainers) {
    assert.strictEqual(typeof item.name, "string");
    assert.strictEqual(typeof item.price, "number");
    assert.strictEqual(typeof item.change, "number");
    assert.strictEqual(typeof item.volume, "number");
  }
});

void test("migrateLegacyBinanceGroup - 老用户 Binance 分组平滑迁移至加密货币契约", async () => {
  assert.strictEqual(SECTION_DEFAULT_GROUP_NAMES.binance, "加密货币", "默认板块分组名必须为 加密货币");
  const vscode = await import("vscode");
  const cfg = vscode.workspace.getConfiguration("marketlens");
  const origWatchlist = cfg.get("watchlist");

  const storage = new Map<string, any>();
  const mockContext: any = {
    globalState: {
      get: (k: string) => storage.get(k),
      update: async (k: string, v: any) => { storage.set(k, v); },
    },
  };

  try {
    // 1. 老用户含有 Binance 分组 -> 自动重命名为 加密货币
    await cfg.update("watchlist", {
      "A股": [{ symbol: "sh600519", name: "茅台" }],
      "Binance": [
        { symbol: "BTCUSDT", name: "BTC" },
        { symbol: "safetrade:prlusdt", name: "PRL" },
      ],
      "Alpha": [{ symbol: "0x123", name: "Token" }],
    }, vscode.ConfigurationTarget.Global);

    const migrated = await migrateLegacyBinanceGroup(mockContext);
    assert.strictEqual(migrated, true, "存在 Binance 且不存在 加密货币 时必须执行迁移");
    assert.strictEqual(storage.get(MIGRATION_BINANCE_GROUP_KEY), true, "迁移后必须锁定 globalState 标记");

    const updated = cfg.get("watchlist") as any;
    assert.ok(updated["加密货币"], "必须生成 加密货币 分组");
    assert.strictEqual(updated["Binance"], undefined, "旧的 Binance 分组必须被安全替换");
    assert.strictEqual(updated["加密货币"].length, 2);
    assert.strictEqual(updated["加密货币"][0].symbol, "BTCUSDT");
    assert.strictEqual(updated["加密货币"][1].symbol, "safetrade:prlusdt");
    assert.strictEqual(updated["A股"].length, 1);
    assert.strictEqual(updated["Alpha"].length, 1);

    // 2. 幂等性：后续再次激活绝不重复执行
    const secondRun = await migrateLegacyBinanceGroup(mockContext);
    assert.strictEqual(secondRun, false, "标记存在时必须直接短路跳过");

    // 3. 用户未来主动改回 Binance 或自定义名称，迁移标记已锁死，绝不覆盖用户自主选择
    await cfg.update("watchlist", {
      "Binance": [{ symbol: "BTCUSDT" }],
    }, vscode.ConfigurationTarget.Global);
    const thirdRun = await migrateLegacyBinanceGroup(mockContext);
    assert.strictEqual(thirdRun, false);
    const thirdCheck = cfg.get("watchlist") as any;
    assert.ok(thirdCheck["Binance"], "未来用户自主改回 Binance 绝不受干预");

    // 4. 回归测试：即使 VS Code cfg.get("watchlist") 深度合并了 package.json 默认的 "加密货币"，
    //    只要 inspect().globalValue 中只有 "Binance"，仍必须执行迁移（v2 key）
    const origGetConfig = vscode.workspace.getConfiguration;
    const fakeGlobal: Record<string, any> = {
      "Binance": [{ symbol: "BTCUSDT", name: "BTC" }],
      "美股": [{ symbol: "usAAPL", name: "苹果" }],
    };
    let updatedPayload: Record<string, any> | undefined;
    (vscode.workspace as any).getConfiguration = () => ({
      get: (k: string) => (k === "watchlist" ? { ...fakeGlobal, "加密货币": [{ symbol: "ETHUSDT" }] } : undefined),
      inspect: (k: string) => (k === "watchlist" ? { key: "marketlens.watchlist", globalValue: fakeGlobal } : undefined),
      update: async (_k: string, val: any) => { updatedPayload = val; },
    });
    try {
      const freshStorage = new Map<string, any>();
      const freshContext: any = {
        globalState: {
          get: (k: string) => freshStorage.get(k),
          update: async (k: string, v: any) => { freshStorage.set(k, v); },
        },
      };
      const mergedMigrated = await migrateLegacyBinanceGroup(freshContext);
      assert.strictEqual(mergedMigrated, true, "cfg.get 合并默认值时仍必须以 inspect().globalValue 为准完成迁移");
      assert.ok(updatedPayload && updatedPayload["加密货币"], "迁移写入必须包含 加密货币");
      assert.strictEqual(updatedPayload?.["Binance"], undefined, "迁移写入必须移除旧 Binance 键");
    } finally {
      (vscode.workspace as any).getConfiguration = origGetConfig;
    }
  } finally {
    await cfg.update("watchlist", origWatchlist, vscode.ConfigurationTarget.Global);
  }
});

void test("migrateLegacyColorScheme - 老用户未显式配置时保留绿涨红跌，新用户默认红涨绿跌", async () => {
  const vscode = await import("vscode");
  const origGetConfig = vscode.workspace.getConfiguration;

  const makeMockContext = (initialState: Record<string, any> = {}) => {
    const storage = new Map<string, any>(Object.entries(initialState));
    return {
      storage,
      context: {
        globalState: {
          get: (k: string) => storage.get(k),
          update: async (k: string, v: any) => { storage.set(k, v); },
        },
      } as any,
    };
  };

  try {
    // 1. 全新安装用户：无任何历史状态且未配置 colorScheme -> 不写盘，使用新默认 redUpGreenDown
    let writtenColorScheme: string | undefined;
    (vscode.workspace as any).getConfiguration = () => ({
      inspect: () => ({ key: "marketlens.colorScheme", globalValue: undefined }),
      update: async (k: string, v: any) => { if (k === "colorScheme") writtenColorScheme = v; },
    });
    const fresh = makeMockContext();
    const freshMigrated = await migrateLegacyColorScheme(fresh.context);
    assert.strictEqual(freshMigrated, false, "全新安装用户不应写入 greenUpRedDown");
    assert.strictEqual(writtenColorScheme, undefined);
    assert.strictEqual(fresh.storage.get(MIGRATION_COLOR_SCHEME_KEY), true, "迁移完成后必须写入一次性标记");

    // 2. 老用户（有历史行情缓存）且从未显式设置 colorScheme -> 自动写入 greenUpRedDown 保留原习惯
    writtenColorScheme = undefined;
    const legacy = makeMockContext({ "marketlens.quoteCache.v1": { sh600519: {} } });
    const legacyMigrated = await migrateLegacyColorScheme(legacy.context);
    assert.strictEqual(legacyMigrated, true, "老用户未显式配置 colorScheme 时必须保留绿涨红跌");
    assert.strictEqual(writtenColorScheme, "greenUpRedDown");
    assert.strictEqual(legacy.storage.get(MIGRATION_COLOR_SCHEME_KEY), true);

    // 3. 幂等性：已有迁移标记时再次调用直接跳过
    writtenColorScheme = undefined;
    const secondRun = await migrateLegacyColorScheme(legacy.context);
    assert.strictEqual(secondRun, false);
    assert.strictEqual(writtenColorScheme, undefined);

    // 4. 老用户已显式配置 colorScheme（如 redUpGreenDown）-> 绝不覆盖
    writtenColorScheme = undefined;
    (vscode.workspace as any).getConfiguration = () => ({
      inspect: (k: string) => (k === "colorScheme" ? { key: "marketlens.colorScheme", globalValue: "redUpGreenDown" } : undefined),
      update: async (k: string, v: any) => { if (k === "colorScheme") writtenColorScheme = v; },
    });
    const explicitLegacy = makeMockContext({ "marketlens.quoteCache.v1": { sh600519: {} } });
    const explicitMigrated = await migrateLegacyColorScheme(explicitLegacy.context);
    assert.strictEqual(explicitMigrated, false, "已显式配置 colorScheme 的老用户绝不覆盖");
    assert.strictEqual(writtenColorScheme, undefined);
  } finally {
    (vscode.workspace as any).getConfiguration = origGetConfig;
  }
});

// ── formatAmount: 市值分级格式化（万亿/亿/万/整数 + 负数） ──────────────────────

void test("formatAmount - 万亿 / 亿 / 万 / 整数四个量级分级", () => {
  assert.strictEqual(formatAmount(1_234_567_890_000), "1.23万亿", ">= 1e12 应走万亿级");
  assert.strictEqual(formatAmount(-2_500_000_000_000), "-2.50万亿", "负数万亿级必须带符号");
  assert.strictEqual(formatAmount(35_000_000_000), "350.0亿", ">= 1e8 应走亿级");
  assert.strictEqual(formatAmount(50_000_000), "5000万", ">= 1e4 应走万级（整数精度）");
  assert.strictEqual(formatAmount(15_000), "2万", "恰在万级边界的四舍五入");
  assert.strictEqual(formatAmount(500), "500", "< 1e4 应返回整数");
  assert.strictEqual(formatAmount(0), "0", "零值必须返回 0");
  assert.strictEqual(formatAmount(-1500), "-1500", "负数小数级必须带符号");
});
