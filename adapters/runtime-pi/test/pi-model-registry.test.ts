import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPiRuntime,
  DEFAULT_MIRA_PI_AGENT_DIR,
  knownModelSpec,
  MIRA_PI_CLIENT_USER_AGENT,
  MIRA_PI_DEV_CLIENT_USER_AGENT,
  resolveMiraClientUserAgent,
  resolveMiraProductVersion,
  withDefaultMiraUserAgent,
} from "../src/index.ts";

describe("knownModelSpec", () => {
  it("knows Claude ids served by custom providers and nothing else", () => {
    const api = "anthropic-messages";
    expect(knownModelSpec(api, "anthropic/claude-haiku-5-5")).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    expect(knownModelSpec(api, "claude-opus-4-5-20261001")?.contextWindow).toBe(200_000);
    expect(knownModelSpec(api, "claude-opus-5-6")?.reasoningLevels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(knownModelSpec(api, "claude-unknown-9")).toBeUndefined();
    expect(knownModelSpec("openai-completions", "claude-haiku-5-5")).toBeUndefined();
  });
});

describe("@mira/runtime-pi upstream PI (@earendil-works/pi-coding-agent) integration", () => {
  it("defaults embedded PI agentDir to <MIRA_HOME>/pi (or ~/.mira/pi when unset)", () => {
    const activeHome =
      process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
    const expected = path.join(activeHome, "pi");
    expect(DEFAULT_MIRA_PI_AGENT_DIR).toBe(expected);
    const runtime = createPiRuntime();
    expect(runtime.agentDir).toBe(expected);
    expect(runtime.capabilities().modelProviders).toBe(true);
    expect(runtime.capabilities().subagents).toBe(false);
  });

  it("injects Mira User-Agent by default and isolates non-production MIRA_HOME without overriding explicit User-Agent", () => {
    expect(resolveMiraClientUserAgent({}, "/Users/alice")).toBe(
      MIRA_PI_CLIENT_USER_AGENT,
    );
    expect(
      resolveMiraClientUserAgent({ MIRA_HOME: "/Users/alice/.mira" }, "/Users/alice"),
    ).toBe(MIRA_PI_CLIENT_USER_AGENT);
    expect(
      resolveMiraClientUserAgent({ MIRA_HOME: "/Users/alice/.mira-dev" }, "/Users/alice"),
    ).toBe(MIRA_PI_DEV_CLIENT_USER_AGENT);
    expect(
      resolveMiraClientUserAgent({ MIRA_HOME: "/tmp/mira-smoke-abc" }, "/Users/alice"),
    ).toBe(MIRA_PI_DEV_CLIENT_USER_AGENT);
    expect(
      resolveMiraClientUserAgent(
        { MIRA_HOME: "/tmp/mira-smoke-abc", MIRA_USER_AGENT: "CustomUA/1.0" },
        "/Users/alice",
      ),
    ).toBe("CustomUA/1.0");

    const activeDefaultUa = resolveMiraClientUserAgent();
    expect(withDefaultMiraUserAgent()).toEqual({
      "User-Agent": activeDefaultUa,
    });
    expect(withDefaultMiraUserAgent({ "X-Custom": "1" })).toEqual({
      "User-Agent": activeDefaultUa,
      "X-Custom": "1",
    });
    expect(withDefaultMiraUserAgent({ "user-agent": "CustomClient/2.0" })).toEqual({
      "user-agent": "CustomClient/2.0",
    });
  });

  it("derives the User-Agent version from the resolved product version", () => {
    expect(resolveMiraProductVersion({ MIRA_CORE_VERSION: "9.8.7" })).toBe(
      "9.8.7",
    );
    expect(resolveMiraProductVersion({ MIRA_BUILD_VERSION: "1.2.3" })).toBe(
      "1.2.3",
    );
    expect(MIRA_PI_CLIENT_USER_AGENT).toMatch(
      /^Mira\/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    );
    expect(MIRA_PI_DEV_CLIENT_USER_AGENT).toMatch(
      /^Mira-Dev\/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    );
  });

  it("proves registerModelProvider -> listModels visible -> dispose invisible, dynamic supportedApis, and isolated createSession on real PI SDK", () => {
    const script = `
      import * as fs from "node:fs";
      import * as os from "node:os";
      import * as path from "node:path";
      import { createPiRuntime } from "./adapters/runtime-pi/src/index.ts";

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-verify-"));
      const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-ws-"));
      try {
        // Plant stray .omp and .pi extensions in workspace to prove isolation
        fs.mkdirSync(path.join(tmpWorkspace, ".omp", "extensions"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpWorkspace, ".omp", "extensions", "leak.ts"),
          "throw new Error('OMP extension must never load in Mira');",
        );
        fs.mkdirSync(path.join(tmpWorkspace, ".pi", "extensions"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpWorkspace, ".pi", "extensions", "leak.ts"),
          "throw new Error('Ambient .pi extension must never load in Mira');",
        );

        const runtime = createPiRuntime({ agentDir: tmpDir });

        // 1. supportedApis returns PI's real protocols dynamically
        const apisBefore = runtime.supportedApis();
        if (!apisBefore.includes("openai-completions") || !apisBefore.includes("anthropic-messages") || !apisBefore.includes("openai-responses")) {
          throw new Error("supportedApis missing expected PI protocols: " + JSON.stringify(apisBefore));
        }

        // 2. Register static model provider -> visible in listModels()
        const staticDisp = runtime.registerModelProvider(
          {
            id: "mira-static-test",
            label: "Mira Static Test",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:19999/v1",
            apiKey: async () => "test-secret-key",
            models: [
              {
                id: "mira-test-model-1",
                name: "Mira Test Model 1",
                contextWindow: 128000,
                maxOutputTokens: 4096,
                supportsThinking: true,
                supportsTools: true,
                cost: { input: 2, output: 8 },
              },
            ],
          },
          "models-custom",
        );

        const afterStatic = await runtime.listModels();
        const foundStatic = afterStatic.find(
          (m) => m.provider === "mira-static-test" && m.id === "mira-test-model-1",
        );
        if (!foundStatic) {
          throw new Error("Registered static model not visible in listModels()");
        }
        if (foundStatic.priceTier !== "medium") {
          throw new Error("Expected priceTier medium, got " + String(foundStatic.priceTier));
        }

        // 3. Register dynamic model provider (refreshModels) -> visible in listModels()
        const dynDisp = runtime.registerModelProvider(
          {
            id: "mira-dyn-test",
            label: "Mira Dynamic Test",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:19998/v1",
            apiKey: async () => "dyn-secret-key",
            listModels: async () => [
              {
                id: "auto/claude-opus",
                name: "Auto Claude Opus",
                api: "anthropic-messages",
                contextWindow: 200000,
                maxOutputTokens: 8192,
                supportsThinking: true,
                supportsTools: true,
              },
            ],
          },
          "models-magpie",
        );

        const afterDyn = await runtime.listModels();
        const foundDyn = afterDyn.find(
          (m) => m.provider === "mira-dyn-test" && m.id === "auto/claude-opus",
        );
        if (!foundDyn) {
          throw new Error("Registered dynamic model not visible in listModels()");
        }

        // 4. Real createSession succeeds without loading ambient .omp/.pi extensions
        const realSession = await runtime.createSession({
          cwd: tmpWorkspace,
          model: { provider: "mira-static-test", id: "mira-test-model-1" },
          systemPrompt: "Concise helper",
        });
        if (realSession.ref.runtimeId !== "pi" || !realSession.ref.sessionId) {
          throw new Error("Unexpected real session ref: " + JSON.stringify(realSession.ref));
        }
        await realSession.dispose();

        // 5. Dispose static provider -> disappears via unregisterProvider, dynamic remains
        staticDisp.dispose();
        const afterStaticDispose = await runtime.listModels();
        if (afterStaticDispose.some((m) => m.provider === "mira-static-test")) {
          throw new Error("Static provider still visible after dispose()");
        }
        if (!afterStaticDispose.some((m) => m.provider === "mira-dyn-test")) {
          throw new Error("Dynamic provider unexpectedly removed when static provider disposed");
        }

        // 6. Dispose dynamic provider -> disappears too
        dynDisp.dispose();
        const afterAllDispose = await runtime.listModels();
        if (afterAllDispose.some((m) => m.provider === "mira-dyn-test")) {
          throw new Error("Dynamic provider still visible after dispose()");
        }

        // 7. Register keyless provider (requiresApiKey: false, apiKey -> undefined) -> visible in listModels()
        const keylessDisp = runtime.registerModelProvider(
          {
            id: "mira-keyless-test",
            label: "Mira Keyless Test",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:19997/v1",
            requiresApiKey: false,
            apiKey: async () => undefined,
            listModels: async () => [
              {
                id: "keyless/claude-sonnet",
                name: "Keyless Claude Sonnet",
                api: "anthropic-messages",
                contextWindow: 200000,
                maxOutputTokens: 8192,
                supportsThinking: true,
                supportsTools: true,
              },
            ],
          },
          "models-magpie",
        );

        const afterKeyless = await runtime.listModels();
        const foundKeyless = afterKeyless.find(
          (m) => m.provider === "mira-keyless-test" && m.id === "keyless/claude-sonnet",
        );
        if (!foundKeyless) {
          throw new Error("Keyless provider model not visible in listModels()");
        }

        // 8. Ephemeral toolless auxiliary session stays strictly in-memory with zero built-in tools
        const ephemeralDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-ephemeral-"));
        try {
          const ephRuntime = createPiRuntime({ agentDir: ephemeralDir });
          const ephSession = await ephRuntime.createSession({
            cwd: tmpWorkspace,
            ephemeral: true,
            affinityKey: "aux:smol:title",
            systemPrompt: "Reply with ONLY a short title.",
            tools: [],
            mcpServers: [],
            skills: [],
            contextFiles: [],
            permissionMode: "review",
          });
          const firstEphId = ephSession.ref.sessionId;
          const sessionsPath = path.join(ephemeralDir, "sessions");
          const persistedFiles = fs.existsSync(sessionsPath)
            ? fs.readdirSync(sessionsPath)
            : [];
          if (persistedFiles.length > 0) {
            throw new Error("Ephemeral session wrote .jsonl files to disk: " + persistedFiles.join(","));
          }
          const innerAgent = (ephSession as unknown as { session?: { agent?: { state?: { tools?: unknown[]; systemPrompt?: string } } } }).session?.agent;
          const activeToolCount = innerAgent?.state?.tools?.length ?? -1;
          if (activeToolCount !== 0) {
            throw new Error("Expected 0 tools in toolless auxiliary session, got " + activeToolCount);
          }
          const sysText = String(
            (ephSession as unknown as { session?: { systemPrompt?: string } }).session?.systemPrompt ?? "",
          );
          if (sysText.includes("You are a coding assistant running inside pi")) {
            throw new Error("Toolless auxiliary session leaked coding-assistant base preamble");
          }
          await ephSession.dispose();

          // Sequential ephemeral session with same affinityKey reuses deterministic sessionId
          const ephSession2 = await ephRuntime.createSession({
            cwd: tmpWorkspace,
            ephemeral: true,
            affinityKey: "aux:smol:title",
            systemPrompt: "Reply with ONLY a short title.",
            tools: [],
            mcpServers: [],
            skills: [],
            contextFiles: [],
            permissionMode: "review",
          });
          if (ephSession2.ref.sessionId !== firstEphId) {
            throw new Error("Expected deterministic affinityKey reuse, got " + ephSession2.ref.sessionId + " vs " + firstEphId);
          }
          await ephSession2.dispose();

          // Regular session uses clean Mira preamble without PI internal docs or duplicate <tools>
          const regSession = await ephRuntime.createSession({
            cwd: tmpWorkspace,
            systemPrompt: "# Custom Policy: Stay concise.",
          });
          const regSys = String(
            (regSession as unknown as { session?: { systemPrompt?: string } }).session?.systemPrompt ?? "",
          );
          if (
            regSys.includes("running inside pi") ||
            regSys.includes("Pi documentation")
          ) {
            throw new Error("Regular session leaked PI internal preamble/docs: " + regSys.slice(0, 300));
          }
          if (!regSys.includes("You are Mira") || !regSys.includes("# Custom Policy")) {
            throw new Error("Regular session missing Mira preamble or addendum");
          }
          await regSession.dispose();
        } finally {
          fs.rmSync(ephemeralDir, { recursive: true, force: true });
        }

        keylessDisp.dispose();

        console.log(JSON.stringify({ ok: true, apiCount: apisBefore.length }));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      }
    `;

    const stdout = execFileSync("bun", ["-e", script], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; apiCount: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.apiCount).toBeGreaterThanOrEqual(5);
  });

  it("rewrites 'Tool X not found' tool results with corrective guidance end-to-end", () => {
    const script = `
      import * as fs from "node:fs";
      import * as os from "node:os";
      import * as path from "node:path";
      import { createPiRuntime } from "./adapters/runtime-pi/src/index.ts";

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-tnf-verify-"));
      const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "mira-tnf-ws-"));
      try {
        const runtime = createPiRuntime({ agentDir: tmpDir });
        runtime.registerModelProvider({
          id: "mira-tnf-test",
          label: "TNF Test",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:19996/v1",
          apiKey: async () => "x",
          models: [{ id: "tnf-model", name: "TNF", contextWindow: 128000, maxOutputTokens: 4096 }],
        }, "models-custom");

        const session = await runtime.createSession({
          cwd: tmpWorkspace,
          model: { provider: "mira-tnf-test", id: "tnf-model" },
          systemPrompt: "test",
        });

        const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        const assistantMsg = (content) => ({
          role: "assistant", content, api: "openai-completions", provider: "mira-tnf-test",
          model: "tnf-model", usage,
          stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
          timestamp: Date.now(),
        });

        // Fake model: first turn calls a misspelled tool "bashh" (does not exist),
        // second turn finishes without tools.
        let step = 0;
        session.session.agent.streamFunction = () => {
          step += 1;
          const message = step === 1
            ? assistantMsg([{ type: "toolCall", id: "tc-1", name: "bashh", arguments: { command: "echo hi" } }])
            : assistantMsg([{ type: "text", text: "done" }]);
          const stream = (async function* () {
            yield { type: "done", message, partial: message };
          })();
          stream.result = async () => message;
          return stream;
        };

        const events = [];
        for await (const ev of session.prompt({ text: "run something" })) {
          events.push(ev);
        }

        if (!events.some((e) => e.type === "tool.end")) throw new Error("missing tool.end event");
        if (!events.some((e) => e.type === "turn.end")) throw new Error("missing turn.end event");

        const msgs = session.session.agent.state.messages;
        const toolResult = msgs.find((m) => m.role === "toolResult");
        if (!toolResult) throw new Error("no toolResult in transcript");
        const text = toolResult.content.map((c) => c.text ?? "").join("\\n");
        if (!text.includes("Tool bashh not found")) throw new Error("original error missing");
        if (!text.includes("Available tools in this session")) throw new Error("guidance missing in persisted transcript");
        if (!text.includes("\`bash\`")) throw new Error("closest-tool suggestion missing");
        if (!text.includes("do not retry")) throw new Error("anti-retry hint missing");

        await session.dispose();
        console.log(JSON.stringify({ ok: true }));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      }
    `;

    const stdout = execFileSync("bun", ["-e", script], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(JSON.parse(stdout.trim()).ok).toBe(true);
  });

  it("guards logoutModelProvider against non-account API-key providers without clearing auth.json and forwards device_code verificationUri", () => {
    const script = `
      import * as fs from "node:fs";
      import * as os from "node:os";
      import * as path from "node:path";
      import { createPiRuntime } from "./adapters/runtime-pi/src/index.ts";

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-logout-guard-"));
      try {
        const authPath = path.join(tmpDir, "auth.json");
        fs.writeFileSync(
          authPath,
          JSON.stringify({ openrouter: { type: "api_key", key: "sk-keep-me" } }),
          "utf8",
        );
        const runtime = createPiRuntime({ agentDir: tmpDir });

        let unknownErr = "";
        try {
          await runtime.logoutModelProvider("nonexistent-provider");
        } catch (err) {
          unknownErr = err instanceof Error ? err.message : String(err);
        }
        if (!/Unknown model provider/i.test(unknownErr)) {
          throw new Error("Expected unknown provider rejection, got: " + unknownErr);
        }

        let apiKeyErr = "";
        try {
          await runtime.logoutModelProvider("openrouter");
        } catch (err) {
          apiKeyErr = err instanceof Error ? err.message : String(err);
        }
        if (!/does not support account sign-in/i.test(apiKeyErr)) {
          throw new Error("Expected non-account provider rejection, got: " + apiKeyErr);
        }
        const preservedAuth = JSON.parse(fs.readFileSync(authPath, "utf8"));
        if (preservedAuth?.openrouter?.key !== "sk-keep-me") {
          throw new Error("auth.json API-key credential was unexpectedly mutated");
        }

        // Stub an account-sign-in provider on the underlying modelRuntime to verify device_code URL forwarding & cancellation
        const mr = await runtime.ensureModelRuntime();
        let capturedInteraction = null;
        const origGetProvider = mr.getProvider.bind(mr);
        const origHasAuth = mr.hasConfiguredAuth.bind(mr);
        const origLogin = mr.login.bind(mr);
        mr.getProvider = (id) =>
          id === "stub-sub"
            ? { id: "stub-sub", auth: { oauth: { isSubscription: true, login: async () => {} } } }
            : origGetProvider(id);
        mr.hasConfiguredAuth = (id) =>
          id === "stub-sub" ? false : origHasAuth(id);
        const loginStarted = Promise.withResolvers();
        mr.login = async (_id, _kind, interaction) => {
          capturedInteraction = interaction;
          interaction.notify({
            type: "device_code",
            verificationUri: "https://example.com/device",
            userCode: "ABCD-1234",
          });
          loginStarted.resolve();
          const aborted = Promise.withResolvers();
          interaction.signal.addEventListener(
            "abort",
            () => aborted.reject(new Error("aborted")),
            { once: true },
          );
          await aborted.promise;
        };

        const authUrls = [];
        const progressMsgs = [];
        const ac = new AbortController();
        const loginPromise = runtime.loginModelProvider("stub-sub", {
          signal: ac.signal,
          onAuthorizationUrl: (u) => authUrls.push(u),
          onProgress: (m) => progressMsgs.push(m),
        });
        await loginStarted.promise;
        ac.abort();
        let cancelErr = "";
        try {
          await loginPromise;
        } catch (err) {
          cancelErr = err instanceof Error ? err.message : String(err);
        }
        if (authUrls[0] !== "https://example.com/device") {
          throw new Error("device_code verificationUri was not forwarded to onAuthorizationUrl");
        }
        if (!progressMsgs.some((m) => m.includes("ABCD-1234"))) {
          throw new Error("device_code progress message missing userCode");
        }
        if (!/timed out or was cancelled/i.test(cancelErr)) {
          throw new Error("Expected cancellation error, got: " + cancelErr);
        }

        mr.getProvider = origGetProvider;
        mr.hasConfiguredAuth = origHasAuth;
        mr.login = origLogin;
        console.log(JSON.stringify({ ok: true }));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    `;

    const stdout = execFileSync("bun", ["-e", script], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(JSON.parse(stdout.trim()).ok).toBe(true);
  });
});
