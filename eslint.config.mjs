// Flat config for the whole workspace: typescript-eslint, react-hooks, jsx-a11y (recommended, as errors).
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import jsxA11y from "eslint-plugin-jsx-a11y";

const a11yErrors = Object.fromEntries(
  Object.entries(jsxA11y.flatConfigs.recommended.rules).map(([rule, value]) => [
    rule,
    Array.isArray(value) ? ["error", ...value.slice(1)] : value === "off" ? "off" : "error",
  ]),
);

const nodeGlobals = {
  process: "readonly",
  console: "readonly",
  URL: "readonly",
  Buffer: "readonly",
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/.next/**",
      "**/out/**",
      "**/dist/**",
      "**/next-env.d.ts",
      "brand/**",
      "docs/**",
      "fixtures/**",
      "intern-notes/**",
      "modelsure/**",
      "modelsure-js/**",
      "app/eslint.config.js",
      ".backup/**",
      "engine/.venv/**",
      "engine/src/modelsure/api/static/**",
    ],
  },
  {
    files: ["**/*.{js,mjs}"],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 2023, sourceType: "module", globals: nodeGlobals },
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    // react-refresh is checked by app/eslint.config.js; named here (as a no-op) so its disable comments resolve.
    plugins: { "react-hooks": reactHooks, "jsx-a11y": jsxA11y, "react-refresh": { rules: { "only-export-components": { create: () => ({}) } } } },
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...a11yErrors,
      "no-undef": "off",
      // Thin and narrow spaces are part of the number format (brand guidelines §8).
      "no-irregular-whitespace": ["error", { skipStrings: true, skipTemplates: true, skipRegExps: true, skipJSXText: true, skipComments: true }],
      // Scrollable code and terminal output must be reachable by keyboard.
      "jsx-a11y/no-noninteractive-tabindex": ["error", { tags: ["pre"], roles: ["tabpanel", "region"] }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
);
