import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import { SessionService } from "../src/session-service.ts";
import { UnattendedService } from "../src/unattended-service.ts";

function createStubRuntime(options?: { onPrompt?: (input: UserInput) => void }) {
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  let n = 0;
  const prompts: string[] = [];
  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels() {
      return [{ id: "stub-model", name: "Stub", provider: "stub", contextWindow: 8192 }];
    },
    async createSession(): Promise<RuntimeSession> {
      const id = `stub-${++n}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          prompts.push(input.text);
          options?.onPrompt?.(input);
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
  return { runtime, prompts };
}

describe("autopilot session user takeover", () => {
  const cleanup: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
  });

  function setup(options?: { onPrompt?: (input: UserInput) => void }) {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-autopilot-takeover-"));
    const kernel: Kernel = createKernel();
    const rt = createStubRuntime(options);
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "stub");
    kernel.services.register("runtime", rt.runtime);
    const sessions = new SessionService(kernel);
    const unattended = new UnattendedService(kernel, sessions, { now: () => 5000 });
    kernel.services.register("unattended", unattended, "core");

    const changed: Array<{ scope?: string; on: boolean; note?: string }> = [];
    kernel.events.on("unattended.changed", (evt) => {
      const payload = evt as { scope?: string; on: boolean; state?: { note?: string } };
      changed.push({ scope: payload.scope, on: payload.on, note: payload.state?.note });
    });

    cleanup.push(() => {
      fs.rmSync(repoDir, { recursive: true, force: true });
    });
    return { kernel, rt, sessions, unattended, changed, repoDir };
  }

  async function createManagedSession(
    sessions: SessionService,
    repoDir: string,
    managed: boolean,
  ) {
    return sessions.createSession({
      cwd: repoDir,
      ...(managed ? { metadata: { autopilot: { projectCwd: repoDir, batch: 1 } } } : {}),
    });
  }

  it("keeps solo unattended enabled on a real user prompt (interjection)", async () => {
    const soloStateDuringPrompt: boolean[] = [];
    const { sessions, unattended, changed, repoDir } = setup({
      onPrompt: () => {
        soloStateDuringPrompt.push(unattended.isSoloUnattendedOn(session.id));
      },
    });
    const session = await createManagedSession(sessions, repoDir, true);
    await unattended.set({ scope: session.id, on: true });
    expect(unattended.isSoloUnattendedOn(session.id)).toBe(true);
    changed.length = 0;

    await sessions.beginPrompt(session.id, { text: "Quick hint, keep going" });

    expect(unattended.isSoloUnattendedOn(session.id)).toBe(true);
    expect(changed).toEqual([]);
    expect(soloStateDuringPrompt).toEqual([true]);
  });

  it("leaves non-autopilot sessions' solo unattended untouched", async () => {
    const { sessions, unattended, changed, repoDir } = setup();
    const session = await createManagedSession(sessions, repoDir, false);
    await unattended.set({ scope: session.id, on: true });
    changed.length = 0;

    await sessions.beginPrompt(session.id, { text: "normal message" });

    expect(unattended.isSoloUnattendedOn(session.id)).toBe(true);
    expect(changed).toEqual([]);
  });

  it("does not trigger for programmatic turns or system continuations", async () => {
    const { sessions, unattended, repoDir } = setup();
    const session = await createManagedSession(sessions, repoDir, true);
    await unattended.set({ scope: session.id, on: true });

    await sessions.beginPrompt(
      session.id,
      { text: "automation prompt" },
      { source: "user", programmatic: true },
    );
    expect(unattended.isSoloUnattendedOn(session.id)).toBe(true);

    await sessions.beginPrompt(
      session.id,
      { text: "continue" },
      { source: "system" },
    );
    expect(unattended.isSoloUnattendedOn(session.id)).toBe(true);
  });

  it("does not affect the global away state when explicitly turning off solo unattended on a managed session", async () => {
    const { sessions, unattended, kernel, repoDir } = setup();
    await unattended.set({ scope: "all", on: true });
    const session = await createManagedSession(sessions, repoDir, true);
    await unattended.set({ scope: session.id, on: true });
    expect(unattended.isGlobalOn()).toBe(true);

    // Plain user prompt is an interjection and keeps both solo and global unattended on.
    await sessions.beginPrompt(session.id, { text: "Quick hint" });
    expect(unattended.isSoloUnattendedOn(session.id)).toBe(true);
    expect(unattended.isGlobalOn()).toBe(true);

    // Explicit solo unattended off turns only this session off without touching global away.
    await unattended.set({ scope: session.id, on: false });
    expect(unattended.isSoloUnattendedOn(session.id)).toBe(false);
    expect(unattended.isGlobalOn()).toBe(true);
    expect((await unattended.status()).globalOn).toBe(true);
    void kernel;
  });

  it("does not emit a takeover change when the managed session's solo unattended is already off", async () => {
    const { sessions, unattended, changed, repoDir } = setup();
    const session = await createManagedSession(sessions, repoDir, true);
    changed.length = 0;

    await sessions.beginPrompt(session.id, { text: "already taken over" });

    expect(changed).toEqual([]);
    expect(unattended.isSoloUnattendedOn(session.id)).toBe(false);
  });
});
