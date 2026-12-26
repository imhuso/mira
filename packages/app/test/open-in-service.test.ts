import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppError,
  CoreRpcRouter,
  MiraConfigStore,
  OpenInService,
  type LaunchCommandSpec,
} from "../src/index.ts";

describe("OpenInService & workspace.open* RPC parity", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("discovers installed macOS bundles, selects smart default, and builds per-category launch commands", async () => {
    const root = makeTempDir("mira-open-in-");
    const appsDir = path.join(root, "Applications");
    const worktreeDir = path.join(root, "worktrees", "mira", "feat-open");
    const sampleFile = path.join(worktreeDir, "src", "index.ts");
    fs.mkdirSync(path.join(appsDir, "Visual Studio Code.app", "Contents/Resources/app/bin"), {
      recursive: true,
    });
    const codeCli = path.join(
      appsDir,
      "Visual Studio Code.app",
      "Contents/Resources/app/bin/code",
    );
    fs.writeFileSync(codeCli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.mkdirSync(path.join(appsDir, "Ghostty.app"), { recursive: true });
    fs.mkdirSync(path.join(appsDir, "Alacritty.app"), { recursive: true });
    fs.mkdirSync(path.join(appsDir, "GitHub Desktop.app"), { recursive: true });
    fs.mkdirSync(path.dirname(sampleFile), { recursive: true });
    fs.writeFileSync(sampleFile, "export const x = 1;\n");

    const configStore = new MiraConfigStore(path.join(root, "config.yml"));
    const launches: LaunchCommandSpec[] = [];

    const service = new OpenInService({
      getConfigStore: () => configStore,
      platform: "darwin",
      homeDir: root,
      macApplicationDirs: [appsDir],
      pathEnv: "",
      executeLaunch: async (spec) => {
        launches.push(spec);
      },
    });

    const initial = await service.listTargets();
    expect(initial.targets.map((t) => t.id)).toEqual([
      "vscode",
      "ghostty",
      "alacritty",
      "finder",
      "github-desktop",
    ]);
    // First installed editor is chosen automatically when unconfigured
    expect(initial.defaultAppId).toBe("vscode");
    expect(initial.configuredAppId).toBeUndefined();

    // Open worktree directory in Ghostty and persist as default
    const openedGhostty = await service.openPath({
      path: worktreeDir,
      appId: "ghostty",
      setDefault: true,
    });
    expect(openedGhostty).toMatchObject({
      ok: true,
      path: worktreeDir,
      appId: "ghostty",
      label: "Ghostty",
    });
    expect(launches.at(-1)).toEqual({
      bin: "open",
      args: ["-a", path.join(appsDir, "Ghostty.app"), worktreeDir],
      waitForLauncher: true,
    });
    expect((await service.listTargets()).defaultAppId).toBe("ghostty");
    expect(configStore.read().openIn?.defaultApp).toBe("ghostty");

    // Alacritty uses `-na ... --args --working-directory` and resolves file -> parent dir
    await service.openPath({
      path: sampleFile,
      appId: "alacritty",
    });
    expect(launches.at(-1)).toEqual({
      bin: "open",
      args: [
        "-na",
        path.join(appsDir, "Alacritty.app"),
        "--args",
        "--working-directory",
        path.dirname(sampleFile),
      ],
      waitForLauncher: true,
    });

    // VS Code with file + line uses bundled CLI `-g file:line`
    await service.openPath({
      path: sampleFile,
      appId: "vscode",
      line: 42,
    });
    expect(launches.at(-1)).toEqual({
      bin: codeCli,
      args: ["-g", `${sampleFile}:42`],
      waitForLauncher: false,
    });

    // Finder directory opens folder directly; file or `reveal: true` uses `-R`
    await service.openPath({ path: worktreeDir, appId: "finder" });
    expect(launches.at(-1)).toEqual({
      bin: "open",
      args: [worktreeDir],
      waitForLauncher: true,
    });

    await service.openPath({ path: worktreeDir, appId: "finder", reveal: true });
    expect(launches.at(-1)).toEqual({
      bin: "open",
      args: ["-R", worktreeDir],
      waitForLauncher: true,
    });
  });

  it("rejects option-injection paths, missing paths, and uninstalled apps", async () => {
    const root = makeTempDir("mira-open-err-");
    const configStore = new MiraConfigStore(path.join(root, "config.yml"));
    const service = new OpenInService({
      getConfigStore: () => configStore,
      platform: "darwin",
      homeDir: root,
      macApplicationDirs: [path.join(root, "empty-apps")],
      pathEnv: "",
      executeLaunch: async () => {},
    });

    await expect(
      service.openPath({ path: "--dangerous-flag" }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" } satisfies Partial<AppError>);

    await expect(
      service.openPath({ path: path.join(root, "does-not-exist") }),
    ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" } satisfies Partial<AppError>);

    await expect(
      service.openPath({ path: root, appId: "nonexistent-editor" }),
    ).rejects.toMatchObject({
      code: "OPEN_APP_NOT_AVAILABLE",
    } satisfies Partial<AppError>);
  });

  it("exposes workspace.openTargets, workspace.open, workspace.setDefaultOpenApp, and config openIn.defaultApp over RPC", async () => {
    const root = makeTempDir("mira-open-rpc-");
    const appsDir = path.join(root, "Applications");
    fs.mkdirSync(path.join(appsDir, "Zed.app"), { recursive: true });
    fs.mkdirSync(path.join(appsDir, "Ghostty.app"), { recursive: true });

    const configStore = new MiraConfigStore(path.join(root, "config.yml"));
    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore, "test");

    const launched: LaunchCommandSpec[] = [];
    const customOpenIn = new OpenInService({
      getConfigStore: () => configStore,
      platform: "darwin",
      homeDir: root,
      macApplicationDirs: [appsDir],
      pathEnv: "",
      executeLaunch: async (spec) => {
        launched.push(spec);
      },
    });
    kernel.services.register("openIn", customOpenIn, "test");

    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });

    const targetsRes = (await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "workspace.openTargets",
      params: {},
    }))!;
    expect("result" in targetsRes && targetsRes.result).toMatchObject({
      defaultAppId: "zed",
    });

    const setRes = (await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "workspace.setDefaultOpenApp",
      params: { app: "ghostty" },
    }))!;
    expect("result" in setRes && setRes.result).toEqual({
      ok: true,
      configuredAppId: "ghostty",
      defaultAppId: "ghostty",
    });

    const cfgGet = (await router.handleRaw({
      jsonrpc: "2.0",
      id: 3,
      method: "config.get",
      params: { key: "openIn.defaultApp" },
    }))!;
    expect("result" in cfgGet && cfgGet.result).toEqual({
      key: "openIn.defaultApp",
      value: "ghostty",
    });

    const openRes = (await router.handleRaw({
      jsonrpc: "2.0",
      id: 4,
      method: "workspace.open",
      params: { path: root },
    }))!;
    expect("result" in openRes && openRes.result).toEqual({
      ok: true,
      path: root,
      appId: "ghostty",
      label: "Ghostty",
    });
    expect(launched).toHaveLength(1);

    const unsetRes = (await router.handleRaw({
      jsonrpc: "2.0",
      id: 5,
      method: "config.unset",
      params: { key: "openIn.defaultApp" },
    }))!;
    expect("result" in unsetRes && unsetRes.result).toMatchObject({
      ok: true,
      key: "openIn.defaultApp",
      removed: true,
    });
  });
});
