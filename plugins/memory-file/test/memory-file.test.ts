import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  MEMORY_PROVIDER_EXTENSION_POINT,
  type MemoryProvider,
} from "@mira/memory-api";
import { describe, expect, it } from "vitest";
import {
  createMemoryFilePlugin,
  globalMemoryFilePath,
  projectMemoryFilePath,
  resolveFilePathForScope,
} from "../src/index.ts";

describe("@mira/plugin-memory-file", () => {
  it("stores markdown lists per scope, returns all on recall, paginates list, and forgets by hash or line", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mem-file-"));
    const miraHome = path.join(tmp, "mira-home");
    const repoDir = path.join(tmp, "my-repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const fixedDate = new Date("2026-12-03T10:00:00Z");
    const kernel = createKernel();
    kernel.register(
      createMemoryFilePlugin({
        miraHomeDir: miraHome,
        now: () => fixedDate,
      }),
    );
    await kernel.reconcile();

    const providers = kernel.contributions.getAll<MemoryProvider>(
      MEMORY_PROVIDER_EXTENSION_POINT,
    );
    expect(providers).toHaveLength(1);
    const provider = providers[0]!;
    expect(provider.id).toBe("file");
    expect(provider.capabilities).toEqual({
      recall: false,
      reflect: false,
      mentalModels: false,
      dedupe: false,
    });
    expect(provider.reflect).toBeUndefined();
    expect(provider.mentalModels).toBeUndefined();

    const globalScope = { kind: "global" as const };
    const projectScope = {
      kind: "project" as const,
      key: "my-repo",
      rootPath: repoDir,
    };

    await provider.retain(globalScope, [
      { content: "Prefer concise Chinese responses" },
    ]);
    await provider.retain(projectScope, [
      { content: "Use bun run check before pushing" },
      { content: "Keep L2 contract packages zero-dependency" },
    ]);

    expect(fs.readFileSync(globalMemoryFilePath(miraHome), "utf8")).toContain(
      "- Prefer concise Chinese responses（2026-12-03）",
    );
    expect(fs.readFileSync(projectMemoryFilePath(repoDir), "utf8")).toContain(
      "- Use bun run check before pushing（2026-12-03）",
    );

    const ac = new AbortController();
    const recalled = await provider.recall(projectScope, "anything", {
      limit: 1,
      signal: ac.signal,
    });
    expect(recalled).toHaveLength(2);

    const page = await provider.list(projectScope, { offset: 1, limit: 1 });
    expect(page).toHaveLength(1);
    expect(page[0]!.content).toBe("Keep L2 contract packages zero-dependency");

    // Forget by content hash id
    await provider.forget(projectScope, recalled[0]!.id);
    const remaining = await provider.list(projectScope, { offset: 0, limit: 10 });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.content).toBe("Keep L2 contract packages zero-dependency");

    // Forget by 1-based line number
    await provider.forget(projectScope, "1");
    expect(await provider.list(projectScope, { offset: 0, limit: 10 })).toEqual([]);

    await kernel.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("rejects path traversal scope keys in resolveFilePathForScope", () => {
    const base = "/tmp/mira-home-test";
    for (const bad of ["..", ".", "../escape", "a/b", "a\\b", "..."]) {
      expect(() =>
        resolveFilePathForScope({ kind: "project", key: bad }, base),
      ).toThrow(/Invalid memory scope key/);
    }
    const valid = resolveFilePathForScope({ kind: "project", key: "demo-project" }, base);
    expect(valid).toBe(path.resolve(base, "memory", "projects", "demo-project", "MEMORY.md"));
    const dotPrefixed = resolveFilePathForScope({ kind: "project", key: "..project" }, base);
    expect(dotPrefixed).toBe(path.resolve(base, "memory", "projects", "..project", "MEMORY.md"));
  });

  it("rejects directory, file, and dangling symlinks escaping the projects directory without blocking normal paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mem-symlink-"));
    const miraHome = path.join(tmp, "mira-home");
    const outside = path.join(tmp, "outside");
    const projectsBase = path.join(miraHome, "memory", "projects");
    fs.mkdirSync(projectsBase, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // Normal project directory under tmpdir (which may sit behind /tmp -> /private/tmp or /var -> /private/var).
    const normalDir = path.join(projectsBase, "normal-project");
    fs.mkdirSync(normalDir, { recursive: true });
    fs.writeFileSync(path.join(normalDir, "MEMORY.md"), "- ok\n", "utf8");
    expect(resolveFilePathForScope({ kind: "project", key: "normal-project" }, miraHome)).toBe(
      path.resolve(normalDir, "MEMORY.md"),
    );

    // Symlinked project directory pointing outside projectsBase.
    fs.symlinkSync(outside, path.join(projectsBase, "escaped-dir"));
    expect(() =>
      resolveFilePathForScope({ kind: "project", key: "escaped-dir" }, miraHome),
    ).toThrow(/Invalid memory scope key/);

    // Symlinked MEMORY.md pointing outside the project directory (existing target).
    const fileEscapeDir = path.join(projectsBase, "escaped-file");
    fs.mkdirSync(fileEscapeDir, { recursive: true });
    const outsideFile = path.join(outside, "secret.md");
    fs.writeFileSync(outsideFile, "secret", "utf8");
    fs.symlinkSync(outsideFile, path.join(fileEscapeDir, "MEMORY.md"));
    expect(() =>
      resolveFilePathForScope({ kind: "project", key: "escaped-file" }, miraHome),
    ).toThrow(/Invalid memory scope key/);

    // Dangling symlink pointing outside the project directory.
    const danglingDir = path.join(projectsBase, "dangling-file");
    fs.mkdirSync(danglingDir, { recursive: true });
    fs.symlinkSync(path.join(outside, "new-file.md"), path.join(danglingDir, "MEMORY.md"));
    expect(() =>
      resolveFilePathForScope({ kind: "project", key: "dangling-file" }, miraHome),
    ).toThrow(/Invalid memory scope key/);

    // Chained dangling symlink pointing outside.
    const chainDir = path.join(projectsBase, "chain-dangling");
    fs.mkdirSync(chainDir, { recursive: true });
    const hop = path.join(chainDir, "hop.md");
    fs.symlinkSync(path.join(outside, "hop-target.md"), hop);
    fs.symlinkSync(hop, path.join(chainDir, "MEMORY.md"));
    expect(() =>
      resolveFilePathForScope({ kind: "project", key: "chain-dangling" }, miraHome),
    ).toThrow(/Invalid memory scope key/);

    // Cross-project file symlink inside projectsBase.
    const crossDir = path.join(projectsBase, "cross-project");
    fs.mkdirSync(crossDir, { recursive: true });
    fs.symlinkSync(path.join(normalDir, "MEMORY.md"), path.join(crossDir, "MEMORY.md"));
    expect(() =>
      resolveFilePathForScope({ kind: "project", key: "cross-project" }, miraHome),
    ).toThrow(/Invalid memory scope key/);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
