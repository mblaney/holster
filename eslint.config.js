import js from "@eslint/js"
import globals from "globals"

// Formatting is left to Prettier. ts/ is covered by type-check.
export default [
  {
    ignores: [
      "build",
      "dist",
      "ts",
      "radata",
      "bench/data",
      "bench/results",
      "**/*~",
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      // src runs in Node and the browser.
      globals: {...globals.node, ...globals.browser},
    },
    rules: {
      // Destructuring can leave fields out of a rest object.
      "no-unused-vars": ["error", {ignoreRestSiblings: true}],
    },
  },
]
