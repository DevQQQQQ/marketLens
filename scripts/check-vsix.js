// scripts/check-vsix.js
// 打包产物内容门禁：断言 .vsix 内不含锁文件、源码、测试、脚本与个人文档等非发布资产。
// vsce 只读 .vscodeignore + 内置 defaultIgnore，不读 .gitignore，
// 因此本地存在但被 git 忽略的文件（如 pnpm-lock.yaml）仍可能被静默打进安装包。
//
// 用法：
//   node scripts/check-vsix.js [path/to/marketlens-x.y.z.vsix]   # 缺省取当前 package.json 版本对应的包

const fs = require('node:fs');
const path = require('node:path');

const FORBIDDEN_FILE_NAMES = new Set([
	'pnpm-lock.yaml',
	'pnpm-workspace.yaml',
	'package-lock.json',
	'yarn.lock',
	'npm-shrinkwrap.json',
	'bun.lockb',
	'.npmrc',
	'.nvmrc',
	'.env',
]);

const FORBIDDEN_DIRS = new Set([
	'src',
	'test',
	'tests',
	'test-electron',
	'out',
	'scripts',
	'docs',
	'node_modules',
	'.git',
	'.vscode',
	'.vscode-test',
	'site',
]);

const FORBIDDEN_EXTENSIONS = ['.map', '.vsix'];

// VSIX 体积门禁（单位：字节）。
// 硬红线：超过即 fail，阻断发布——MarketLens 历史约定安装包不超过 150 KB。
// 软告警：超过仅 warn，提示余量收窄但不阻断——当前实测 ~140 KB，余量仅 ~10 KB，
// 每加一个 Webview 功能就可能撞线，需提前预警。
const SIZE_HARD_LIMIT_BYTES = 150_000;
const SIZE_SOFT_WARN_BYTES = 145_000;

// 单文件产物红线（字节）：生产构建的 dist/extension.js 不得超过该值。
// VSIX 门禁只管压缩后的安装包体积，管不到解压后的单文件；两者是独立的红线。
const DIST_HARD_LIMIT_BYTES = 450_000;

/**
 * 单文件产物体积判定：超限返回可读说明，未超限返回 null。
 * 抽成纯函数便于单测覆盖，也避免把阈值散落在 CLI 主流程里。
 */
function findDistSizeViolation(sizeBytes) {
	if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
		return null;
	}
	if (sizeBytes <= DIST_HARD_LIMIT_BYTES) {
		return null;
	}
	const kb = (sizeBytes / 1024).toFixed(2);
	return `dist/extension.js ${kb} KB（${sizeBytes} 字节）超过单文件红线 ${DIST_HARD_LIMIT_BYTES} 字节`;
}

/**
 * 只读解析 zip 中央目录，返回全部条目名（不解压数据）。
 */
