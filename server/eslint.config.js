import hooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

import silentFailure from "./lint-silent-failure.js";

/**
 * A few rules, each for a fault that has cost us before. Style is not checked.
 * Problems that were already here are listed in eslint-suppressions.json; only new ones fail.
 * When a mistake repeats, add the rule that catches it here rather than a sentence in AGENTS.md.
 */
export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/generated/**", "**/*.{js,mjs}", "stories/**"] },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.base],
    linterOptions: { reportUnusedDisableDirectives: "error" },
    languageOptions: { parserOptions: {
      project: ["backend/tsconfig.json", "frontend/tsconfig.json", "frontend/tsconfig.node.json"],
      tsconfigRootDir: import.meta.dirname,
    } },
    rules: {
      // A promise nobody waits for: its failure is lost, and in a test its check never counts.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      // A new state added to a union must be handled wherever the union is switched on.
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
    },
  },
  {
    files: ["*/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}"],
    plugins: { churn: { rules: { "no-silent-failure": silentFailure } } },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "churn/no-silent-failure": "error",
    },
  },
  {
    files: ["frontend/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks },
    rules: { "react-hooks/rules-of-hooks": "error", "react-hooks/exhaustive-deps": "error" },
  },
);
