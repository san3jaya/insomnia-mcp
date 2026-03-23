import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

export default tseslint.config(
  // Base JS recommended rules
  eslint.configs.recommended,

  // TypeScript strict + stylistic rules
  ...tseslint.configs.strict,
  ...tseslint.configs.stylistic,

  // Disable formatting rules that conflict with Prettier
  eslintConfigPrettier,

  // Global settings
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // Custom rules
  {
    rules: {
      // Strict: disallow unused variables (allow underscore-prefixed)
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],

      // Warn on explicit any — aim to eliminate over time
      "@typescript-eslint/no-explicit-any": "warn",

      // Enforce consistent type imports
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],

      // Enforce consistent type exports
      "@typescript-eslint/consistent-type-exports": "error",

      // No non-null assertions (use proper narrowing)
      "@typescript-eslint/no-non-null-assertion": "warn",

      // Prefer nullish coalescing
      "@typescript-eslint/prefer-nullish-coalescing": "off",

      // No console (use proper logging — can be adjusted)
      "no-console": "warn",
    },
  },

  // Ignore patterns
  {
    ignores: ["dist/", "node_modules/", "setup.js", "*.config.js", "*.config.ts", "coverage/"],
  },
);