function readZipEntryNames(buffer) {
	let eocd = -1;
	const minOffset = Math.max(0, buffer.length - 65557);
	for (let i = buffer.length - 22; i >= minOffset; i--) {
		if (buffer.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) {
		throw new Error('不是有效的 zip 文件（未找到 EOCD 记录）');
	}

	const totalEntries = buffer.readUInt16LE(eocd + 10);
	let offset = buffer.readUInt32LE(eocd + 16);
	const names = [];

	for (let index = 0; index < totalEntries; index++) {
		if (buffer.readUInt32LE(offset) !== 0x02014b50) {
			throw new Error(`中央目录第 ${index} 条记录签名非法（offset=${offset}）`);
		}
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		names.push(buffer.toString('utf8', offset + 46, offset + 46 + nameLength));
		offset += 46 + nameLength + extraLength + commentLength;
	}

	return names;
}

/**
 * 返回违规条目描述数组；空数组表示产物内容合规。
 */
function findForbiddenEntries(entryNames) {
	const violations = [];

	for (const rawName of entryNames) {
		const name = rawName.replace(/^\.\//, '');
		const segments = name.split('/').filter((segment) => segment.length > 0);
		const baseName = segments[segments.length - 1] ?? '';

		if (FORBIDDEN_FILE_NAMES.has(baseName.toLowerCase())) {
			violations.push(`${rawName}（锁文件/凭据/开发配置不得进入安装包）`);
			continue;
		}

		const hitDir = segments.slice(0, -1).find((segment) => FORBIDDEN_DIRS.has(segment.toLowerCase()));
		if (hitDir) {
			violations.push(`${rawName}（非发布目录 ${hitDir}/ 不得进入安装包）`);
			continue;
		}

		const lowerBase = baseName.toLowerCase();
		const hitExt = FORBIDDEN_EXTENSIONS.find((ext) => lowerBase.endsWith(ext));
		if (hitExt) {
			violations.push(`${rawName}（${hitExt} 产物不得进入安装包）`);
		}
	}

	return violations;
}

function resolveVsixPath(rootDir) {
	const explicit = process.argv[2];
	if (explicit) {
		return path.resolve(process.cwd(), explicit);
	}
	const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
	return path.join(rootDir, `marketlens-${pkg.version}.vsix`);
}

if (require.main === module) {
	const rootDir = path.resolve(__dirname, '..');
	try {
		const vsixPath = resolveVsixPath(rootDir);
		if (!fs.existsSync(vsixPath)) {
			console.error(`[MarketLens] ❌ 未找到打包产物：${vsixPath}`);
			process.exit(1);
		}

		const entryNames = readZipEntryNames(fs.readFileSync(vsixPath));
		const violations = findForbiddenEntries(entryNames);

		if (violations.length > 0) {
			console.error(`[MarketLens] ❌ VSIX 内容检查失败（${path.basename(vsixPath)}）：`);
			for (const violation of violations) {
				console.error(`  - ${violation}`);
			}
			process.exit(1);
		}

		// 体积门禁：软告警只提示余量收窄，硬红线才阻断发布。
		const sizeBytes = fs.statSync(vsixPath).size;
		const sizeKb = (sizeBytes / 1024).toFixed(2);
		if (sizeBytes > SIZE_HARD_LIMIT_BYTES) {
			console.error(`[MarketLens] ❌ VSIX 体积 ${sizeKb} KB 超过硬红线 ${Math.round(SIZE_HARD_LIMIT_BYTES / 1024)} KB，阻断发布。`);
			process.exit(1);
		}
		if (sizeBytes > SIZE_SOFT_WARN_BYTES) {
			console.warn(`[MarketLens] ⚠️ VSIX 体积 ${sizeKb} KB 已逼近硬红线（软告警线 ${Math.round(SIZE_SOFT_WARN_BYTES / 1024)} KB），余量仅 ${(SIZE_HARD_LIMIT_BYTES - sizeBytes) / 1024} KB。`);
		}

		// 单文件体积门禁：仅在 dist 已构建时校验（check:vsix 允许在未构建的机器上单独跑）
		const distPath = path.join(rootDir, 'dist', 'extension.js');
		if (fs.existsSync(distPath)) {
			const distViolation = findDistSizeViolation(fs.statSync(distPath).size);
			if (distViolation) {
				console.error(`[MarketLens] ❌ ${distViolation}，阻断发布。`);
				process.exit(1);
			}
			console.log(`[MarketLens] ✅ 单文件体积检查通过：dist/extension.js ${(fs.statSync(distPath).size / 1024).toFixed(2)} KB（红线 ${DIST_HARD_LIMIT_BYTES} 字节）`);
		} else {
			console.warn('[MarketLens] ⚠ 未找到 dist/extension.js，跳过单文件体积检查（请先执行 npm run build）。');
		}

		console.log(`[MarketLens] ✅ VSIX 内容检查通过：${path.basename(vsixPath)}（${entryNames.length} 个条目，${sizeKb} KB，无非发布资产）`);
	} catch (err) {
		console.error('[MarketLens] ❌ VSIX 内容检查异常：', err);
		process.exit(1);
	}
}

module.exports = {
	readZipEntryNames,
	findForbiddenEntries,
	findDistSizeViolation,
	DIST_HARD_LIMIT_BYTES,
};
