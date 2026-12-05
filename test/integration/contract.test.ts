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
  const schema = JSON.parse(readUtf8("test/contracts/webview-messages.json")) as { commands: string[] };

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
});
