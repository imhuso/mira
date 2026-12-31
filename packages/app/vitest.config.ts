import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import base from "../../vitest.config.ts";

/**
 * Runs started in this directory use the root setup too. Without it `MIRA_HOME` is unset and
 * tests create worktrees in the developer's real `~/.mira/worktrees`.
 */
export default defineConfig({
  ...base,
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    ...base.test,
    include: ["packages/app/{test,src}/**/*.test.{ts,tsx}"],
  },
});
