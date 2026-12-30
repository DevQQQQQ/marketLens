// @ts-check
/**
 * scripts/prepare-release-changelog.js
 * 打包发布优化脚本：仅截取最近 3 个正式版本的更新日志打包进 .vsix，
 * 避免膨胀至 80KB+ 的历史旧账拖慢安装包体积。
 * 
 * 用法：
 *   node scripts/prepare-release-changelog.js           # 切片并生成轻量 CHANGELOG.md（备份原文件）
 *   node scripts/prepare-release-changelog.js --restore # 恢复原有的全量 CHANGELOG.md
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const changelogPath = path.join(rootDir, 'CHANGELOG.md');
const backupPath = path.join(rootDir, '.CHANGELOG.full.bak');

const isRestore = process.argv.includes('--restore');

function restoreChangelog() {
  if (fs.existsSync(backupPath)) {
    fs.copyFileSync(backupPath, changelogPath);
    fs.unlinkSync(backupPath);
    console.log('[MarketLens] ✅ 已成功恢复全量 CHANGELOG.md');
  } else {
    console.log('[MarketLens] ℹ 未发现全量备份文件，无需恢复。');
  }
}

/**
 * 切片会把工作区的 CHANGELOG.md 原地截断，而 postpackage 只在 vsce 成功时才会还原。
 * 若此时 CHANGELOG.md 本身还有未提交改动，打包失败后截断版就会和用户改动混在一起，
 * 极易被误提交且难以分辨，因此直接拒绝切片。
 */
function assertChangelogCommitted() {
  let status;
  try {
    status = execFileSync('git', ['status', '--porcelain', '--', 'CHANGELOG.md'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (_) {
    console.warn('[MarketLens] ⚠ 无法通过 git 校验 CHANGELOG.md 状态（非 git 仓库或 git 不可用），继续切片。');
    return;
  }

  if (status.trim().length > 0) {
    console.error(
      '[MarketLens] ❌ CHANGELOG.md 存在未提交改动，拒绝切片。\n' +
      '请先提交或还原 CHANGELOG.md；若这是上次打包失败留下的截断版，执行 npm run package:restore 还原全量日志。'
    );
    process.exit(1);
  }
}

function sliceChangelog(keepVersionCount = 3, options = {}) {
  if (!fs.existsSync(changelogPath)) {
    console.warn('[MarketLens] ⚠ 未找到 CHANGELOG.md，跳过切片。');
    return;
  }

  // 若已存在备份，先还原确保基于全量切片
  if (fs.existsSync(backupPath)) {
    restoreChangelog();
  }

  if (!options.skipCommittedCheck) {
    assertChangelogCommitted();
  }

  const content = fs.readFileSync(changelogPath, 'utf8');

  // 1. 备份全量文件
  fs.writeFileSync(backupPath, content, 'utf8');

  // 2. 正则查找版本标题段落：形如 `## [x.y.z]` 或 `## [Unreleased]`
  // 注意：不要把 `## [Unreleased]` 算作消耗 keepVersionCount 的版本
  const lines = content.split('\n');
  const slicedLines = [];
  let versionCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^##\s+\[([0-9A-Za-z_.-]+)\]/);

    if (match) {
      const verName = match[1];
      if (verName.toLowerCase() !== 'unreleased') {
        versionCount++;
        if (versionCount > keepVersionCount) {
          break;
        }
      }
    }

    slicedLines.push(line);
  }

  // 3. 补充尾部友好的全量回溯说明
  // 仓库地址取自 package.json，避免把占位链接（https://github.com/）打进发布包
  let repoUrl = 'https://github.com/DevQQQQQ/MarketLens';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository && pkg.repository.url;
    if (typeof raw === 'string' && raw.startsWith('https://github.com/')) {
      repoUrl = raw.replace(/\.git$/, '').replace(/\/$/, '');
    }
  } catch (_) {}

  slicedLines.push(
    '',
    '---',
    '',
    `> 💡 **更早历史版本更新日志**：为保持 VS Code 扩展安装包极致轻量，安装包内置文档仅收录最近 3 个版本的更新详情。若需查阅项目完整历史变更，请移步 [GitHub Releases 页面](${repoUrl}/releases) 查阅。`,
    ''
  );

  const slicedContent = slicedLines.join('\n');
  fs.writeFileSync(changelogPath, slicedContent, 'utf8');

  const origSize = Buffer.byteLength(content, 'utf8');
  const newSize = Buffer.byteLength(slicedContent, 'utf8');
  console.log(
    `[MarketLens] 🚀 CHANGELOG.md 已按最近 ${keepVersionCount} 版切片：` +
    `${Math.round(origSize / 1024)} KB -> ${Math.round(newSize / 1024)} KB (立减 ${Math.round((origSize - newSize) / 1024)} KB)`
  );
}

if (require.main === module) {
  if (isRestore) {
    restoreChangelog();
  } else {
    sliceChangelog(3);
  }
}

module.exports = { sliceChangelog, restoreChangelog, assertChangelogCommitted };
