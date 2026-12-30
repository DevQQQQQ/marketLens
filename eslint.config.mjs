// ESLint 9 flat config — 由 .eslintrc.json 等价迁移（规则集保持不变）。
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
	{
		ignores: ["dist/**", "out/**", "node_modules/**", "**/*.d.ts"],
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	{
		files: ["**/*.ts"],
		languageOptions: {
			parserOptions: {
				ecmaVersion: 2020,
				sourceType: "module",
				project: ["./tsconfig.test.json"],
			},
		},
		rules: {
			"@typescript-eslint/no-floating-promises": ["error", { checkThenables: true }],
			"@typescript-eslint/no-misused-promises": "error",
			"@typescript-eslint/naming-convention": "off",
			"@typescript-eslint/semi": "off",
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/no-unused-vars": [
				"warn",
				{
					argsIgnorePattern: "^_",
					varsIgnorePattern: "^_",
				},
			],
			"no-empty": ["error", { allowEmptyCatch: true }],
			"no-useless-escape": "off",
			curly: "off",
			eqeqeq: "warn",
			"no-throw-literal": "warn",
			semi: "off",
		},
	},
	{
		// CommonJS 工具脚本（scripts/ 与 esbuild 入口）：Node 全局 + require 风格为既定写法。
		files: ["scripts/**/*.js", "esbuild.js"],
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: "commonjs",
			globals: {
				console: "readonly", process: "readonly", Buffer: "readonly",
				__dirname: "readonly", __filename: "readonly",
				module: "writable", exports: "writable", require: "readonly",
				setTimeout: "readonly", clearTimeout: "readonly",
				setInterval: "readonly", clearInterval: "readonly",
				URL: "readonly", TextEncoder: "readonly", TextDecoder: "readonly", fetch: "readonly",
			},
		},
		rules: {
			"@typescript-eslint/no-require-imports": "off",
			"@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
			"no-empty": ["error", { allowEmptyCatch: true }],
		},
	},
	{
		files: ["eslint.config.mjs"],
		languageOptions: { ecmaVersion: 2022, sourceType: "module" },
	},
	{
		// test-electron 不在 tsconfig.test.json 内，typed lint 需指向其专属 tsconfig。
		files: ["test-electron/**/*.ts"],
		languageOptions: { parserOptions: { project: ["./tsconfig.electron.json"] } },
	},
	{
		files: ["src/**/*.ts"],
		rules: {
			"@typescript-eslint/no-explicit-any": "error",
		},
	}
);
