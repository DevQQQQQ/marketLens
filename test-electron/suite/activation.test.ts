// test-electron/suite/activation.test.ts
// 最小真实宿主冒烟：扩展能在官方 VS Code 中激活，核心命令注册，刷新命令可执行。
// 刻意保持离线友好：不依赖真实行情返回成功，只断言「激活 + 命令存在 + 调用不抛」。
import * as assert from "assert";
import * as vscode from "vscode";

const EXTENSION_ID = "devqqqqq.marketlens";

/** 等待扩展激活（onStartupFinished 触发），带超时保护。 */
async function ensureActivated(): Promise<vscode.Extension<unknown>> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext, `extension ${EXTENSION_ID} should be installed`);

  if (!ext.isActive) {
    await ext.activate();
  }
  assert.ok(ext.isActive, "extension should be active after activate()");
  return ext;
}

suite("MarketLens electron smoke", () => {
  test("extension is present and activates in real host", async () => {
    const ext = await ensureActivated();
    // activate() 返回 Promise<void>，exports 为 undefined 属正常；只验证激活状态。
    assert.strictEqual(ext.isActive, true);
  });

  test("core commands are registered after activation", async () => {
    await ensureActivated();
    const all = await vscode.commands.getCommands(/* filterInternal */ true);
    const required = [
      "marketlens.refresh",
      "marketlens.openSettings",
      "marketlens.showMarketPanorama",
      "marketlens.addItem",
      "marketlens.toggleBossKey",
      "marketlens.toggleMask",
    ];
    for (const cmd of required) {
      assert.ok(all.includes(cmd), `command ${cmd} should be registered`);
    }
  });

  test("manual refresh command executes without throwing", async () => {
    await ensureActivated();
    // 不等待真实网络成功——CI 无网络或目标行情站不可达时命令内部会自己 catch 并记日志。
    // 冒烟只断言「命令可被调度执行」，executeCommand 本身不因内部网络失败而 reject。
    await vscode.commands.executeCommand("marketlens.refresh");
    assert.ok(true, "refresh command dispatched");
  });

  test("tree views are contributed and visible in container", async () => {
    await ensureActivated();
    // 触发容器可见，确保 TreeView 创建路径无宿主差异导致的崩溃。
    await vscode.commands.executeCommand("workbench.view.extension.marketlens-container");
    assert.ok(true, "watchlist container opened");
  });
});
