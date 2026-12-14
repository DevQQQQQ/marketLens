/**
 * MarketLens Version Synchronization Tool
 * 自动从 package.json 读取当前 version，并无损同步至：
 * 1. README.md & README.en.md 顶部的 Release Badge
 * 2. RELEASE.md 打包指南与命令行示例
 */

const fs = require('node:fs');
const path = require('node:path');

function syncVersion(rootDir = path.resolve(__dirname, '..'), cleanAll = false, dryRun = false) {
	const pkgPath = path.join(rootDir, 'package.json');
	if (!fs.existsSync(pkgPath)) {
		throw new Error(`package.json not found at ${pkgPath}`);
	}

	const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
	const version = pkg.version;
	if (!version) {
		throw new Error('version field missing in package.json');
	}

	const modifiedFiles = [];
	// 无法自动修复的漂移：脚本只能报告，不能改盘（缺 CHANGELOG 版本段、语言包键缺失/多余等）
	const unresolvedDrift = [];

	// 1. 同步 README.md & README.en.md 的 Release Badge
	const badgePattern = /https:\/\/img\.shields\.io\/badge\/Release-v[0-9A-Za-z_.-]+-blue\.svg/g;
	const targetBadgeUrl = `https://img.shields.io/badge/Release-v${version}-blue.svg`;

	const readmes = ['README.md', 'README.en.md'];
	for (const filename of readmes) {
		const filePath = path.join(rootDir, filename);
		if (fs.existsSync(filePath)) {
			const original = fs.readFileSync(filePath, 'utf8');
			const updated = original.replace(badgePattern, targetBadgeUrl);
			if (updated !== original) {
				if (!dryRun) {
					fs.writeFileSync(filePath, updated, 'utf8');
				}
				modifiedFiles.push(filename);
			}
		}
	}

	// 2. 同步 RELEASE.md 的 vsix 文件名与示例
	const releaseMdPath = path.join(rootDir, 'RELEASE.md');
	if (fs.existsSync(releaseMdPath)) {
		const original = fs.readFileSync(releaseMdPath, 'utf8');
		let updated = original.replace(/marketlens-[0-9.]+\.vsix/g, `marketlens-${version}.vsix`);
		updated = updated.replace(/git tag v[0-9.]+ && git push origin v[0-9.]+/g, `git tag v${version} && git push origin v${version}`);
		if (updated !== original) {
			if (!dryRun) {
				fs.writeFileSync(releaseMdPath, updated, 'utf8');
			}
			modifiedFiles.push('RELEASE.md');
		}
	}

	// 2.5 同步 site/marketlens.html 的版本标签（若文件存在）
	const siteHtmlPath = path.join(rootDir, 'site', 'marketlens.html');
	if (fs.existsSync(siteHtmlPath)) {
		const original = fs.readFileSync(siteHtmlPath, 'utf8');
		const tagPattern = /<span class="tag">v[0-9A-Za-z_.-]+<\/span>/g;
		const targetTag = `<span class="tag">v${version}</span>`;
		const updated = original.replace(tagPattern, targetTag);
		if (updated !== original) {
			if (!dryRun) {
				fs.writeFileSync(siteHtmlPath, updated, 'utf8');
			}
			modifiedFiles.push(path.join('site', 'marketlens.html'));
		}
	}

	// 3. 检查并同步 CHANGELOG.md（方式 A：将 [Unreleased] 转化为当前版本并留空新 Unreleased）
	const changelogPath = path.join(rootDir, 'CHANGELOG.md');
	if (fs.existsSync(changelogPath)) {
		const original = fs.readFileSync(changelogPath, 'utf8');
		const versionHeaderPattern = new RegExp(`^## \\[(?:v)?${version.replace(/\./g, '\\.')}\\]`, 'm');
		const hasCurrentVersion = versionHeaderPattern.test(original);

		if (!hasCurrentVersion) {
			const unreleasedPattern = /^## \[(?:Unreleased|unreleased)\]/m;
			if (unreleasedPattern.test(original)) {
				const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
				const replacement = `## [Unreleased]\n\n## [${version}] - ${today}`;
				const updated = original.replace(unreleasedPattern, replacement);
				if (updated !== original) {
					if (!dryRun) {
						fs.writeFileSync(changelogPath, updated, 'utf8');
					}
					modifiedFiles.push('CHANGELOG.md');
				}
			} else {
				unresolvedDrift.push(
					`CHANGELOG.md 缺少 ## [${version}] 段，且没有 [Unreleased] 段可供转化`
				);
			}
		}
	}

	// 3.5 只读校验 package.nls*.json 键集合（不自动补键，避免脚本猜译文）
	const unresolvedNls = checkNlsKeySets(rootDir);
	unresolvedDrift.push(...unresolvedNls);

	// 4. 自动扫描并清理 .vsix 安装包（cleanAll 为 true 时清空所有，否则只清空旧版本）
	const deletedVsix = cleanOldVsix(rootDir, version, cleanAll, dryRun);

	return {
		version,
		modifiedFiles,
		deletedVsix,
		unresolvedDrift
	};
}

