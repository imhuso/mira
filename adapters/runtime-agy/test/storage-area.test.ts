import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { StorageContext, StorageFs } from "@mira/storage-api";
import { describe, expect, it } from "vitest";
import { AGY_STORAGE_AREA_ID, createAgyRuntime } from "../src/index.ts";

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

describe("runtime-agy StorageArea", () => {
  it("reports usage for Agy data directory without offering destructive categories", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-storage-"));
    try {
      const dataDir = path.join(tmpDir, "agy");
      const runtime = createAgyRuntime({ dataDir });
      const area = runtime.storageArea();

      expect(area.id).toBe(AGY_STORAGE_AREA_ID);
      expect(area.roots).toEqual([path.resolve(dataDir)]);
      expect(area.categories).toEqual([]);
      expect(await area.usage(makeCtx())).toEqual({ bytes: 0 });

      fs.mkdirSync(path.join(dataDir, "config"), { recursive: true });
      fs.mkdirSync(path.join(dataDir, "antigravity-acp", "brain"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(dataDir, "config", "hooks.json"), "{}");
      fs.writeFileSync(
        path.join(dataDir, "antigravity-acp", "brain", "state.json"),
        "brain-state",
      );

      const usage = await area.usage(makeCtx());
      expect(usage.bytes).toBe(
        Buffer.byteLength("{}") + Buffer.byteLength("brain-state"),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never follows a symlinked Agy data directory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-agy-sym-"));
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-agy-sym-out-"),
    );
    try {
      fs.writeFileSync(path.join(outsideDir, "secret.json"), "secret-data");
      const symlinkDataDir = path.join(tmpDir, "agy-link");
      fs.symlinkSync(outsideDir, symlinkDataDir);

      const runtime = createAgyRuntime({ dataDir: symlinkDataDir });
      const area = runtime.storageArea();
      expect(await area.usage(makeCtx())).toEqual({ bytes: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
