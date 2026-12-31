import * as fs from "node:fs";
import { defineConfig, type Plugin } from "vitest/config";

/** Matches Bun's `import x from "./a.md" with { type: "text" }`: treat .md as a text module in tests. */
const markdownTextModule: Plugin = {
  name: "markdown-text-module",
  enforce: "pre",
  load(id) {
    const file = id.split("?")[0] ?? id;
    if (!file.endsWith(".md")) return null;
    return `export default ${JSON.stringify(fs.readFileSync(file, "utf8"))};`;
  },
};

/** Matches Bun's `import path from "./a.zst" with { type: "file" }`. */
const filePathModule: Plugin = {
  name: "file-path-module",
  enforce: "pre",
  load(id) {
    const file = id.split("?")[0] ?? id;
    return /\.(?:zst|webp)$/.test(file) ? `export default ${JSON.stringify(file)};` : null;
  },
};

export default defineConfig({
  plugins: [markdownTextModule, filePathModule],
  test: {
    globalSetup: ["./scripts/vitest-global-setup.ts"],
    env: {
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_MESSAGES: "en_US.UTF-8",
      LANGUAGE: "en_US:en",
    },
    include: [
      "packages/*/test/**/*.test.{ts,tsx}",
      "packages/*/src/**/*.test.{ts,tsx}",
      "apps/*/test/**/*.test.{ts,tsx}",
      "apps/desktop/electron/test/**/*.test.{ts,tsx}",
      "plugins/*/test/**/*.test.{ts,tsx}",
      "adapters/*/test/**/*.test.{ts,tsx}",
    ],
    environment: "node",
    testTimeout: 15_000,
  },
});
