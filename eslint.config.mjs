import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  {
    ignores: [
      ".claude/**",
      ".next/**",
      ".next-desktop/**",
      ".next-dev-*/**",
      "relay-shell/dist/**",
      "test-results/**",
      "src-tauri/resources/server/**",
      "src-tauri/target/**",
      // demo/ is a separate Next.js project with its own lint config.
      "demo/**",
      // Generated, minified library bundles (scripts/build-preview-runtime.mjs).
      "public/preview-runtime/**",
      // Generated bundle: npm run session-tools rebuilds it (scripts/build-session-tools.mjs).
      "lib/sandbox/vendor/**",
      // Compiled output of packages/*/src (the vendored background-tasks package ships dist).
      "packages/*/dist/**",
    ],
  },
  ...coreWebVitals,
  ...typescript,
  {
    rules: {
      // The codebase's underscore convention: a leading "_" marks a name kept
      // on purpose (a callback argument, a deliberate destructure hole).
      "@typescript-eslint/no-unused-vars": ["warn", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
      }],
      "react-hooks/immutability": "off",
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
];

export default eslintConfig;
