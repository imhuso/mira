import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  PRIVACY_DETECTOR_EXTENSION_POINT,
  type PrivacyDetector,
  type PrivacyFinding,
} from "@mira/privacy-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { privacyConfigSchema } from "../src/config/config-schema.ts";
import { PrivacyService } from "../src/privacy/privacy-service.ts";
import { SessionService } from "../src/session-service.ts";

const dirs: string[] = [];

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PrivacyService in-flight deduplication and abort isolation", () => {
  it("runs detector once when parallel sessions mask the same system prompt", async () => {
    const kernel = createKernel();
    let calls = 0;
    const gate = deferred<readonly PrivacyFinding[]>();
    const detector: PrivacyDetector = {
      id: "slow-model",
      kinds: [
        { kind: "API_KEY", category: "secret", label: { zh: "密钥", en: "API key" } },
        { kind: "EMAIL", category: "personal", label: { zh: "邮箱", en: "Email" } },
      ],
      async detect({ text }) {
        calls += 1;
        await gate.promise;
        const idx = text.indexOf("alice@example.test");
        return idx >= 0
          ? [{ start: idx, end: idx + "alice@example.test".length, kind: "EMAIL" }]
          : [];
      },
    };
    kernel.contributions.add(PRIVACY_DETECTOR_EXTENSION_POINT, detector, "test");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-dedup-"));
    dirs.push(dir);
    const config = privacyConfigSchema.parse({
      enabled: true,
      secrets: true,
      personal: true,
      providers: { magpie: "on" },
    });
    const service = new PrivacyService(kernel, {
      dataDir: dir,
      readConfig: () => config,
      storedSecrets: async () => [],
    });

    const sharedPrompt = "System prompt mentioning alice@example.test for four reviewers";
    const passes = [1, 2, 3, 4].map((i) =>
      service.begin({
        providerId: "magpie",
        modelId: "group/claude-sonnet",
        baseUrl: "http://127.0.0.1:8080",
        cwd: dir,
        sessionId: `reviewer-${i}`,
      })!,
    );

    const pending = passes.map((p) => p.mask([{ text: sharedPrompt }]));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);

    gate.resolve([]);
    const results = await Promise.all(pending);
    expect(calls).toBe(1);
    for (const [masked] of results) {
      expect(masked).toContain("{{EMAIL_");
      expect(masked).not.toContain("alice@example.test");
    }
  });

  it("isolates individual aborts and aborts underlying detector only when all waiters abort", async () => {
    const kernel = createKernel();
    let seenSignal: AbortSignal | undefined;
    const gate = deferred<void>();
    const detector: PrivacyDetector = {
      id: "cancellable-model",
      kinds: [
        { kind: "API_KEY", category: "secret", label: { zh: "密钥", en: "API key" } },
        { kind: "EMAIL", category: "personal", label: { zh: "邮箱", en: "Email" } },
      ],
      async detect({ signal }) {
        seenSignal = signal;
        await gate.promise;
        signal?.throwIfAborted();
        return [];
      },
    };
    kernel.contributions.add(PRIVACY_DETECTOR_EXTENSION_POINT, detector, "test");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-abort-"));
    dirs.push(dir);
    const config = privacyConfigSchema.parse({
      enabled: true,
      secrets: true,
      personal: true,
      providers: { magpie: "on" },
    });
    const service = new PrivacyService(kernel, {
      dataDir: dir,
      readConfig: () => config,
      storedSecrets: async () => [],
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const pass1 = service.begin({
      providerId: "magpie",
      modelId: "group/claude-sonnet",
      baseUrl: "http://127.0.0.1:8080",
      cwd: dir,
      sessionId: "s1",
      signal: ac1.signal,
    })!;
    const pass2 = service.begin({
      providerId: "magpie",
      modelId: "group/claude-sonnet",
      baseUrl: "http://127.0.0.1:8080",
      cwd: dir,
      sessionId: "s2",
      signal: ac2.signal,
    })!;

    const p1 = pass1.mask([{ text: "shared prompt" }]);
    const p2 = pass2.mask([{ text: "shared prompt" }]);
    await new Promise((r) => setTimeout(r, 10));

    // Aborting s1 must reject s1 without aborting the shared detector call.
    ac1.abort();
    await expect(p1).rejects.toThrow();
    expect(seenSignal?.aborted).toBe(false);

    // Aborting s2 (the last waiter) must abort the underlying detector signal.
    ac2.abort();
    await expect(p2).rejects.toThrow();
    expect(seenSignal?.aborted).toBe(true);
    gate.resolve();
  });
});

describe("SessionService slow turn-prep timing log", () => {
  it("logs one value-free warning line with per-phase durations when turn prep exceeds 3s", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kernel = createKernel();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-prep-log-"));
    dirs.push(dir);

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const runtimeSession = {
      ref: { runtimeId: "mock", sessionId: "rt-1" },
      async *prompt() {
        yield { type: "turn.end" as const, reason: "done" as const };
      },
      async abort() {},
      async dispose() {},
    };
    const runtime = {
      id: "mock",
      name: "Mock",
      capabilities: () => ({ streaming: true, turnContext: true }),
      listModels: async () => [],
      createSession: async () => runtimeSession,
      supportedApis: () => [],
    };
    kernel.services.register("runtime", runtime, "test");
    kernel.services.register(
      "git",
      {
        createSnapshot: async () => {
          fakeNow += 3_500;
          return { isRepo: false as const };
        },
      },
      "test",
    );

    const svc = new SessionService(kernel);
    const created = await svc.createSession({ cwd: dir });
    const secretPrompt = "PRIVATE_MESSAGE_CONTENT_MUST_NOT_APPEAR";
    await svc.prompt(created.id, { text: secretPrompt });

    const slowCalls = warn.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.includes("[session-service] slow turn prep"));
    expect(slowCalls).toHaveLength(1);
    expect(slowCalls[0]).toContain(`session=${created.id}`);
    expect(slowCalls[0]).toContain("turn=0");
    expect(slowCalls[0]).toContain("totalMs=3500");
    expect(slowCalls[0]).toContain("snapshot=3500ms");
    expect(slowCalls[0]).not.toContain(secretPrompt);
  });
});
