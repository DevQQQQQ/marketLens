// test/integration/contract.test.ts
// Webview 消息协议契约：把前端发包、后端处理与契约文件做三向比对。
// 任一侧改了 command 名而另一侧没跟上，或契约文件遗漏/多出孤儿 command，均立即判红。
import assert from "node:assert";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

void test("contract - 设置页 Webview 消息 command 三向一致（前端发包 / 后端处理 / 契约文件）", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const readUtf8 = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const schema = JSON.parse(readUtf8("test/contracts/webview-messages.json")) as {
    commands: string[];
    backendCommands: string[];
  };

  const html = readUtf8("src/ui/settingsHtml.ts");
  const view = readUtf8("src/ui/settingsWebview.ts");

  // 前端：postCmd('xxx') 包装调用 + 直接 postMessage({ command: 'xxx' }) 调用
  const front = new Set<string>();
  for (const m of html.matchAll(/postCmd\(['"]([A-Za-z]+)['"]/g)) {
    front.add(m[1]);
  }
  for (const m of html.matchAll(/postMessage\(\{\s*command:\s*['"]([A-Za-z]+)['"]/g)) {
    front.add(m[1]);
  }

  // 后端：switch (msg.command) 下的 case "xxx" 分支
  const back = new Set<string>();
  for (const m of view.matchAll(/case\s+"([A-Za-z]+)"\s*:/g)) {
    back.add(m[1]);
  }

  assert.ok(front.size > 0, "必须能从前端源码提取到 command，否则契约守卫形同虚设");
  assert.ok(back.size > 0, "必须能从后端源码提取到 command，否则契约守卫形同虚设");

  const contract = new Set(schema.commands);

  for (const cmd of front) {
    assert.ok(contract.has(cmd), `前端发包 command "${cmd}" 未登记到契约文件`);
  }
  for (const cmd of back) {
    assert.ok(contract.has(cmd), `后端处理 command "${cmd}" 未登记到契约文件`);
  }
  for (const cmd of front) {
    assert.ok(back.has(cmd), `前端发包 command "${cmd}" 在后端没有处理分支（点了没反应）`);
  }
  for (const cmd of contract) {
    assert.ok(front.has(cmd) || back.has(cmd), `契约 command "${cmd}" 前后端均未使用（孤儿契约）`);
  }

  // ── 反向通道（R2026-12-P3-12）：后端主动下发 → 前端接收 ──────────────────
  // 后端 postMessage({ command: 'xxx' })（可跨行）；前端 msg.command === 'xxx'。
  // 任一侧改名/删除，另一方不感知、契约测试不红，故此处做双向比对。
  const backendContract = new Set(schema.backendCommands);

  const backendSend = new Set<string>();
  for (const m of view.matchAll(/postMessage\([\s\S]*?command:\s*["']([A-Za-z]+)["']/g)) {
    backendSend.add(m[1]);
  }
  const frontHandle = new Set<string>();
  for (const m of html.matchAll(/msg\.command\s*===\s*['"]([A-Za-z]+)['"]/g)) {
    frontHandle.add(m[1]);
  }

  assert.ok(backendSend.size > 0, "必须能从后端源码提取到下发 command，否则反向契约守卫形同虚设");

  for (const cmd of backendSend) {
    assert.ok(backendContract.has(cmd), `后端下发 command "${cmd}" 未登记到契约 backendCommands`);
  }
  for (const cmd of frontHandle) {
    assert.ok(backendContract.has(cmd), `前端接收 command "${cmd}" 未登记到契约 backendCommands`);
  }
  for (const cmd of backendSend) {
    assert.ok(frontHandle.has(cmd), `后端下发 command "${cmd}" 前端无接收分支（改了没生效）`);
  }
  for (const cmd of backendContract) {
    assert.ok(backendSend.has(cmd) || frontHandle.has(cmd), `契约 backendCommand "${cmd}" 双端均未使用（孤儿契约）`);
  }
});

void test("contract - 命令 ID 三向一致（package.json 声明 / registerCommand 注册 / 菜单与快捷键引用）", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const readUtf8 = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const pkg = JSON.parse(readUtf8("package.json")) as {
    contributes: {
      commands: { command: string }[];
      menus?: Record<string, { command?: string }[]>;
      keybindings?: { command: string }[];
    };
  };

  const contributed = new Set(pkg.contributes.commands.map((c) => c.command));
  assert.ok(contributed.size > 0, "必须能从 package.json 提取到命令声明");

  const registered = new Set<string>();
  for (const m of readUtf8("src/commands/index.ts").matchAll(/registerCommand\(\s*["']([^"']+)["']/g)) {
    registered.add(m[1]);
  }
  assert.ok(registered.size > 0, "必须能从 registerCommands 提取到注册的命令");

  for (const id of contributed) {
    assert.ok(registered.has(id), `package.json 声明了 ${id}，但 registerCommands 未注册（命令面板/菜单点击将静默无响应）`);
  }
  for (const id of registered) {
    assert.ok(contributed.has(id), `registerCommands 注册了 ${id}，但 package.json 未声明（用户无法在命令面板找到）`);
  }

  for (const [menu, items] of Object.entries(pkg.contributes.menus ?? {})) {
    for (const item of items) {
      if (item.command) {
        assert.ok(contributed.has(item.command), `菜单 ${menu} 引用了未声明的命令 ${item.command}`);
      }
    }
  }
  for (const kb of pkg.contributes.keybindings ?? []) {
    assert.ok(contributed.has(kb.command), `快捷键 ${kb.command} 引用了未声明的命令`);
  }
});
