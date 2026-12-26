import * as fs from "node:fs";
import * as path from "node:path";
import type { StorageArea, StorageContext } from "@mira/storage-api";

export const DIM_STORAGE_AREA_ID = "runtime-dim";

export interface DimStorageAreaOptions {
  readonly homeDir: string;
}

/**
 * Usage-only storage area for the Dim runtime home directory.
 *
 * No cleanup categories are offered because Dim's home contains the managed
 * binary (`bin/`), generated model config (`model-config.json`), Dim's own
 * session database (`dimcode.sqlite*`), active IPC socket
 * (`rust/mira-app-server.sock`), and external binary state with no documented
 * regenerability or session-level ownership contract. Managed-runtime install
 * leftovers (`.install-*`, `.bin-old-*`) are cleaned by Core's installer area.
 */
export function createDimStorageArea(options: DimStorageAreaOptions): StorageArea {
  const homeDir = path.resolve(options.homeDir);

  return {
    id: DIM_STORAGE_AREA_ID,
    label: {
      en: "Dim runtime",
      zh: "Dim 运行时",
    },
    roots: [homeDir],
    categories: [],

    async usage(ctx: StorageContext): Promise<{ readonly bytes: number }> {
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(homeDir);
      } catch {
        return { bytes: 0 };
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { bytes: 0 };
      }
      const bytes = await ctx.fs.size(homeDir, ctx.signal);
      return { bytes };
    },
  };
}
