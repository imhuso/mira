import type { ExternalPrGitRunner } from "../src/index.ts";

export const ADDED_LINE_DIFF =
  "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -0,0 +1 @@\n+export const ok = true;\n";

/** A git runner without git: reports the given change and counts pushes through `onPush`. */
export function fakePrGitRunner(options: {
  readonly change?: () => { readonly changedPaths: readonly string[]; readonly diffText: string };
  readonly onPush: (branchName: string) => void;
}): ExternalPrGitRunner {
  return {
    prepare: async ({ branchName }) => ({
      headSha: "a".repeat(40),
      mergeDiffText: "",
      commitText: "",
      ...(options.change?.() ?? { changedPaths: ["src/app.ts"], diffText: ADDED_LINE_DIFF }),
      push: async () => options.onPush(branchName),
      dispose: async () => {},
    }),
  };
}
