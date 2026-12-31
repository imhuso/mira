import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSecretService, InMemorySecretBackend } from "@mira/app";
import type { CommandMetadata } from "@mira/ui-api";
import type { AgentRuntime, Disposable, ModelInfo, RuntimeModelProvider, RuntimeSession } from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  executeCli,
  parseCommandArgs,
  readCoreRunFile,
  runCli,
  startCore,
} from "../src/index.ts";

function createStubRuntime(): AgentRuntime {
  return {
    id: "stub",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "stub", sessionId: "ws-sess-1" },
        async *prompt(input) {
          yield { type: "text.delta", text: `echo:${input.text}` };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "stub-1", name: "Stub 1", provider: "stub" }];
    },
    supportedApis() {
      return [];
    },
  };
}

function expectUpgradeRejection(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once("open", () => {
      ws.close();
      reject(new Error("Expected WebSocket upgrade to be rejected, but it opened"));
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", () => {
      // Handled via unexpected-response when server replies with HTTP status.
    });
  });
}

describe("@mira/cli", () => {
  it("starts Mira Core on a fresh install without secretary or IM channels, with in-app notifications only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-fresh-install-"));
    try {
      const core = await startCore({
        runtime: createStubRuntime(),
        configPath: join(dir, "plugins.yml"),
        miraConfigPath: join(dir, "config.yml"),
        runFilePath: false,
        externalPluginDirs: false,
      });
      try {
        const plugins = core.kernel.listPlugins();
        expect(plugins.map((p) => p.id).sort()).toEqual([
          "ecosystem-discovery",
          "github-issues",
          "issue-board",
          "issue-local",
          "memory-file",
          "models-custom",
          "models-pi",
          "privacy-model",
          "privacy-rules",
          "skin-mira",
          "skins-local",
          "task-flow",
          "web-search",
          "word-completion",
        ]);
        expect(plugins.every((p) => p.builtin)).toBe(true);
        expect(plugins.filter((p) => !p.enabled).map((p) => p.id)).toEqual([
          "task-flow",
          "word-completion",
          "skins-local",
        ]);
        expect(plugins.every((p) => !p.enabled || p.state === "active")).toBe(true);
        expect(core.kernel.services.has("runtime")).toBe(true);
        expect(core.kernel.services.has("models")).toBe(true);

        const secStatus = (await core.router.dispatch("secretary.status", {})) as {
          enabled: boolean;
        };
        expect(secStatus.enabled).toBe(false);
        await expect(core.router.dispatch("secretary.open", {})).rejects.toMatchObject({
          code: "SECRETARY_DISABLED",
        });

        const channels = (await core.router.dispatch("notification.channels", {})) as unknown[];
        expect(channels).toEqual([]);
        const delivered = await core.router.notifications.notify({
          source: "test",
          title: "In-app check",
          message: "Works without external channels",
          tone: "default",
          level: "info",
        });
        expect(delivered.desktop).toBe(true);
        expect(delivered.channels).toEqual([]);
      } finally {
        await core.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("migrates v2 plugins.yml to v3, preserves uninstalled secretary enabled state, and activates it once installed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-v2-upgrade-"));
    const extDir = join(dir, "plugins");
    const start = () =>
      startCore({
        runtime: createStubRuntime(),
        configPath: join(dir, "plugins.yml"),
        miraConfigPath: join(dir, "config.yml"),
        runFilePath: false,
        externalPluginDirs: [extDir],
      });
    try {
      await writeFile(
        join(dir, "plugins.yml"),
        [
          "schemaVersion: 2",
          "plugins:",
          "  - id: weixin",
          "    enabled: false",
          "  - id: telegram",
          "    config:",
          "      mode: poll",
        ].join("\n"),
        "utf8",
      );
      const core = await start();
      try {
        expect(core.kernel.getPluginRecord("secretary")).toBeUndefined();
        expect(core.kernel.getPluginRecord("telegram")).toBeUndefined();
        expect(core.kernel.getPluginRecord("weixin")).toBeUndefined();
        expect(core.kernel.getPluginConfigOverride("telegram")).toEqual({ mode: "poll" });
        expect(
          ((await core.router.dispatch("secretary.status", {})) as { enabled: boolean }).enabled,
        ).toBe(false);
        // Persisting another plugin toggle must keep the saved enabled entry for uninstalled secretary.
        await core.router.dispatch("plugin.disable", { id: "github-issues" });
      } finally {
        await core.dispose();
      }
      const persisted = await readFile(join(dir, "plugins.yml"), "utf8");
      expect(persisted).toContain("schemaVersion: 3");
      expect(persisted).toMatch(/id: telegram\n\s+enabled: true\n\s+config:\n\s+mode: poll/);
      expect(persisted).toMatch(/id: weixin\n\s+enabled: false/);
      expect(persisted).toMatch(/id: secretary\n\s+enabled: true/);

      // Second startup while still uninstalled keeps the saved enabled entry untouched.
      const stillUninstalled = await start();
      try {
        expect(stillUninstalled.kernel.getPluginRecord("secretary")).toBeUndefined();
        expect(
          ((await stillUninstalled.router.dispatch("secretary.status", {})) as { enabled: boolean })
            .enabled,
        ).toBe(false);
      } finally {
        await stillUninstalled.dispose();
      }

      // Installing an external secretary plugin activates immediately using the preserved enabled entry.
      await mkdir(join(extDir, "secretary"), { recursive: true });
      await writeFile(
        join(extDir, "secretary", "index.mjs"),
        [
          "export default {",
          '  id: "secretary",',
          "  builtin: false,",
          '  api: "^1",',
          '  apply(ctx) { ctx.contribute("secretary", { id: "secretary" }); },',
          "};",
        ].join("\n"),
        "utf8",
      );
      const installed = await start();
      try {
        expect(installed.kernel.getPluginRecord("secretary")).toMatchObject({
          builtin: false,
          enabled: true,
          state: "active",
        });
        expect(
          ((await installed.router.dispatch("secretary.status", {})) as { enabled: boolean })
            .enabled,
        ).toBe(true);
      } finally {
        await installed.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps saved state for a plugin that is no longer bundled and applies it once installed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-unbundled-plugin-"));
    const start = () =>
      startCore({
        runtime: createStubRuntime(),
        configPath: join(dir, "plugins.yml"),
        miraConfigPath: join(dir, "config.yml"),
        runFilePath: false,
        externalPluginDirs: [join(dir, "plugins")],
      });
    try {
      await writeFile(
        join(dir, "plugins.yml"),
        "schemaVersion: 2\nplugins:\n  - id: memory-hindsight\n    enabled: true\n    config:\n      bank: b1\n",
        "utf8",
      );
      const without = await start();
      try {
        expect(without.kernel.getPluginRecord("memory-hindsight")).toBeUndefined();
        await without.router.dispatch("plugin.disable", { id: "github-issues" });
      } finally {
        await without.dispose();
      }

      await mkdir(join(dir, "plugins", "memory-hindsight"), { recursive: true });
      await writeFile(
        join(dir, "plugins", "memory-hindsight", "index.mjs"),
        'export default { id: "memory-hindsight", api: "^1", apply() {} };',
        "utf8",
      );
      const installed = await start();
      try {
        expect(installed.kernel.getPluginRecord("memory-hindsight")).toMatchObject({
          builtin: false,
          enabled: true,
          state: "active",
        });
        expect(installed.kernel.getPluginConfigOverride("memory-hindsight")).toEqual({ bank: "b1" });
      } finally {
        await installed.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("injects caller shell cwd for repository-scoped github commands when --cwd is omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-github-cwd-"));
    const core = await startCore({
      runtime: createStubRuntime(),
      miraConfigPath: join(dir, "config.yml"),
      runFilePath: false,
    });
    try {
      const commands = (await core.router.dispatch("commands.list", {})) as CommandMetadata[];
      const cases: ReadonlyArray<{ readonly id: string; readonly argv: readonly string[] }> = [
        { id: "github.sync", argv: ["sync"] },
        { id: "github.issues", argv: ["issues"] },
        { id: "github.start", argv: ["start", "1"] },
        { id: "github.triage", argv: ["triage", "1"] },
        { id: "github.start-auto", argv: ["start-auto"] },
        { id: "github.start-batch", argv: ["start-batch", "1"] },
        { id: "github.configure", argv: ["configure", "1"] },
        { id: "github.done", argv: ["done", "1"] },
        { id: "github.reopen", argv: ["reopen", "1"] },
        { id: "github.show", argv: ["show", "1"] },
        { id: "github.pr", argv: ["pr", "1"] },
        { id: "github.claim.status", argv: ["claim", "status"] },
        { id: "github.claim.acquire", argv: ["claim", "acquire", "1"] },
        { id: "github.claim.handover", argv: ["claim", "handover", "1"] },
        { id: "github.claim.release", argv: ["claim", "release", "1"] },
        { id: "github.overlap", argv: ["overlap", "src/index.ts"] },
        { id: "github.status-label", argv: ["status-label", "1", "ready"] },
        { id: "github.policy.get", argv: ["policy", "get"] },
        { id: "github.policy.set", argv: ["policy", "set"] },
        { id: "github.policy.reset", argv: ["policy", "reset"] },
        { id: "github.preflight", argv: ["preflight"] },
        { id: "github.merge-gate", argv: ["merge-gate", "1"] },
        { id: "github.merge-gate.request", argv: ["merge-gate", "request", "1"] },
        { id: "github.review", argv: ["review", "1"] },
        { id: "github.review.approve", argv: ["review", "approve", "1"] },
      ];

      for (const { id, argv } of cases) {
        const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
        const code = await runCli(["github", ...argv, "--json"], {
          runFilePath: join(dir, "nonexistent-run.json"),
          io: { stdout: () => {}, stderr: () => {} },
          startHeadlessCore: async () => ({
            async dispatch(method: string, params?: unknown) {
              if (method === "commands.list") return commands;
              calls.push({ method, params });
              return { ok: true };
            },
            async dispose() {},
          }),
        });
        expect(code, `mira github ${argv.join(" ")} should succeed`).toBe(0);
        expect(calls, `mira github ${argv.join(" ")} should dispatch once`).toHaveLength(1);
        expect(calls[0]!.method).toBe(id);
        expect(calls[0]!.params).toMatchObject({ cwd: process.cwd() });
      }
    } finally {
      await core.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves JSON-RPC 2.0 commands and streams session events over authenticated WebSocket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-ws-test-"));
    try {
    const core = await startCore({
      runtime: createStubRuntime(),
      miraConfigPath: join(dir, "config.yml"),
      listen: true,
      port: 0,
      runFilePath: false,
    });
    expect(core.server).toBeDefined();
    expect(core.server!.token.length).toBeGreaterThanOrEqual(32);

    const healthRes = await fetch(`${core.server!.url}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { status?: string; pid?: number };
    expect(healthJson.status).toBe("ok");
    expect(healthJson.pid).toBe(process.pid);

    const optOutWs = new WebSocket(core.server!.wsUrl, {
      headers: {
        Authorization: `Bearer ${core.server!.token}`,
        "X-Mira-Subscribe-Events": "0",
      },
    });
    await new Promise<void>((resolve, reject) => {
      optOutWs.once("open", () => resolve());
      optOutWs.once("error", reject);
    });
    const optOutMessages: unknown[] = [];
    optOutWs.on("message", (data) => {
      optOutMessages.push(JSON.parse(String(data)));
    });

    const ws = new WebSocket(core.server!.wsUrl, {
      headers: { Authorization: `Bearer ${core.server!.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const messages: unknown[] = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(String(data)));
    });

    const rpc = (id: number, method: string, params?: unknown) =>
      new Promise<any>((resolve) => {
        const onMsg = (data: WebSocket.RawData) => {
          const msg = JSON.parse(String(data));
          if (msg.id === id) {
            ws.off("message", onMsg);
            resolve(msg);
          }
        };
        ws.on("message", onMsg);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });

    const info = await rpc(1, "core.info");
    expect(info.result.runtimeId).toBe("stub");

    const created = await rpc(2, "session.create", {
      cwd: "/tmp/ws-test",
      model: { id: "stub-1" },
    });
    expect(created.result.id).toBe("ws-sess-1");

    const prompted = await rpc(3, "session.prompt", {
      sessionId: "ws-sess-1",
      text: "hello",
      wait: true,
    });
    expect(prompted.result).toEqual({ ok: true });

    const streamedText = messages.find(
      (m: any) =>
        m.method === "event" &&
        m.params?.topic === "session.event" &&
        m.params?.payload?.event?.type === "text.delta",
    ) as any;
    expect(streamedText?.params?.payload?.event?.text).toBe("echo:hello");
    expect(optOutMessages).toHaveLength(0);

    optOutWs.close();
    ws.close();
    await core.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unauthenticated, wrong-token, and disallowed-Origin WebSocket connections", async () => {
    const core = await startCore({
      runtime: createStubRuntime(),
      listen: true,
      port: 0,
      runFilePath: false,
    });
    const { wsUrl, token } = core.server!;

    // No token -> 401
    expect(await expectUpgradeRejection(wsUrl)).toBe(401);

    // Wrong token -> 401
    expect(
      await expectUpgradeRejection(`${wsUrl}?token=wrong-token`),
    ).toBe(401);

    // Disallowed Origin even with valid token -> 403
    expect(
      await expectUpgradeRejection(`${wsUrl}?token=${token}`, {
        headers: { Origin: "https://evil.example.com" },
      }),
    ).toBe(403);

    // Allowed tauri://localhost Origin with query token -> succeeds
    const wsTauri = new WebSocket(`${wsUrl}?token=${token}`, {
      headers: { Origin: "tauri://localhost" },
    });
    await new Promise<void>((resolve, reject) => {
      wsTauri.once("open", () => resolve());
      wsTauri.once("error", reject);
    });
    wsTauri.close();

    // Allowed localhost Origin with query token -> succeeds
    const wsLocal = new WebSocket(`${wsUrl}?token=${token}`, {
      headers: { Origin: "http://localhost:1420" },
    });
    await new Promise<void>((resolve, reject) => {
      wsLocal.once("open", () => resolve());
      wsLocal.once("error", reject);
    });
    wsLocal.close();

    await core.dispose();
  });

  it("enforces maxPayload limit on WebSocket frames", async () => {
    const core = await startCore({
      runtime: createStubRuntime(),
      listen: true,
      port: 0,
      maxPayload: 256,
      runFilePath: false,
    });
    const { wsUrl, token } = core.server!;

    const ws = new WebSocket(`${wsUrl}?token=${token}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const closeCode = await new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "core.info", params: { pad: "x".repeat(1024) } }));
    });
    expect(closeCode).toBe(1009);

    await core.dispose();
  });

  it("writes Core run file with 0600 permissions and cleans it up on dispose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-run-test-"));
    const runFile = join(dir, "run", "core.json");
    try {
      const core = await startCore({
        runtime: createStubRuntime(),
        listen: true,
        port: 0,
        runFilePath: runFile,
      });

      const info = await readCoreRunFile(runFile);
      expect(info).not.toBeNull();
      expect(info!.wsUrl).toBe(core.server!.wsUrl);
      expect(info!.token).toBe(core.server!.token);
      expect(info!.pid).toBe(process.pid);

      if (process.platform !== "win32") {
        const st = await stat(runFile);
        expect(st.mode & 0o777).toBe(0o600);
      }

      await core.dispose();
      expect(await readCoreRunFile(runFile)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports registry-driven `mira <domain> <action>` CLI with --help, --json, headless & daemon modes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-parity-"));
    const runFile = join(dir, "core.json");

    const captureIo = () => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          stdout: (line: string) => out.push(line),
          stderr: (line: string) => err.push(line),
        },
      };
    };

    try {
      // 1. Headless mode (no daemon running): --help lists domains/actions from registry
      const helpCapture = captureIo();
      const helpCode = await executeCli(["--help"], {
        runFilePath: runFile,
        runtime: createStubRuntime(),
        io: helpCapture.io,
      });
      expect(helpCode).toBe(0);
      expect(helpCapture.out.join("\n")).toContain("session");
      expect(helpCapture.out.join("\n")).toContain("prompt");

      // 2. Headless `mira commands list --json` returns all registered commands,
      //    and every registered command can be parsed by CLI arg parser.
      const listCapture = captureIo();
      const listCode = await executeCli(["commands", "list", "--json"], {
        runFilePath: runFile,
        runtime: createStubRuntime(),
        io: listCapture.io,
      });
      expect(listCode).toBe(0);
      const commands = JSON.parse(listCapture.out.join("\n")) as Array<{
        id: string;
        domain: string;
        action: string;
        inputSchema: { required?: string[] };
      }>;
      expect(commands.length).toBeGreaterThanOrEqual(10);
      for (const cmd of commands) {
        expect(cmd.id).toBe(`${cmd.domain}.${cmd.action}`);
        // Parsing with --help must succeed for every command in the registry.
        const parsed = parseCommandArgs(cmd as any, ["--help"]);
        expect(parsed.help).toBe(true);
      }

      // 3. Running daemon mode: CLI discovers token from runFile and shares state!
      const core = await startCore({
        runtime: createStubRuntime(),
        miraConfigPath: join(dir, "config.yml"),
        listen: true,
        port: 0,
        runFilePath: runFile,
      });

      const tierCode = await executeCli(
        ["model", "tier", "set", "default", "stub-1", "--json"],
        { runFilePath: runFile, io: captureIo().io },
      );
      expect(tierCode).toBe(0);

      const createCapture = captureIo();
      const createCode = await executeCli(
        ["session", "create", "/tmp/cli-ws", "--json"],
        { runFilePath: runFile, io: createCapture.io },
      );
      expect(createCode).toBe(0);
      const created = JSON.parse(createCapture.out.join("\n"));
      expect(created.id).toBe("ws-sess-1");

      // Daemon itself now has the session created by CLI!
      expect(core.sessions.getSession("ws-sess-1")?.cwd).toBe("/tmp/cli-ws");

      const promptCapture = captureIo();
      const promptCode = await executeCli(
        ["session", "prompt", "ws-sess-1", "hi from cli", "--wait", "--json"],
        { runFilePath: runFile, io: promptCapture.io },
      );
      expect(promptCode).toBe(0);
      expect(JSON.parse(promptCapture.out.join("\n"))).toEqual({ ok: true });

      await core.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("finds an action regardless of hyphens and case, and still rejects unknown ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-spelling-"));
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await executeCli([...argv, "--help"], {
        runFilePath: join(dir, "core.json"),
        runtime: createStubRuntime(),
        io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
      });
      return { code, text: out.join("\n") };
    };
    for (const action of ["resumeAll", "resume-all", "resumeall"]) {
      const { code, text } = await run("automation", action);
      expect(code).toBe(0);
      expect(text).toContain("Usage: mira automation resumeAll");
    }
    expect((await run("autopilot", "setBatchSize")).text).toContain("Usage: mira autopilot set-batch-size");
    expect((await run("automation", "resume-everything")).text).toContain("Unknown action");
    await rm(dir, { recursive: true, force: true });
  });

  it("enforces command parity: desktop UI source contains zero raw client.call() invocations", async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const desktopSrc = join(testDir, "..", "..", "desktop", "src");

    const collect = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const out: string[] = [];
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...(await collect(full)));
        } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
          out.push(full);
        }
      }
      return out;
    };

    const files = await collect(desktopSrc);
    const violations: string[] = [];
    for (const f of files) {
      const content = await readFile(f, "utf8");
      if (/\bclient\.call\s*\(/.test(content)) {
        violations.push(f);
      }
    }
    expect(violations).toEqual([]);
  });

  it("supports model CLI commands: provider add (--key-stdin), list (--provider/--json), tier set, session model", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-models-"));
    const runFile = join(dir, "core.json");
    const miraConfigPath = join(dir, "config.yml");
    const registered = new Map<string, RuntimeModelProvider>();

    const runtime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: true,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: true,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      supportedApis: () => ["openai-completions", "anthropic-messages"],
      registerModelProvider(provider: RuntimeModelProvider): Disposable {
        registered.set(provider.id, provider);
        return {
          dispose: () => {
            registered.delete(provider.id);
          },
        };
      },
      async listModels(): Promise<readonly ModelInfo[]> {
        const list: ModelInfo[] = [];
        for (const p of registered.values()) {
          for (const m of p.models ?? []) {
            list.push({ ...m, provider: p.id });
          }
        }
        return list;
      },
      async createSession(): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "stub", sessionId: "m-sess-1" },
          async *prompt(input) {
            yield { type: "text.delta", text: `ok:${input.text}` };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
    };

    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    });

    const core = await startCore({
      runtime,
      miraConfigPath,
      secrets,
      listen: true,
      port: 0,
      runFilePath: runFile,
    });

    const makeIo = (stdinText = "") => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          stdout: (line: string) => out.push(line),
          stderr: (line: string) => err.push(line),
          readStdin: async () => stdinText,
        },
      };
    };

    try {
      // 0. Validate provider without saving
      const validateIo = makeIo();
      const validateCode = await executeCli(
        [
          "model",
          "provider",
          "validate",
          "--api",
          "openai-completions",
          "--base-url",
          "http://127.0.0.1:1/v1",
          "--json",
        ],
        { runFilePath: runFile, io: validateIo.io },
      );
      expect(validateCode).toBe(0);
      const validated = JSON.parse(validateIo.out.join("\n")) as {
        ok: boolean;
        status: string;
      };
      expect(validated.ok).toBe(false);
      expect(validated.status).toBe("offline");

      // 1. Add manual provider with --base-url and --key-stdin
      const addIo = makeIo("sk-cli-secret-token\n");
      const addCode = await executeCli(
        [
          "model",
          "provider",
          "add",
          "--id",
          "magpie-demo",
          "--api",
          "openai-completions",
          "--base-url",
          "http://127.0.0.1:8080/v1",
          "--key-stdin",
          "--models",
          '[{"id":"sonnet","name":"Claude Sonnet"}]',
          "--json",
        ],
        { runFilePath: runFile, io: addIo.io },
      );
      expect(addCode).toBe(0);
      const added = JSON.parse(addIo.out.join("\n")) as { id: string; hasApiKey: boolean };
      expect(added.id).toBe("magpie-demo");
      expect(added.hasApiKey).toBe(true);
      expect(await secrets.get("secret://magpie-demo")).toBe("sk-cli-secret-token");

      // 2. List models filtered by --provider with --json
      const listIo = makeIo();
      const listCode = await executeCli(
        ["model", "list", "--provider", "magpie-demo", "--json"],
        { runFilePath: runFile, io: listIo.io },
      );
      expect(listCode).toBe(0);
      const listed = JSON.parse(listIo.out.join("\n")) as Array<{ ref: string; available: boolean }>;
      expect(listed).toHaveLength(1);
      expect(listed[0]?.ref).toBe("magpie-demo/sonnet");
      expect(listed[0]?.available).toBe(true);

      // 3. Set model tier
      const tierIo = makeIo();
      const tierCode = await executeCli(
        ["model", "tier", "set", "strong", "magpie-demo/sonnet", "--json"],
        { runFilePath: runFile, io: tierIo.io },
      );
      expect(tierCode).toBe(0);
      const tiers = JSON.parse(tierIo.out.join("\n")) as Array<{ tier: string; status: string; configured?: string }>;
      expect(tiers.find((t) => t.tier === "strong")).toMatchObject({
        status: "ok",
        configured: "magpie-demo/sonnet",
      });

      // 3b. Disable and re-enable provider
      const disableIo = makeIo();
      const disableCode = await executeCli(
        ["model", "provider", "disable", "magpie-demo", "--json"],
        { runFilePath: runFile, io: disableIo.io },
      );
      expect(disableCode).toBe(0);
      expect(JSON.parse(disableIo.out.join("\n"))).toEqual({ ok: true });

      const enableIo = makeIo();
      const enableCode = await executeCli(
        ["model", "provider", "enable", "magpie-demo", "--json"],
        { runFilePath: runFile, io: enableIo.io },
      );
      expect(enableCode).toBe(0);
      expect(JSON.parse(enableIo.out.join("\n"))).toEqual({ ok: true });

      // 4. Create session, switch model via `mira session model <id> <provider/model>`, and run a turn
      const createIo = makeIo();
      expect(
        await executeCli(["session", "create", "/tmp", "--json"], {
          runFilePath: runFile,
          io: createIo.io,
        }),
      ).toBe(0);

      const setModelIo = makeIo();
      const setModelCode = await executeCli(
        ["session", "model", "m-sess-1", "magpie-demo/sonnet", "--json"],
        { runFilePath: runFile, io: setModelIo.io },
      );
      expect(setModelCode).toBe(0);
      expect(JSON.parse(setModelIo.out.join("\n"))).toEqual({
        ok: true,
        model: { provider: "magpie-demo", id: "sonnet" },
      });

      const promptIo = makeIo();
      expect(
        await executeCli(
          ["session", "prompt", "m-sess-1", "hello", "--wait", "--json"],
          { runFilePath: runFile, io: promptIo.io },
        ),
      ).toBe(0);

      await core.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists sessions, compacted turn transcripts, and workspaces in SQLite across Core restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-sqlite-restart-"));
    const storePath = join(dir, "state.sqlite");
    const miraConfigPath = join(dir, "config.yml");

    try {
      const secrets = createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      });

      // Boot 1: create workspace, create session, run a turn, then shut down Core.
      const core1 = await startCore({
        runtime: createStubRuntime(),
        miraConfigPath,
        storePath,
        secrets,
        listen: false,
        runFilePath: false,
      });

      await core1.router.dispatch("model.tier.set", {
        tier: "default",
        model: "stub/stub-1",
      });

      const wsAdded = (await core1.router.dispatch("workspace.add", {
        path: join(dir, "project-alpha"),
        name: "Alpha",
      })) as { id: string; name: string };
      expect(wsAdded.name).toBe("Alpha");

      const created = (await core1.router.dispatch("session.create", {
        cwd: join(dir, "project-alpha"),
        model: { provider: "stub", id: "stub-1" },
      })) as { id: string };

      await core1.router.dispatch("session.prompt", {
        sessionId: created.id,
        text: "persist me across restart",
        wait: true,
      });

      await core1.dispose();

      // Boot 2: restart Core pointing at the same SQLite database.
      const core2 = await startCore({
        runtime: createStubRuntime(),
        miraConfigPath,
        storePath,
        secrets,
        listen: false,
        runFilePath: false,
      });

      const sessionsAfter = (await core2.router.dispatch("session.list", {})) as Array<{
        id: string;
        title?: string;
        status: string;
      }>;
      expect(sessionsAfter).toHaveLength(1);
      expect(sessionsAfter[0]?.id).toBe(created.id);
      expect(sessionsAfter[0]?.title).toBe("persist me across restart");
      expect(sessionsAfter[0]?.status).toBe("idle");

      const history = (await core2.router.dispatch("session.history", {
        sessionId: created.id,
      })) as {
        events: Array<{ type: string; payload: Record<string, unknown> }>;
      };
      expect(history.events.some((e) => e.type === "session.user_prompt")).toBe(true);
      expect(
        history.events.some(
          (e) =>
            e.type === "session.event" &&
            (e.payload.event as { type?: string })?.type === "text.delta",
        ),
      ).toBe(true);

      const workspacesAfter = (await core2.router.dispatch("workspace.list", {})) as Array<{
        name: string;
      }>;
      expect(workspacesAfter.map((w) => w.name)).toEqual(["Alpha"]);

      // Follow-up prompt on the hydrated session lazily re-attaches a runtime session!
      await core2.router.dispatch("session.prompt", {
        sessionId: created.id,
        text: "second turn after restart",
        wait: true,
      });

      const historyAfterTurn2 = (await core2.router.dispatch("session.history", {
        sessionId: created.id,
      })) as { events: Array<{ type: string }> };
      expect(
        historyAfterTurn2.events.filter((e) => e.type === "session.user_prompt"),
      ).toHaveLength(2);

      // Explicit session.dispose removes it from SQLite KV.
      await core2.router.dispatch("session.dispose", { sessionId: created.id });
      await core2.dispose();

      const core3 = await startCore({
        runtime: createStubRuntime(),
        miraConfigPath,
        storePath,
        secrets,
        listen: false,
        runFilePath: false,
      });
      expect(await core3.router.dispatch("session.list", {})).toEqual([]);
      await core3.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports CLI commands for config systemPrompt/defaultCwd and workspace add/rename/remove", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-ws-cfg-"));
    const runFile = join(dir, "core.json");
    const makeIo = () => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          stdout: (line: string) => out.push(line),
          stderr: (line: string) => err.push(line),
        },
      };
    };

    try {
      const core = await startCore({
        runtime: createStubRuntime(),
        miraConfigPath: join(dir, "config.yml"),
        storePath: join(dir, "state.sqlite"),
        listen: true,
        port: 0,
        runFilePath: runFile,
      });

      const cfgSetIo = makeIo();
      expect(
        await executeCli(
          ["config", "set", "systemPrompt", "Be direct", "--json"],
          { runFilePath: runFile, io: cfgSetIo.io },
        ),
      ).toBe(0);
      expect(JSON.parse(cfgSetIo.out.join("\n"))).toEqual({
        ok: true,
        key: "systemPrompt",
        value: "Be direct",
      });

      const wsAddIo = makeIo();
      const projPath = join(dir, "repo-one");
      expect(
        await executeCli(["workspace", "add", projPath, "Repo One", "--json"], {
          runFilePath: runFile,
          io: wsAddIo.io,
        }),
      ).toBe(0);

      const wsRenameIo = makeIo();
      expect(
        await executeCli(
          ["workspace", "rename", projPath, "Repo Renamed", "--json"],
          { runFilePath: runFile, io: wsRenameIo.io },
        ),
      ).toBe(0);
      expect(JSON.parse(wsRenameIo.out.join("\n"))).toMatchObject({
        path: projPath,
        name: "Repo Renamed",
      });

      const wsRemoveIo = makeIo();
      expect(
        await executeCli(["workspace", "remove", projPath, "--json"], {
          runFilePath: runFile,
          io: wsRemoveIo.io,
        }),
      ).toBe(0);
      expect(JSON.parse(wsRemoveIo.out.join("\n"))).toMatchObject({
        ok: true,
        removed: true,
        abortedSessions: 0,
        abortedSessionIds: [],
        purgedSessions: 0,
        removedSchedules: 0,
        removedWorktrees: 0,
      });

      // Thinking effort CLI parity: config.set thinkingLevel, model.reasoning.set, and session.setThinkingLevel
      const thinkCfgIo = makeIo();
      expect(
        await executeCli(["config", "set", "thinkingLevel", "high", "--json"], {
          runFilePath: runFile,
          io: thinkCfgIo.io,
        }),
      ).toBe(0);
      expect(JSON.parse(thinkCfgIo.out.join("\n"))).toEqual({
        ok: true,
        key: "thinkingLevel",
        value: "high",
      });

      const modelEffortIo = makeIo();
      expect(
        await executeCli(
          ["model", "reasoning", "set", "stub-1", "xhigh", "--json"],
          { runFilePath: runFile, io: modelEffortIo.io },
        ),
      ).toBe(0);
      expect(JSON.parse(modelEffortIo.out.join("\n"))).toMatchObject({
        ok: true,
        model: "stub-1",
        level: "xhigh",
      });

      const sessCreateIo = makeIo();
      expect(
        await executeCli(["session", "create", dir, "--json"], {
          runFilePath: runFile,
          io: sessCreateIo.io,
        }),
      ).toBe(0);
      const createdSess = JSON.parse(sessCreateIo.out.join("\n")) as {
        id: string;
      };

      const sessThinkIo = makeIo();
      expect(
        await executeCli(
          ["session", "thinking", createdSess.id, "low", "--json"],
          { runFilePath: runFile, io: sessThinkIo.io },
        ),
      ).toBe(0);
      expect(JSON.parse(sessThinkIo.out.join("\n"))).toMatchObject({
        id: createdSess.id,
        thinkingLevel: "low",
        thinkingSource: "session",
      });

      // CLI parity for attachment.save, attachment.resolve, and session.prompt --image
      const tinyPng =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      const saveAttIo = makeIo();
      expect(
        await executeCli(
          ["attachment", "save", tinyPng, "--name", "clip.png", "--json"],
          { runFilePath: runFile, io: saveAttIo.io },
        ),
      ).toBe(0);
      const savedAtt = JSON.parse(saveAttIo.out.join("\n")) as {
        path: string;
        mimeType: string;
      };
      expect(savedAtt.mimeType).toBe("image/png");

      const resolveAttIo = makeIo();
      expect(
        await executeCli(["attachment", "resolve", savedAtt.path, "--json"], {
          runFilePath: runFile,
          io: resolveAttIo.io,
        }),
      ).toBe(0);
      expect(JSON.parse(resolveAttIo.out.join("\n"))).toMatchObject({
        items: [{ exists: true, kind: "image", path: savedAtt.path }],
      });

      const setModelIo = makeIo();
      expect(
        await executeCli(
          [
            "session",
            "model",
            createdSess.id,
            "--model.id",
            "stub-1",
            "--model.provider",
            "stub",
            "--json",
          ],
          { runFilePath: runFile, io: setModelIo.io },
        ),
      ).toBe(0);

      const imgPromptIo = makeIo();
      expect(
        await executeCli(
          [
            "session",
            "prompt",
            createdSess.id,
            "--image",
            savedAtt.path,
            "--wait",
            "--json",
          ],
          { runFilePath: runFile, io: imgPromptIo.io },
        ),
      ).toBe(0);
      expect(JSON.parse(imgPromptIo.out.join("\n"))).toEqual({ ok: true });

      // CLI parity for status.get (`mira status show`) and status.configure
      const statusShowIo = makeIo();
      expect(
        await executeCli(["status", "show", createdSess.id, "--json"], {
          runFilePath: runFile,
          io: statusShowIo.io,
        }),
      ).toBe(0);
      const statusSnap = JSON.parse(statusShowIo.out.join("\n")) as {
        sessionId: string;
        enabled: boolean;
        items: Array<{ id: string }>;
      };
      expect(statusSnap.sessionId).toBe(createdSess.id);
      expect(statusSnap.enabled).toBe(true);
      expect(statusSnap.items.some((i) => i.id === "runtime.current")).toBe(true);
      expect(statusSnap.items.some((i) => i.id === "session.context")).toBe(true);

      const statusCfgIo = makeIo();
      expect(
        await executeCli(
          [
            "status",
            "configure",
            "--enabled",
            "false",
            "--hidden",
            '["session.cost"]',
            "--json",
          ],
          { runFilePath: runFile, io: statusCfgIo.io },
        ),
      ).toBe(0);
      expect(JSON.parse(statusCfgIo.out.join("\n"))).toMatchObject({
        enabled: false,
        preset: "custom",
        hidden: ["session.cost"],
      });

      const statusDisabledIo = makeIo();
      expect(
        await executeCli(["status", "show", createdSess.id], {
          runFilePath: runFile,
          io: statusDisabledIo.io,
        }),
      ).toBe(0);
      expect(statusDisabledIo.out.join("\n")).toContain("status line disabled");

      // CLI parity & signed HTTP jump endpoint for deep links (`mira open` + `/open/...`)
      const gotSessIo = makeIo();
      expect(
        await executeCli(["session", "get", createdSess.id, "--json"], {
          runFilePath: runFile,
          io: gotSessIo.io,
        }),
      ).toBe(0);
      const gotSess = JSON.parse(gotSessIo.out.join("\n")) as {
        id: string;
        deepLink: string;
        openUrl: string;
      };
      expect(gotSess.deepLink).toContain(`mira://session/${createdSess.id}`);
      expect(gotSess.openUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/open\/session\//);

      const navCaptured: Array<{ uri: string; source: string }> = [];
      const unsubNav = core.router.subscribeEvents(
        (ev) => {
          const p = ev.payload as { uri: string; source: string };
          navCaptured.push({ uri: p.uri, source: p.source });
        },
        ["ui.navigate"],
      );

      // Valid signed `/open/...` request 303-redirects to `/open-done/...` so embedded
      // browsers do not stay parked on `/open/...`, and broadcasts `ui.navigate` once.
      const manualRedirect = await fetch(gotSess.openUrl, { redirect: "manual" });
      expect(manualRedirect.status).toBe(303);
      expect(manualRedirect.headers.get("location")).toMatch(
        /^\/open-done\/session\//,
      );
      expect(navCaptured).toHaveLength(1);
      expect(navCaptured[0]?.source).toBe("http");

      // Following redirect renders 200 HTML without firing duplicate `ui.navigate`,
      // and clicking `gotSess.openUrl` again re-triggers `ui.navigate` reliably.
      const okHttp = await fetch(gotSess.openUrl);
      expect(okHttp.status).toBe(200);
      expect(okHttp.redirected).toBe(true);
      expect(okHttp.url).toContain(`/open-done/session/${createdSess.id}`);
      const okHtml = await okHttp.text();
      expect(okHtml).toContain('<html lang="en">');
      expect(okHtml).toContain("Open in Mira again");
      expect(navCaptured).toHaveLength(2);

      // Refreshing `/open-done/...` directly is read-only (does NOT steal focus / re-emit)
      const refreshDone = await fetch(okHttp.url);
      expect(refreshDone.status).toBe(200);
      expect(navCaptured).toHaveLength(2);

      // Silent `_beacon=1` + cache-buster `_` returns 204 (with PNA CORS headers) and emits `ui.navigate`
      const preflight = await fetch(`${gotSess.openUrl}&_beacon=1`, {
        method: "OPTIONS",
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-private-network")).toBe(
        "true",
      );
      const beaconRes = await fetch(
        `${gotSess.openUrl}&_beacon=1&_=${Date.now()}`,
      );
      expect(beaconRes.status).toBe(204);
      expect(navCaptured).toHaveLength(3);

      // Tampered signature returns 403 and does NOT trigger `ui.navigate`
      const tamperedUrl = gotSess.openUrl.replace(/sig=[0-9a-f]+/, "sig=000000000000000000000000");
      const badHttp = await fetch(tamperedUrl);
      expect(badHttp.status).toBe(403);
      expect(navCaptured).toHaveLength(3);

      // Top-level `mira open <sessionId>` shorthand triggers `deeplink.open`
      const cliOpenIo = makeIo();
      expect(
        await executeCli(["open", createdSess.id, "--json"], {
          runFilePath: runFile,
          io: cliOpenIo.io,
        }),
      ).toBe(0);
      expect(JSON.parse(cliOpenIo.out.join("\n"))).toMatchObject({
        ok: true,
        target: { kind: "session", sessionId: createdSess.id },
      });
      expect(navCaptured).toHaveLength(4);
      expect(navCaptured[3]?.source).toBe("cli");

      const firstPort = core.server!.port;
      unsubNav();
      await core.dispose();

      // Restart Core on the same preferredPort & runFilePath: old `openUrl` MUST stay 200 OK!
      const coreRestarted = await startCore({
        runtime: createStubRuntime(),
        miraConfigPath: join(dir, "config.yml"),
        storePath: join(dir, "state.sqlite"),
        listen: true,
        preferredPort: firstPort,
        runFilePath: runFile,
      });
      const okAfterRestart = await fetch(gotSess.openUrl);
      expect(okAfterRestart.status).toBe(200);
      await coreRestarted.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses headless fallback when MIRA_NO_HEADLESS_FALLBACK is enabled and isolates MIRA_CONFIG_PATH in headless mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-isolation-"));
    const missingRunFile = join(dir, "missing-core.json");
    const isolatedCfg = join(dir, "config.yml");
    const prevConfigPath = process.env.MIRA_CONFIG_PATH;
    const prevNoHeadless = process.env.MIRA_NO_HEADLESS_FALLBACK;
    try {
      const err1: string[] = [];
      const codeOpt = await executeCli(["commands", "list", "--json"], {
        runFilePath: missingRunFile,
        noHeadlessFallback: true,
        io: { stdout: () => {}, stderr: (l) => err1.push(l) },
      });
      expect(codeOpt).toBe(1);
      expect(err1.join("\n")).toContain("headless fallback is disabled");

      process.env.MIRA_NO_HEADLESS_FALLBACK = "1";
      const err2: string[] = [];
      const codeEnv = await executeCli(["commands", "list", "--json"], {
        runFilePath: missingRunFile,
        io: { stdout: () => {}, stderr: (l) => err2.push(l) },
      });
      expect(codeEnv).toBe(1);
      expect(err2.join("\n")).toContain("headless fallback is disabled");

      delete process.env.MIRA_NO_HEADLESS_FALLBACK;
      process.env.MIRA_CONFIG_PATH = isolatedCfg;
      const out: string[] = [];
      const codeHeadless = await executeCli(
        ["config", "set", "session.leadRouter.timeoutMs", "12345", "--json"],
        {
          runFilePath: missingRunFile,
          runtime: createStubRuntime(),
          io: { stdout: (l) => out.push(l), stderr: () => {} },
        },
      );
      expect(codeHeadless).toBe(0);
      const written = await readFile(isolatedCfg, "utf8");
      expect(written).toContain("timeoutMs: 12345");
    } finally {
      if (prevConfigPath === undefined) {
        delete process.env.MIRA_CONFIG_PATH;
      } else {
        process.env.MIRA_CONFIG_PATH = prevConfigPath;
      }
      if (prevNoHeadless === undefined) {
        delete process.env.MIRA_NO_HEADLESS_FALLBACK;
      } else {
        process.env.MIRA_NO_HEADLESS_FALLBACK = prevNoHeadless;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict options and path resolution end-to-end against real Core command registry: rejects unknown flags, resolves relative --cwd, and removes legacy tier from team help", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-"));
    const runFile = join(dir, "core.json");
    const core = await startCore({
      runtime: createStubRuntime(),
      miraConfigPath: join(dir, "config.yml"),
      listen: true,
      port: 0,
      runFilePath: runFile,
      storePath: false,
      externalPluginDirs: false,
    });
    const capture = () => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          stdout: (line: string) => out.push(line),
          stderr: (line: string) => err.push(line),
        },
      };
    };

    try {
      // 1. Unknown --flag errors out with valid options list
      for (const argv of [
        ["team", "rigor", "check", "--pr", "1"],
        ["team", "rigor", "check", "--bogus", "1"],
        ["team", "mode", "on", "--tier", "full"],
        ["session", "team", "on", "--tier", "full"],
        ["automation", "create", "--name", "demo", "--scope.cwdd", "../sibling-repo"],
      ]) {
        const cap = capture();
        const code = await executeCli(argv, {
          runFilePath: runFile,
          noHeadlessFallback: true,
          io: cap.io,
        });
        expect(code).toBe(1);
        expect(cap.err.join("\n")).toContain("Unknown option");
        expect(cap.err.join("\n")).toContain("Valid options:");
      }

      // 2. Relative --cwd resolves against caller process.cwd() before RPC dispatch
      for (const rel of ["../sibling-repo", ".", "docs"]) {
        const cap = capture();
        const code = await executeCli(
          ["team", "rigor", "get", "--cwd", rel, "--json"],
          { runFilePath: runFile, noHeadlessFallback: true, io: cap.io },
        );
        expect(code).toBe(0);
        const parsed = JSON.parse(cap.out.join("\n")) as { cwd?: string };
        expect(parsed.cwd).toBe(join(process.cwd(), rel));
      }

      // 3. Team help and mode subcommand helps contain zero legacy `tier` / `light|full`
      for (const argv of [
        ["team", "--help"],
        ["team", "mode", "--help"],
        ["team", "mode", "get", "--help"],
        ["team", "mode", "set", "--help"],
        ["session", "team", "--help"],
      ]) {
        const cap = capture();
        const code = await executeCli(argv, {
          runFilePath: runFile,
          noHeadlessFallback: true,
          io: cap.io,
        });
        expect(code).toBe(0);
        const helpText = cap.out.join("\n");
        expect(helpText).not.toMatch(/\btier\b/i);
        expect(helpText).not.toContain("light|full");
      }
    } finally {
      await core.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
