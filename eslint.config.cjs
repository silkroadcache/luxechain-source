// ESLint config for the explorer, faucet and EVM tests. Run with `make lint`.
const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  { ignores: ["**/node_modules/**", "build/**"] },
  js.configs.recommended,
  { files: ["explorer/public/**/*.js", "faucet/public/**/*.js"], languageOptions: { sourceType: "script", globals: { ...globals.browser, Charts: "readonly" } } },
  { files: ["explorer/*.js", "tests/evm/*.js", "faucet/*.js", "monitor/**/*.js", "dex/*.js"], languageOptions: { sourceType: "commonjs", globals: globals.node } },
  { rules: { "no-unused-vars": ["error", { caughtErrors: "none" }], "no-empty": ["error", { allowEmptyCatch: true }] } },
];
