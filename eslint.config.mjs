import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  {
    files: ["{src,tests}/**/*.ts"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/adapters/**"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          globals: [
            "Bun",
            "process",
            "fetch",
            "WebSocket",
            "console",
            "require",
          ],
          checkGlobalObject: true,
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MetaProperty[meta.name='import'][property.name='meta']",
          message:
            "Keep import.meta in adapters and inject runtime values into the core.",
        },
      ],
    },
  },
);
