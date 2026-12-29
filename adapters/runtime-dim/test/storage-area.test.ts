import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { StorageContext, StorageFs } from "@mira/storage-api";
import { describe, expect, it } from "vitest";
import { createDimRuntime, DIM_STORAGE_AREA_ID } from "../src/index.ts";

async function dirSizeNoSymlinks(target: string): Promise<number> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(target);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const name of await fs.promises.readdir(target)) {
    total += await dirSizeNoSymlinks(path.join(target, name));
  }
  return total;
}

function makeCtx(): StorageContext {
  const storageFs: StorageFs = {
    size: (target) => dirSizeNoSymlinks(target),
    remove: async () => ({ status: "skipped", reason: "protected" }),
  };
  return {
    now: Date.now(),
    olderThanMs: 0,
    signal: new AbortController().signal,
    fs: storageFs,
    sessionState: () => "unreferenced",
  };
}

describe("runtime-dim StorageArea", () => {
  it("reports usage for Dim home directory without offering destructive categories", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dim-storage-"));
    try {
      const homeDir = path.join(tmpDir, "dim");
      const runtime = createDimRuntime({ homeDir });
      const area = runtime.storageArea();

      expect(area.id).toBe(DIM_STORAGE_AREA_ID);
      expect(area.roots).toEqual([path.resolve(homeDir)]);
      expect(area.categories).toEqual([]);
      expect(await area.usage(makeCtx())).toEqual({ bytes: 0 });

      fs.mkdirSync(path.join(homeDir, "bin"), { recursive: true });
      fs.writeFileSync(path.join(homeDir, "bin", "dimcode"), "binary-bytes");
      fs.writeFileSync(path.join(homeDir, "dimcode.sqlite"), "sqlite-data");
      fs.writeFileSync(path.join(homeDir, "model-config.json"), "{}");

      const usage = await area.usage(makeCtx());
      expect(usage.bytes).toBe(
        Buffer.byteLength("binary-bytes") +
          Buffer.byteLength("sqlite-data") +
          Buffer.byteLength("{}"),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never follows a symlinked Dim home directory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dim-sym-"));
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-dim-sym-out-"),
    );
    try {
      fs.writeFileSync(path.join(outsideDir, "secret.db"), "secret-data");
      const symlinkHome = path.join(tmpDir, "dim-link");
      fs.symlinkSync(outsideDir, symlinkHome);

      const runtime = createDimRuntime({ homeDir: symlinkHome });
      const area = runtime.storageArea();
      expect(await area.usage(makeCtx())).toEqual({ bytes: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
