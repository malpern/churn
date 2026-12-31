import hooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

/**
 * A few rules, each for a fault that has cost us before. Style is not checked.
 * Problems that were already here are listed in eslint-suppressions.json; only new ones fail.
 * When a mistake repeats, add the rule that catches it here rather than a sentence in AGENTS.md.
 */
const quiet = "Nobody finds out this failed. Log it or handle it. If ignoring it is right, say why: "
  + "// eslint-disable-next-line no-restricted-syntax -- the reason";
const nothing = ":matches(Identifier[name='undefined'], Literal[value=null], Literal[value=false], ArrayExpression[elements.length=0])";
const handler = "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression.arguments[params.length=0]";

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
      // A new state added to a union must be handled wherever the union is switched on.
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
    },
  },
  {
    files: ["*/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "no-restricted-syntax": ["error",
        { selector: `${handler} > ${nothing}.body`, message: quiet },
        { selector: `${handler} > BlockStatement.body[body.length=0]`, message: quiet },
        { selector: "CatchClause[param=null] > BlockStatement.body[body.length=0]", message: quiet },
      ],
    },
  },
  {
    files: ["frontend/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks },
    rules: { "react-hooks/rules-of-hooks": "error", "react-hooks/exhaustive-deps": "error" },
  },
);
