// test-electron/suite/index.ts
// Mocha 套件入口（运行在扩展宿主内）。仅做最小冒烟：激活 → 命令注册 → 刷新 → 打开容器。
// 与 test/ 下的 mock 单元测试完全隔离，不共享任何 mock。
import * as path from "path";
import * as fs from "fs";
import Mocha from "mocha";

export function run(): Promise<void> {
  const mocha = new Mocha({
    ui: "tdd",
    color: true,
    timeout: 60_000, // 真实宿主激活 + 首次网络刷新可能较慢
  });

  // 用 fs 直接列目录，避免引入 glob 依赖（项目保持零运行时依赖原则延伸到测试工具链）。
  const testsRoot = __dirname;
  const files = fs
    .readdirSync(testsRoot)
    .filter((f) => f.endsWith(".test.js"));

  for (const f of files) {
    mocha.addFile(path.join(testsRoot, f));
  }

  return new Promise((resolve, reject) => {
    mocha.run((failures) => {
      if (failures > 0) {
        reject(new Error(`${failures} electron smoke test(s) failed.`));
      } else {
        resolve();
      }
    });
  });
}
