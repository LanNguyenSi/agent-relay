import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

// ESLint flat config for agent-relay (plain Node + TypeScript, no framework).
// Mirrors the pattern used in sibling org repos (e.g. agent-tasks/backend):
// non-type-checked recommended so it stays fast and doesn't require the full
// TS program.
const GIT_ONLY_IN_ONE_FILE =
  "Start git only through src/deploy/git.ts (runGit / runGitInCLocale). This rule sees only string and template literals in the call, not variables, aliases or direct execFile calls.";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    // The initial soft-start backlog (7x no-explicit-any, 1x no-unused-vars)
    // has been burned down, so both rules are promoted to error. Kept as an
    // explicit block (rather than relying on tseslint.configs.recommended's
    // defaults) so the argsIgnorePattern/varsIgnorePattern/
    // caughtErrorsIgnorePattern convention for intentionally-unused `_`-
    // prefixed bindings stays documented and enforced.
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      // Start git only in src/deploy/git.ts. Syntactic only: sees string and
      // template literals in the call, not variables, aliases of the function
      // or direct execFile.
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='runExec'] > Literal:first-child[value='git']",
          message: GIT_ONLY_IN_ONE_FILE,
        },
        {
          selector:
            "CallExpression[callee.name='runExec']:has(> Literal[value='env']:first-child):has(> ArrayExpression:nth-child(2):has(> Literal[value='git']))",
          message: GIT_ONLY_IN_ONE_FILE,
        },
        {
          selector: "CallExpression[callee.name='runShell'] > Literal:first-child[value=/^git( |$)/]",
          message: GIT_ONLY_IN_ONE_FILE,
        },
        {
          selector:
            "CallExpression[callee.name='runShell'] > TemplateLiteral:first-child > TemplateElement:first-child[value.raw=/^git( |$)/]",
          message: GIT_ONLY_IN_ONE_FILE,
        },
      ],
    },
  },
  {
    // The one file that starts git; the rule above exempts it by file, not by
    // an inline disable comment.
    files: ["src/deploy/git.ts"],
    rules: {
      "no-restricted-syntax": "off",
    },
  },
);
