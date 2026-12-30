// test-electron/runTest.ts
// 真实宿主冒烟测试入口：在官方 VS Code (Electron) 里加载本扩展并执行 Mocha 套件。
// 该脚本运行在普通 Node 进程（非扩展宿主），负责下载/定位 VS Code 并拉起测试。
import * as path from "path";
import { runTests } from "@vscode/test-electron";

// 防御：当本脚本由 Electron 外壳（DeepSeek Harness 等基于 Electron 的宿主）通过
// `ELECTRON_RUN_AS_NODE=1` 拉起时，该变量会泄漏进子进程，导致 VS Code Code.exe 被
// 强制以纯 Node 模式运行，把所有 CLI 参数（--disable-extensions 等）当成 Node 选项报
// "bad option" 后以 code 9 退出。必须在 spawn 之前从环境中抹掉。
delete process.env.ELECTRON_RUN_AS_NODE;

async function main(): Promise<void> {
  try {
    // 扩展开发根目录（仓库根）。extensionTestsPath 指向编译后的套件入口。
    const extensionDevelopmentPath = path.resolve(__dirname, "../../");
    const extensionTestsPath = path.resolve(__dirname, "./suite/index.js");

    // 版本由环境变量 TEST_VSCODE_VERSION 控制：
    //   缺省（本地）→ stable（最新稳定），保持原有行为；
    //   CI 矩阵 → 同时跑 "stable" 与最低承诺版（engines.vscode ^1.85.0 的 1.85.0），
    //   避免"只在最新版冒烟、最低承诺版从未被真实宿主加载"的测试盲区。
    const version = process.env.TEST_VSCODE_VERSION ?? "stable";

    await runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      version,
      // 无头 CI 下禁止 VS Code 联网同步/遥测等干扰；--disable-extensions 避免第三方扩展污染激活断言。
      launchArgs: ["--disable-extensions", "--disable-telemetry", "--no-sandbox"],
    });
  } catch (err) {
    console.error("Failed to run electron smoke tests:", err);
    process.exit(1);
  }
}

void main();
