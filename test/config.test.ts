// test/config.test.ts
import assert from "node:assert";
import test from "node:test";
import {
  MARKET_SECTIONS,
  applyProxyToAllSections,
  applyStatusBarToAllSections,
  recomputeStatusBarEnabled,
  affectsNetworkConfig,
} from "../src/utils/config.ts";
import {
  MARKET_CLOSING_SECTIONS,
  MARKET_24H_SECTIONS,
  isMarket24hSection,
} from "../src/types/index.ts";

void test("config - MARKET_SECTIONS 覆盖全量子市场", () => {
  assert.deepStrictEqual(MARKET_SECTIONS, ["fund", "aShare", "hkStock", "usStock", "binance", "alpha"]);
});

void test("config - 7×24 板块子集由 MARKET_SECTIONS 与 MARKET_CLOSING_SECTIONS 派生，无手写副本", () => {
  assert.deepStrictEqual(
    [...MARKET_24H_SECTIONS],
    ["binance", "alpha"],
    "7×24 子集必须等于休市子集在全部板块中的补集"
  );
  for (const section of MARKET_SECTIONS) {
    const isClosing = (MARKET_CLOSING_SECTIONS as readonly string[]).includes(section);
    assert.strictEqual(
      isMarket24hSection(section),
      !isClosing,
      `${section} 的 7×24 判定必须与休市子集互补`
    );
  }
  assert.strictEqual(isMarket24hSection(undefined), false);
});

void test("config - applyProxyToAllSections 全量覆盖所有板块（含 fund 修复回归）", () => {
  const dummyConfig: any = {
    proxyPort: 10808,
    proxyUrl: "http://127.0.0.1:10808",
    fund: {},
    aShare: {},
    hkStock: {},
    usStock: {},
    binance: {},
    alpha: {},
  };

  applyProxyToAllSections(dummyConfig, "http://127.0.0.1:7890", 7890);
  assert.strictEqual(dummyConfig.proxyPort, 7890);
  assert.strictEqual(dummyConfig.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(dummyConfig.fund.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(dummyConfig.aShare.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(dummyConfig.hkStock.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(dummyConfig.usStock.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(dummyConfig.binance.proxyUrl, "http://127.0.0.1:7890");
  assert.strictEqual(dummyConfig.alpha.proxyUrl, "http://127.0.0.1:7890");
});

void test("config - applyStatusBarToAllSections 全量覆盖所有板块（含 fund 修复回归）", () => {
  const dummyConfig: any = {
    statusBar: { enabled: true },
    fund: { statusBar: true },
    aShare: { statusBar: true },
    hkStock: { statusBar: true },
    usStock: { statusBar: true },
    binance: { statusBar: true },
    alpha: { statusBar: true },
  };

  applyStatusBarToAllSections(dummyConfig, false);
  assert.strictEqual(dummyConfig.statusBar.enabled, false);
  assert.strictEqual(dummyConfig.fund.statusBar, false);
  assert.strictEqual(dummyConfig.aShare.statusBar, false);
  assert.strictEqual(dummyConfig.hkStock.statusBar, false);
  assert.strictEqual(dummyConfig.usStock.statusBar, false);
  assert.strictEqual(dummyConfig.binance.statusBar, false);
  assert.strictEqual(dummyConfig.alpha.statusBar, false);
});

void test("config - recomputeStatusBarEnabled 聚合判定（含 fund 修复回归）", () => {
  const dummyConfig: any = {
    statusBar: { enabled: false },
    fund: { statusBar: false },
    aShare: { statusBar: false },
    hkStock: { statusBar: false },
    usStock: { statusBar: false },
    binance: { statusBar: false },
    alpha: { statusBar: false },
  };

  assert.strictEqual(recomputeStatusBarEnabled(dummyConfig), false);
  assert.strictEqual(dummyConfig.statusBar.enabled, false);

  // 仅激活 fund 时，状态栏应自动聚合判定为 true
  dummyConfig.fund.statusBar = true;
  assert.strictEqual(recomputeStatusBarEnabled(dummyConfig), true);
  assert.strictEqual(dummyConfig.statusBar.enabled, true);
});

void test("R2026-12-P2-1 recomputeStatusBarEnabled 必须使用与 readConfig 同源的一票否决谓词", () => {
  const dummyConfig: any = {
    statusBar: { enabled: false },
    fund: { statusBar: true },
    aShare: { statusBar: true },
    hkStock: { statusBar: true },
    usStock: { statusBar: true },
    binance: { statusBar: true },
    alpha: { statusBar: true },
  };

  // 显式关闭总控时，即便 6 个板块全开，内存镜像也不得被板块写入抬回 true，
  // 否则 50ms 防抖窗口内 scheduler.updateStatusBar(config) 会让状态栏闪现真实行情。
  assert.strictEqual(recomputeStatusBarEnabled(dummyConfig, false), false);
  assert.strictEqual(dummyConfig.statusBar.enabled, false);

  // 用户主动开启板块（不传显式值 = 按聚合判定）仍可恢复轮播。
  assert.strictEqual(recomputeStatusBarEnabled(dummyConfig, undefined), true);
  assert.strictEqual(dummyConfig.statusBar.enabled, true);

  // 显式 true 但所有板块都关，状态栏仍必须关闭。
  for (const sec of MARKET_SECTIONS) dummyConfig[sec].statusBar = false;
  assert.strictEqual(recomputeStatusBarEnabled(dummyConfig, true), false);
  assert.strictEqual(dummyConfig.statusBar.enabled, false);
});

void test("config - affectsNetworkConfig 判定敏感配置变动（含 fund 修复回归）", () => {
  function makeMockEvent(changedKeys: string[]) {
    return {
      affectsConfiguration: (key: string) => changedKeys.some((k) => k === key || k.startsWith(key + ".")),
    };
  }

  // 全局网络配置
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.proxyPort"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.proxyUrl"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.autoRefresh"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.refreshInterval"])), true);

  // 基金板块敏感配置（关键 Bug 守卫）
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.fund.enabled"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.fund.networkMode"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.fund.proxyUrl"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.fund.stopOnMarketClosed"])), true);

  // 其他板块
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.aShare.enabled"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.binance.networkMode"])), true);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.alpha.proxyUrl"])), true);

  // 纯 UI 配置不应触发 affectsNetwork
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.maskMode"])), false);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.colorNeutral"])), false);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.colorScheme"])), false);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["marketlens.statusBar.enabled"])), false);
  assert.strictEqual(affectsNetworkConfig(makeMockEvent(["otherExtension.someSetting"])), false);
});
