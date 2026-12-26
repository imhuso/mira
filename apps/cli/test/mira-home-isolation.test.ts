import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_KEYCHAIN_SERVICE,
  InMemorySecretBackend,
  MiraConfigStore,
  RoleRegistry,
  WorkspaceCapabilityService,
  defaultCommandsDirs,
  inferMiraHomeDir,
  loadRolePrompt,
  resolveDefaultMiraConfigPath,
  resolveDefaultMiraTrustPath,
  resolveDefaultWorktreeDir,
  resolveKeychainServiceName,
  resolveLayeredConfigService,
  resolveMiraHomeDir,
  resolveRuntimeHomeDir,
} from "@mira/app";
import { createKernel, defaultExternalPluginsDir } from "@mira/kernel";
import { defaultMiraDimHome, DimRuntime } from "@mira/runtime-dim";
import { defaultMiraPiAgentDir, PiRuntime } from "@mira/runtime-pi";
import { defaultMiraSqlitePath, SqliteStore } from "@mira/store-sqlite";
import { defaultRunFilePath } from "../src/run-file.ts";
import {
  extractReferencedSecretIds,
  rewriteConfigYamlPaths,
  seedDevHome,
} from "../../../scripts/dev-seed.ts";

const ENV_KEYS = [
  "MIRA_HOME",
  "MIRA_RUN_FILE",
  "MIRA_STORE_PATH",
  "MIRA_CONFIG_PATH",
  "MIRA_PLUGINS_PATH",
] as const;

const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> =
  {};
