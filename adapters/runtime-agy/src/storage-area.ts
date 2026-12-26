import * as fs from "node:fs";
import * as path from "node:path";
import type { StorageArea, StorageContext } from "@mira/storage-api";

export const AGY_STORAGE_AREA_ID = "runtime-agy";

export interface AgyStorageAreaOptions {
  readonly dataDir: string;
}

/**
 * Usage-only storage area for the Antigravity (`agy`) isolated profile directory.
 *
 * No cleanup categories are offered because `config/hooks.json` and
 * `config/readonly-sessions/*` are active Mira security guard files, and
 * `antigravity-acp/` is owned by the external `agy` CLI binary (storing its
 * internal conversation brain, credentials, and MCP caches) without a safe
 * external deletion API or regenerability guarantee.
 */
export function createAgyStorageArea(options: AgyStorageAreaOptions): StorageArea {
  const dataDir = path.resolve(options.dataDir);

  return {
    id: AGY_STORAGE_AREA_ID,
    label: {
      en: "Antigravity runtime",
      zh: "Antigravity 运行时",
    },
    roots: [dataDir],
    categories: [],

    async usage(ctx: StorageContext): Promise<{ readonly bytes: number }> {
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(dataDir);
      } catch {
        return { bytes: 0 };
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { bytes: 0 };
      }
      const bytes = await ctx.fs.size(dataDir, ctx.signal);
      return { bytes };
    },
  };
}