/**
 * 只读校验语言包键集合：
 * - package.json 中出现的 %key% 占位符必须在 package.nls.json 里有对应键，否则 VS Code 会直接显示原始占位符
 * - 其他 package.nls.*.json 的键集合必须与基准文件完全一致，防止多语言漏译或残留过期键
 * 返回问题描述数组；没有任何语言包且 package.json 也不含占位符时返回空数组。
 */
function checkNlsKeySets(rootDir = path.resolve(__dirname, '..')) {
	const issues = [];
	const pkgText = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');
	const placeholders = [...new Set([...pkgText.matchAll(/%([A-Za-z0-9_.:-]+)%/g)].map((m) => m[1]))];

	const nlsFiles = fs
		.readdirSync(rootDir)
		.filter((f) => /^package\.nls(\..+)?\.json$/i.test(f))
		.sort();
	const baseName = 'package.nls.json';
	const baseFile = nlsFiles.find((f) => f.toLowerCase() === baseName);

	if (!baseFile) {
		if (placeholders.length > 0) {
			issues.push(`缺少 ${baseName}，但 package.json 引用了 ${placeholders.length} 个 %key% 占位符`);
		}
		return issues;
	}

	const base = JSON.parse(fs.readFileSync(path.join(rootDir, baseFile), 'utf8'));
	for (const key of placeholders) {
		if (!(key in base)) {
			issues.push(`${baseFile} 缺少占位符键 %${key}%`);
		}
	}

	for (const file of nlsFiles) {
		if (file === baseFile) continue;
		const data = JSON.parse(fs.readFileSync(path.join(rootDir, file), 'utf8'));
		for (const key of Object.keys(base)) {
			if (!(key in data)) {
				issues.push(`${file} 缺少键 ${key}`);
			}
		}
		for (const key of Object.keys(data)) {
			if (!(key in base)) {
				issues.push(`${file} 存在基准语言包没有的键 ${key}`);
			}
		}
	}

	return issues;
}

/**
 * 扫描并自动删除旧版本或所有历史 marketlens-*.vsix
 */
function cleanOldVsix(rootDir = path.resolve(__dirname, '..'), currentVersion, cleanAll = false, dryRun = false) {
	if (!currentVersion) {
		const pkgPath = path.join(rootDir, 'package.json');
		if (fs.existsSync(pkgPath)) {
			const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
			currentVersion = pkg.version;
		}
	}
	if (!currentVersion) return [];

	const deletedFiles = [];
	const files = fs.readdirSync(rootDir);
	const vsixRegex = /^marketlens-([0-9A-Za-z_.-]+)\.vsix$/i;

	for (const file of files) {
		const match = file.match(vsixRegex);
		if (match) {
			const fileVer = match[1];
			if (cleanAll || fileVer !== currentVersion) {
				const fullPath = path.join(rootDir, file);
				try {
					if (!dryRun) {
						fs.unlinkSync(fullPath);
					}
					deletedFiles.push(file);
				} catch (err) {
					console.warn(`[MarketLens] ⚠️ Could not remove ${file}:`, err);
				}
			}
		}
	}
	return deletedFiles;
}

if (require.main === module) {
	try {
		const cleanAll = process.argv.includes('--clean-all');
		const failOnDrift = process.argv.includes('--fail-on-drift');
		// --fail-on-drift：只做检查不写盘，一旦发现宣发资产与 package.json 版本不同步，
		// 立即以非零码退出，使其可以当作发版门禁使用（AGENTS.md §8 发布前检查清单）。
		// 不加这个开关时，脚本从不因「有漂移」而失败，只会打印 modifiedFiles，极易被误读成门禁已通过。
		// 门禁模式强制只读：隐含 --dry-run，避免「检查」顺手写盘/删包后又打印通过。
		const dryRun = process.argv.includes('--dry-run') || failOnDrift;
		const result = syncVersion(undefined, cleanAll, dryRun);
		if (result.modifiedFiles.length > 0) {
			console.log(`[MarketLens] 🔄 Version synchronized to v${result.version} in: ${result.modifiedFiles.join(', ')}`);
		} else {
			console.log(`[MarketLens] ✅ All documentation and assets already in sync with v${result.version}`);
		}
		if (result.deletedVsix && result.deletedVsix.length > 0) {
			console.log(
				`[MarketLens] 🗑️ ${dryRun ? 'Stale VSIX package(s) pending cleanup' : 'Cleaned up VSIX package(s)'}: ${result.deletedVsix.join(', ')}`
			);
		}
		for (const issue of result.unresolvedDrift) {
			console.error(`[MarketLens] ⚠️ 无法自动修复的漂移: ${issue}`);
		}
		const driftItems = [...result.modifiedFiles, ...(result.deletedVsix || []), ...result.unresolvedDrift];
		if (failOnDrift && driftItems.length > 0) {
			console.error(
				`[MarketLens] ❌ Version drift detected (${driftItems.length} item(s) out of sync with v${result.version}): ` +
				`${driftItems.join(', ')}. 请先执行 npm run sync-version 再打 tag。`
			);
			process.exit(1);
		}
	} catch (err) {
		console.error('[MarketLens] ❌ Failed to sync version:', err);
		process.exit(1);
	}
}

module.exports = { syncVersion, cleanOldVsix };