for (const key of ENV_KEYS) {
  originalEnv[key] = process.env[key];
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(
  updates: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
): void {
  for (const key of ENV_KEYS) {
    if (key in updates) {
      const val = updates[key];
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const prev = originalEnv[key];
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MIRA_HOME path derivation & precedence", () => {
  it("falls back to ~/.mira when MIRA_HOME and fine-grained envs are unset", () => {
    setEnv({
      MIRA_HOME: undefined,
      MIRA_RUN_FILE: undefined,
      MIRA_STORE_PATH: undefined,
      MIRA_CONFIG_PATH: undefined,
      MIRA_PLUGINS_PATH: undefined,
    });
    const defaultHome = path.join(os.homedir(), ".mira");

    expect(resolveMiraHomeDir()).toBe(defaultHome);
    expect(resolveDefaultWorktreeDir()).toBe(path.join(defaultHome, "worktrees"));
    expect(resolveDefaultMiraConfigPath()).toBe(path.join(defaultHome, "config.yml"));
    expect(resolveDefaultMiraTrustPath()).toBe(path.join(defaultHome, "trust.yml"));
    expect(defaultRunFilePath()).toBe(path.join(defaultHome, "run", "core.json"));
    expect(defaultMiraSqlitePath()).toBe(path.join(defaultHome, "state.sqlite"));
    expect(defaultMiraPiAgentDir()).toBe(path.join(defaultHome, "pi"));
    expect(defaultMiraDimHome()).toBe(path.join(defaultHome, "runtimes", "dim"));
    expect(resolveRuntimeHomeDir("dim")).toBe(
      path.join(defaultHome, "runtimes", "dim"),
    );
    expect(defaultExternalPluginsDir()).toBe(path.join(defaultHome, "plugins"));
    expect(defaultCommandsDirs()).toEqual([
      ".mira/commands",
      path.join(defaultHome, "commands"),
    ]);
  });

  it("derives all paths from MIRA_HOME when set", () => {
    const customHome = makeTempDir("mira-home-test-");
    setEnv({
      MIRA_HOME: customHome,
      MIRA_RUN_FILE: undefined,
      MIRA_STORE_PATH: undefined,
      MIRA_CONFIG_PATH: undefined,
      MIRA_PLUGINS_PATH: undefined,
    });

    expect(resolveMiraHomeDir()).toBe(customHome);
    expect(resolveDefaultWorktreeDir()).toBe(path.join(customHome, "worktrees"));
    expect(resolveDefaultMiraConfigPath()).toBe(path.join(customHome, "config.yml"));
    expect(resolveDefaultMiraTrustPath()).toBe(path.join(customHome, "trust.yml"));
    expect(defaultRunFilePath()).toBe(path.join(customHome, "run", "core.json"));
    expect(defaultMiraSqlitePath()).toBe(path.join(customHome, "state.sqlite"));
    expect(defaultMiraPiAgentDir()).toBe(path.join(customHome, "pi"));
    expect(defaultMiraDimHome()).toBe(path.join(customHome, "runtimes", "dim"));
    expect(resolveRuntimeHomeDir("dim")).toBe(
      path.join(customHome, "runtimes", "dim"),
    );
    expect(defaultExternalPluginsDir()).toBe(path.join(customHome, "plugins"));
    expect(defaultCommandsDirs()).toEqual([
      ".mira/commands",
      path.join(customHome, "commands"),
    ]);

    // loadRolePrompt reads from MIRA_HOME/roles
    const rolesDir = path.join(customHome, "roles");
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.writeFileSync(path.join(rolesDir, "iso-role.md"), "isolated role prompt", "utf8");
    const emptyCwd = makeTempDir("mira-cwd-");
    expect(loadRolePrompt("iso-role", emptyCwd)).toBe("isolated role prompt");
  });

  it("honors explicit parameter > fine-grained env > MIRA_HOME > ~/.mira", () => {
    const customHome = makeTempDir("mira-home-prio-");
    const explicitRun = path.join(customHome, "custom-run.json");
    const explicitStore = path.join(customHome, "custom-state.sqlite");
    const explicitConfig = path.join(customHome, "custom-config.yml");
    const paramStore = path.join(customHome, "param-state.sqlite");
    const paramPi = path.join(customHome, "param-pi");
    const paramDim = path.join(customHome, "param-dim");

    setEnv({
      MIRA_HOME: customHome,
      MIRA_RUN_FILE: explicitRun,
      MIRA_STORE_PATH: explicitStore,
      MIRA_CONFIG_PATH: explicitConfig,
    });

    expect(defaultRunFilePath()).toBe(explicitRun);
    expect(defaultMiraSqlitePath()).toBe(explicitStore);
    expect(resolveDefaultMiraConfigPath()).toBe(explicitConfig);

    // Explicit constructor options beat env vars
    const store = new SqliteStore({ filename: paramStore });
    try {
      expect(store.filename).toBe(paramStore);
    } finally {
      store.close();
    }

    const pi = new PiRuntime({ agentDir: paramPi });
    expect((pi as unknown as { agentDir: string }).agentDir).toBe(paramPi);

    const dim = new DimRuntime({ homeDir: paramDim });
    expect((dim as unknown as { homeDir: string }).homeDir).toBe(paramDim);

    expect(
      resolveRuntimeHomeDir("dim", {
        homeDir: paramDim,
        version: "0.0.1",
        platforms: {},
      }),
    ).toBe(paramDim);
  });

  it("does not reverse-infer user home from basename === '.mira'", () => {
    const devHome = makeTempDir("mira-dev-non-dotmira-");
    setEnv({ MIRA_HOME: devHome });
    const configPath = path.join(devHome, "config.yml");
    const configStore = new MiraConfigStore(configPath);
    const kernel = createKernel();

    expect(inferMiraHomeDir(configPath)).toBe(devHome);

    const roles = new RoleRegistry(kernel, { configStore });
    expect((roles as unknown as { homeDir: string }).homeDir).toBe(os.homedir());
    expect((roles as unknown as { miraHomeDir: string }).miraHomeDir).toBe(devHome);

    const caps = new WorkspaceCapabilityService(kernel, { configStore });
    try {
      expect((caps as unknown as { homeDir: string }).homeDir).toBe(os.homedir());
      expect((caps as unknown as { miraHomeDir: string }).miraHomeDir).toBe(devHome);
    } finally {
      caps.dispose();
    }

    const layered = resolveLayeredConfigService(configStore);
    expect(layered.miraHomeDir).toBe(devHome);
  });
});

describe("keychain service name derivation", () => {
  it("returns com.mira.desktop for default ~/.mira and derives suffix for other homes", () => {
    setEnv({ MIRA_HOME: undefined });
    expect(resolveKeychainServiceName()).toBe(DEFAULT_KEYCHAIN_SERVICE);
    expect(
      resolveKeychainServiceName(path.join(os.homedir(), ".mira")),
    ).toBe("com.mira.desktop");

    expect(
      resolveKeychainServiceName(path.join(os.homedir(), ".mira-dev")),
    ).toBe("com.mira.desktop.mira-dev");

    setEnv({ MIRA_HOME: path.join(os.homedir(), ".mira-dev") });
    expect(resolveKeychainServiceName()).toBe("com.mira.desktop.mira-dev");

    setEnv({ MIRA_HOME: "/tmp/mira-smoke-xyz123" });
    expect(resolveKeychainServiceName()).toBe(
      "com.mira.desktop.mira-smoke-xyz123",
    );
  });
});

describe("dev:seed copy/exclude, path rewrite, backup & secrets", () => {
  it("rewrites only source home paths in YAML and preserves user project paths", () => {
    const userHome = "/Users/tester";
    const sourceHome = "/Users/tester/.mira";
    const targetHome = "/Users/tester/.mira-dev";
    const input = [
      "worktreeDir: ~/.mira/worktrees",
      "defaultWorkspace: /Users/tester/Workspace/my-repo",
      "otherPath: ~/.mira-other/foo",
      "projects:",
      "  /Users/tester/.mira/test-workspace:",
      "    worktreeDir: /Users/tester/.mira/worktrees/custom",
      "commands:",
      "  dirs:",
      "    - .mira/commands",
      "    - ~/.mira/commands",
    ].join("\n");

    const out = rewriteConfigYamlPaths(input, sourceHome, targetHome, userHome);
    expect(out).toContain("worktreeDir: ~/.mira-dev/worktrees");
    expect(out).toContain("defaultWorkspace: /Users/tester/Workspace/my-repo");
    expect(out).toContain("otherPath: ~/.mira-other/foo");
    expect(out).toContain("/Users/tester/.mira-dev/worktrees/custom");
    expect(out).toContain("~/.mira-dev/commands");
  });

  it("extracts referenced secret:// IDs only", () => {
    const ids = extractReferencedSecretIds([
      "key: secret://magpie-key\nother: plaintext\nbot: secret://telegram/bot-token",
    ]);
    expect(ids).toEqual(["magpie-key", "telegram/bot-token"]);
  });

  it("copies allowlisted files, excludes state, rewrites paths, copies referenced secrets, and backs up on re-seed", async () => {
    const fakeUserHome = makeTempDir("mira-seed-user-");
    const sourceHome = path.join(fakeUserHome, ".mira");
    const targetHome = path.join(fakeUserHome, ".mira-dev");

    // Populate sourceHome with allowlisted + excluded files
    fs.mkdirSync(path.join(sourceHome, "agents"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "roles"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "commands"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "skills", "demo"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "plugins", "ext1"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "pi", "sessions"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "runtimes", "dim", "bin"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "runtimes", "dim", "rust"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "run"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "worktrees", "wt1"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "attachments"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "tmp"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "patches"), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, "memory"), { recursive: true });

    fs.writeFileSync(
      path.join(sourceHome, "config.yml"),
      [
        `worktreeDir: ${sourceHome}/worktrees`,
        `defaultWorkspace: ${fakeUserHome}/projects/app`,
        "models:",
        "  providers:",
        "    - id: custom",
        "      key: secret://used-provider-key",
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceHome, "plugins.yml"),
      "plugins:\n  telegram:\n    token: secret://used-bot-token\n",
      "utf8",
    );
    fs.writeFileSync(path.join(sourceHome, "AGENTS.md"), "# global agents\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "agents", "coder.md"), "coder\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "roles", "reviewer.md"), "reviewer\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "commands", "ship.md"), "ship\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "skills", "demo", "SKILL.md"), "demo\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "plugins", "ext1", "index.ts"), "export default {};\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "pi", "auth.json"), '{"ok":true}\n', "utf8");
    fs.writeFileSync(path.join(sourceHome, "pi", "models.json"), '{"models":[]}\n', "utf8");
    fs.writeFileSync(path.join(sourceHome, "pi", "sessions", "s1.jsonl"), "{}\n", "utf8");
    fs.writeFileSync(path.join(sourceHome, "pi", "cache.db"), "db", "utf8");
    fs.writeFileSync(path.join(sourceHome, "runtimes", "dim", "bin", "dimcode"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(sourceHome, "runtimes", "dim", "manifest.json"), '{"version":"1"}\n', "utf8");
    fs.writeFileSync(path.join(sourceHome, "runtimes", "dim", "dimcode.sqlite"), "dim-state", "utf8");
    fs.writeFileSync(path.join(sourceHome, "runtimes", "dim", "rust", "app.sock"), "sock", "utf8");
    fs.writeFileSync(path.join(sourceHome, "state.sqlite"), "prod-state", "utf8");
    fs.writeFileSync(path.join(sourceHome, "run", "core.json"), '{"port":43190}', "utf8");
    fs.writeFileSync(path.join(sourceHome, "worktrees", "wt1", "a.txt"), "wt", "utf8");
    fs.writeFileSync(path.join(sourceHome, "attachments", "img.png"), "png", "utf8");
    fs.writeFileSync(path.join(sourceHome, "tmp", "t.log"), "log", "utf8");
    fs.writeFileSync(path.join(sourceHome, "patches", "p.diff"), "diff", "utf8");
    fs.writeFileSync(path.join(sourceHome, "memory", "MEMORY.md"), "- prod mem\n", "utf8");

    const sourceSecrets = new InMemorySecretBackend();
    await sourceSecrets.set("used-provider-key", "sk-123");
    await sourceSecrets.set("used-bot-token", "bot-456");
    await sourceSecrets.set("unused-secret", "should-not-copy");
    const targetSecrets = new InMemorySecretBackend();

    const first = await seedDevHome({
      sourceHome,
      targetHome,
      userHome: fakeUserHome,
      timestamp: "20261206-010000",
      copySecrets: true,
      sourceSecretBackend: sourceSecrets,
      targetSecretBackend: targetSecrets,
    });

    // Included files exist
    expect(fs.existsSync(path.join(targetHome, "config.yml"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "plugins.yml"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "agents", "coder.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "roles", "reviewer.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "commands", "ship.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "skills", "demo", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "plugins", "ext1", "index.ts"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "pi", "auth.json"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "pi", "models.json"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "runtimes", "dim", "bin", "dimcode"))).toBe(true);
    expect(fs.existsSync(path.join(targetHome, "runtimes", "dim", "manifest.json"))).toBe(true);

    // Excluded files/dirs do NOT exist
    expect(fs.existsSync(path.join(targetHome, "state.sqlite"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "run"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "worktrees"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "attachments"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "tmp"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "patches"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "memory"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "pi", "sessions"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "pi", "cache.db"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "runtimes", "dim", "dimcode.sqlite"))).toBe(false);
    expect(fs.existsSync(path.join(targetHome, "runtimes", "dim", "rust"))).toBe(false);

    // Path rewriting in config.yml
    const devConfig = fs.readFileSync(path.join(targetHome, "config.yml"), "utf8");
    expect(devConfig).toContain(`worktreeDir: ${targetHome}/worktrees`);
    expect(devConfig).toContain(`defaultWorkspace: ${fakeUserHome}/projects/app`);

    // Only referenced secrets copied
    expect(first.copiedSecrets).toEqual(["used-bot-token", "used-provider-key"]);
    expect(await targetSecrets.get("used-provider-key")).toBe("sk-123");
    expect(await targetSecrets.get("used-bot-token")).toBe("bot-456");
    expect(await targetSecrets.get("unused-secret")).toBeUndefined();

    // Re-seeding backs up existing target files and NEVER touches target state.sqlite
    fs.writeFileSync(path.join(targetHome, "state.sqlite"), "dev-state-untouched", "utf8");
    fs.writeFileSync(path.join(targetHome, "config.yml"), "old: dev\n", "utf8");

    const second = await seedDevHome({
      sourceHome,
      targetHome,
      userHome: fakeUserHome,
      timestamp: "20261206-020000",
      copySecrets: true,
      sourceSecretBackend: sourceSecrets,
      targetSecretBackend: targetSecrets,
    });

    expect(
      fs.readFileSync(
        path.join(targetHome, "config.yml.bak-20261206-020000"),
        "utf8",
      ),
    ).toBe("old: dev\n");
    expect(second.backedUpFiles).toContain(
      path.join(targetHome, "config.yml.bak-20261206-020000"),
    );
    expect(fs.readFileSync(path.join(targetHome, "state.sqlite"), "utf8")).toBe(
      "dev-state-untouched",
    );
    expect(
      fs.existsSync(path.join(targetHome, "state.sqlite.bak-20261206-020000")),
    ).toBe(false);

    // Refuses to seed onto itself
    await expect(
      seedDevHome({ sourceHome, targetHome: sourceHome, userHome: fakeUserHome }),
    ).rejects.toThrow(/Refusing to seed Mira home onto itself/);
  });
});

describe("serve --self-check config isolation", () => {
  it("dry-runs against copied config.yml and plugins.yml without mutating real MIRA_HOME config", async () => {
    const tmpHome = makeTempDir("mira-selfcheck-isolation-");
    const configPath = path.join(tmpHome, "config.yml");
    const pluginsPath = path.join(tmpHome, "plugins.yml");

    const initialConfig = [
      "theme: light",
      "remote:",
      "  enabled: true",
      "  port: 44192",
      "remoteControl:",
      "  approvalRemote: 'off'",
      "presence:",
      "  awayAfterMinutes: 25",
      "changeGate:",
      "  mode: enforce",
      "secretary:",
      "  maxRunning: 5",
      "tools:",
      "  bash:",
      "    rtk: false",
      "  webSearch:",
      "    provider: searxng",
      "",
    ].join("\n");
    const initialPlugins = "plugins: {}\n";
    fs.writeFileSync(configPath, initialConfig, "utf8");
    fs.writeFileSync(pluginsPath, initialPlugins, "utf8");

    const configStatBefore = fs.statSync(configPath);
    const pluginsStatBefore = fs.statSync(pluginsPath);
    const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

    const { exitCode, stdout, stderr } = await new Promise<{
      exitCode: number | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn("bun", [cliEntry, "serve", "--self-check"], {
        env: {
          ...process.env,
          MIRA_HOME: tmpHome,
          TMPDIR: os.tmpdir(),
        },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code, stdout: out, stderr: err }));
    });

    expect(exitCode, `stderr: ${stderr}`).toBe(0);
    const eventLine = stdout
      .trim()
      .split("\n")
      .find((line: string) => line.includes('"core.self_check"'));
    expect(eventLine).toBeDefined();
    const parsed = JSON.parse(eventLine!) as { ok?: boolean };
    expect(parsed.ok).toBe(true);

    // Real config.yml and plugins.yml must remain completely untouched
    expect(fs.readFileSync(configPath, "utf8")).toBe(initialConfig);
    expect(fs.readFileSync(pluginsPath, "utf8")).toBe(initialPlugins);
    expect(fs.statSync(configPath).ino).toBe(configStatBefore.ino);
    expect(fs.statSync(configPath).mtimeMs).toBe(configStatBefore.mtimeMs);
    expect(fs.statSync(pluginsPath).ino).toBe(pluginsStatBefore.ino);
    expect(fs.statSync(pluginsPath).mtimeMs).toBe(pluginsStatBefore.mtimeMs);
  }, 30_000);
});
