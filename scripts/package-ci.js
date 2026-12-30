#!/usr/bin/env node
// @ts-check
/**
 * scripts/package-ci.js
 * CI 打包链路：与发版一致的 CHANGELOG 3 版切片 → vsce 打包（极简占位 README）→ check-vsix → 还原。
 *
 * 用 try/finally 保证切片后的 CHANGELOG 一定还原（即使 vsce / 内容门禁失败），
 * 不依赖 npm postpackage 钩子（失败时不会执行），因此也不要求工作区 CHANGELOG 已提交。
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { sliceChangelog } = require("./prepare-release-changelog.js");

const rootDir = path.resolve(__dirname, "..");
const changelogPath = path.join(rootDir, "CHANGELOG.md");
const backupPath = path.join(rootDir, ".CHANGELOG.full.bak");
const vsceBin = path.join(rootDir, "node_modules", "@vscode", "vsce", "vsce");
const checkScript = path.join(rootDir, "scripts", "check-vsix.js");

function main() {
  // 上次异常遗留的备份先还原，避免在截断版基础上再次切片
  if (fs.existsSync(backupPath)) {
    fs.copyFileSync(backupPath, changelogPath);
    fs.unlinkSync(backupPath);
  }
  const original = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : undefined;

  let exitError = null;
  try {
    if (original !== undefined) {
      sliceChangelog(3, { skipCommittedCheck: true });
    }
    execFileSync(
      process.execPath,
      [vsceBin, "package", "--allow-missing-repository", "--no-dependencies", "--readme-path", "README.pkg.md"],
      { cwd: rootDir, stdio: "inherit" }
    );
    execFileSync(process.execPath, [checkScript], { cwd: rootDir, stdio: "inherit" });
  } catch (err) {
    exitError = err;
  } finally {
    // 无论成功失败都还原原始 CHANGELOG（优先用备份文件，其次内存快照）
    try {
      if (fs.existsSync(backupPath)) {
        fs.copyFileSync(backupPath, changelogPath);
        fs.unlinkSync(backupPath);
      } else if (original !== undefined) {
        fs.writeFileSync(changelogPath, original, "utf8");
      }
    } catch (restoreErr) {
      console.error("[MarketLens] ❌ 还原 CHANGELOG.md 失败：", restoreErr);
      if (!exitError) exitError = restoreErr;
    }
  }
  if (exitError) {
    console.error("[MarketLens] ❌ package:ci 失败：", exitError.message || exitError);
    process.exit(1);
  }
}

main();
