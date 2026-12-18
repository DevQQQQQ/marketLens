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
		files: ["src/**/*.ts"],
		rules: {
			"@typescript-eslint/no-explicit-any": "error",
		},
	}
);
