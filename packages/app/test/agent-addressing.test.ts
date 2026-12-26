import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AGENT_DIFF_MAX_TOTAL_LINES,
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  executeReadTool,
  executeWriteTool,
  LayeredConfigService,
  RoleRegistry,
  SessionInboxService,
  SessionService,
} from "../src/index.ts";

function makeFakeRuntime() {
  let seq = 0;
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: true,
    costTracking: false,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };

  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      prompts.push({ sessionId: ref.sessionId, text: input.text });
      yield { type: "text.delta", text: `Reply to: ${input.text.slice(0, 30)}` };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions) {
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${++seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return { runtime, prompts };
}

describe("T5 Addressing & Follow-up (agent://, history://, proc://, stalled-waiters)", () => {
  it("supports read agent://<id>/<field>, write agent://<id> follow-up, history://, and proc:// kill", async () => {
    const kernel = createKernel();
    const rt = makeFakeRuntime();
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 5,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "finder-1", task: "Find config" }],
    });
    const agent = spawned[0]!;
    await new Promise((r) => setTimeout(r, 40));

    // Record structured yield data
    await agents.recordYield(agent.childSessionId!, {
      data: { summary: "Found it", files: ["a.ts", "b.ts"] },
    });

    // read agent://list
    const listRes = await executeReadTool(
      { path: "agent://list" },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect((listRes.content[0] as { text: string }).text).toContain("finder-1");

    // read agent://<id>/<fieldPath>
    const fieldRes = await executeReadTool(
      { path: `agent://${agent.id}/files/1` },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect((fieldRes.content[0] as { text: string }).text).toBe("b.ts");

    // write agent://<id> follow-up -> resumes idle agent & increments continuationCount
    const writeRes = await executeWriteTool(
      { path: `agent://${agent.id}`, content: "Also check c.ts" },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect(writeRes.isError).toBeUndefined();
    const parsedWrite = JSON.parse((writeRes.content[0] as { text: string }).text) as {
      continuationCount: number;
    };
    expect(parsedWrite.continuationCount).toBe(1);

    await new Promise((r) => setTimeout(r, 40));

    // read history://<id>
    const histRes = await executeReadTool(
      { path: `history://${agent.id}` },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect(histRes.isError).toBeUndefined();
    expect((histRes.content[0] as { text: string }).text).toContain("Agent History: finder-1");

    // read proc://
    const procRes = await executeReadTool(
      { path: "proc://" },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect((procRes.content[0] as { text: string }).text).toContain(agent.id);

    // write proc://<id>/kill
    const killRes = await executeWriteTool(
      { path: `proc://${agent.id}/kill`, content: "" },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect(killRes.isError).toBeUndefined();
    expect(agents.findAgent(agent.id)?.status).toBe("killed");

    // Writing to killed agent returns explicit error
    const deadWrite = await executeWriteTool(
      { path: `agent://${agent.id}`, content: "hello?" },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect(deadWrite.isError).toBe(true);
    expect((deadWrite.content[0] as { text: string }).text).toContain("terminal state");

    agents.dispose();
    inbox.dispose();
  });

  it("injects stalled-waiters reminder when lead turn ends while a teammate is waiting on lead", async () => {
    const kernel = createKernel();
    const rt = makeFakeRuntime();
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 10,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: "/tmp" });
    agents.registerWaitingOnLead({
      agentId: "agent_wait1",
      agentName: "coder-wait",
      parentSessionId: parent.id,
      question: "Which API version should I target?",
    });

    // Lead finishes a turn without replying to the waiting agent
    await sessions.prompt(parent.id, { text: "Wrap up for now" });
    let reminderPrompt: (typeof rt.prompts)[number] | undefined;
    for (let i = 0; i < 30; i += 1) {
      reminderPrompt = rt.prompts.find((p) =>
        p.text.includes("coder-wait") && p.text.includes("Which API version"),
      );
      if (reminderPrompt) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(reminderPrompt).toBeDefined();

    agents.dispose();
    inbox.dispose();
  });

  it("supports pre-apply agent://.../diff & /files (with sensitive masking, out-of-scope tagging, 5000-line cap, cross-tree denial) and intercepts lateral peer writes into lead inbox", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-peer-bus-"));
    try {
      const patchPath = path.join(tmpRoot, "iso_author.patch");
      const samplePatch = [
        "diff --git a/src/auth.ts b/src/auth.ts",
        "index 1111111..2222222 100644",
        "--- a/src/auth.ts",
        "+++ b/src/auth.ts",
        "@@ -1,2 +1,3 @@",
        " export const auth = true;",
        "+export const verifyToken = () => 'ok';",
        "diff --git a/.env b/.env",
        "new file mode 100644",
        "index 0000000..3333333",
        "--- /dev/null",
        "+++ b/.env",
        "@@ -0,0 +1 @@",
        "+API_SECRET_KEY=super_secret_leaked_token_999",
        "diff --git a/packages/kernel/core.ts b/packages/kernel/core.ts",
        "index 4444444..5555555 100644",
        "--- a/packages/kernel/core.ts",
        "+++ b/packages/kernel/core.ts",
        "@@ -1 +1,2 @@",
        " export const k = 1;",
        "+export const forbiddenEdit = 2;",
      ].join("\n");
      fs.writeFileSync(patchPath, samplePatch, "utf8");

      const kernel = createKernel();
      const rt = makeFakeRuntime();
      kernel.services.register("runtime", rt.runtime);
      // Reviewer dispatch requires a provable cross-vendor model.
      const layered = new LayeredConfigService({
        homeDir: tmpRoot,
        globalConfigPath: path.join(tmpRoot, ".mira", "config.yml"),
      });
      layered.set("team.verifier.models", ["openai/gpt-5.4"], { scope: "project", cwd: tmpRoot });
      kernel.services.register("config.layered", layered);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel);
      const inbox = new SessionInboxService(kernel, sessions, {
        getConfig: () => ({
          userPromptFirst: true,
          steerWhileRunning: false,
          mergeWindowMs: 5000, // keep items queued in inbox so we can inspect directly
          maxItemChars: 6000,
          pauseAfterUserAbort: true,
        }),
      });
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          yieldReminderMax: 0,
        }),
      });
      kernel.services.register("inbox", inbox);
      kernel.services.register("agents", agents);

      const parent = await sessions.createSession({
        cwd: tmpRoot,
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const otherParent = await sessions.createSession({ cwd: tmpRoot });

      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            agent: "task",
            name: "编码-鉴权改造",
            task: "归属路径：`src/auth.ts`。禁碰路径：`packages/kernel/`、`docs/`。",
          },
          {
            agent: "reviewer",
            name: "评审-鉴权边界",
            task: "审阅同伴改动",
          },
          {
            agent: "task",
            name: "编码-下游调用",
            task: "对接上游接口",
          },
        ],
      });
      const author = spawned[0]!;
      const reviewer = spawned[1]!;
      const downstream = spawned[2]!;
      await new Promise((r) => setTimeout(r, 50));

      // Simulate isolated patch_ready completion on author
      await agents.recordYield(author.childSessionId!, {
        data: { summary: "鉴权完成", endpoint: "/v1/verify" },
      });
      const storeRecord = agents.findAgent(author.id)!;
      await (agents as unknown as { persist: (r: unknown, im?: boolean) => Promise<void> }).persist(
        {
          ...storeRecord,
          linesAdded: 3,
          linesRemoved: 0,
          isolation: {
            mode: "worktree",
            repoRoot: tmpRoot,
            worktreePath: path.join(tmpRoot, "wt-nonexistent"),
            branch: "mira/iso-author",
            baseCommit: "abc1234",
            applyPolicy: "patch",
            status: "patch_ready",
            patchPath,
            changedFiles: ["src/auth.ts", ".env", "packages/kernel/core.ts"],
            linesAdded: 3,
            linesRemoved: 0,
          },
        },
        true,
      );

      // 1. Sibling reviewer reads `agent://list`
      const listRes = await executeReadTool(
        { path: "agent://list" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      const listText = (listRes.content[0] as { text: string }).text;
      expect(listText).toContain("completed=true");
      expect(listText).toContain("isolation=patch_ready");
      expect(listText).toContain("changes=+3/-0 (3 files)");

      // 2. Sibling reviewer reads `agent://<name>/files` -> masks .env & tags out-of-scope packages/kernel/core.ts
      const filesRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/files" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      const filesText = (filesRes.content[0] as { text: string }).text;
      expect(filesText).toContain("- src/auth.ts");
      expect(filesText).toMatch(/\.env \[.*(?:内容已隐藏|content hidden)/);
      expect(filesText).toMatch(/packages\/kernel\/core\.ts \[.*(?:越界警告|OUT_OF_SCOPE)/);

      // 3. Sibling reviewer reads `agent://<name>/diff` pre-apply -> sees auth.ts diff, NEVER sees .env secret value
      const diffRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/diff" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      const diffText = (diffRes.content[0] as { text: string }).text;
      expect(diffText).toContain("verifyToken");
      expect(diffText).not.toContain("super_secret_leaked_token_999");
      expect(diffText).toMatch(/内容已隐藏|content hidden/);

      // Per-file diff filter + line slicing
      const singleDiffRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/diff/src/auth.ts:1-6" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      const singleDiffText = (singleDiffRes.content[0] as { text: string }).text;
      expect(singleDiffText).toContain("src/auth.ts");
      expect(singleDiffText).not.toContain("packages/kernel/core.ts");

      // Explicit `agent://<name>/yield` and `/yield/<field>`
      const yieldRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/yield/endpoint" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      expect((yieldRes.content[0] as { text: string }).text).toBe("/v1/verify");

      // 4. Cross-tree access is denied
      const deniedRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/diff" },
        { metadata: { sessionId: otherParent.id } },
        kernel,
      );
      expect(deniedRes.isError).toBe(true);

      // 5. > 5000 line patch triggers capacity guard summary instead of dumping full diff
      const hugeLines = [
        "diff --git a/src/huge.ts b/src/huge.ts",
        "index 1111111..2222222 100644",
        "--- a/src/huge.ts",
        "+++ b/src/huge.ts",
        `@@ -1,1 +1,${AGENT_DIFF_MAX_TOTAL_LINES + 10} @@`,
      ];
      for (let i = 0; i < AGENT_DIFF_MAX_TOTAL_LINES + 10; i++) {
        hugeLines.push(`+export const line_${i} = ${i};`);
      }
      fs.writeFileSync(patchPath, hugeLines.join("\n"), "utf8");
      const cappedRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/diff" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      const cappedText = (cappedRes.content[0] as { text: string }).text;
      expect(cappedText).toContain(String(AGENT_DIFF_MAX_TOTAL_LINES));
      expect(cappedText).toContain("agent://编码-鉴权改造/diff/");
      expect(cappedText).not.toContain("line_4999");

      // Per-file read with range still works on huge diff
      const hugeSliceRes = await executeReadTool(
        { path: "agent://编码-鉴权改造/diff/src/huge.ts:1-15" },
        { metadata: { sessionId: reviewer.childSessionId } },
        kernel,
      );
      expect((hugeSliceRes.content[0] as { text: string }).text).toContain("line_0");

      // 6. Lateral peer write is intercepted -> does NOT wake sibling, routes to lead inbox
      const beforeCont = agents.findAgent(author.id)!.continuationCount;
      const peerWriteRes = await executeWriteTool(
        {
          path: "agent://编码-鉴权改造",
          content: "请补充返回 token 过期时间戳",
        },
        { metadata: { sessionId: downstream.childSessionId } },
        kernel,
      );
      expect(peerWriteRes.isError).toBeUndefined();
      expect((peerWriteRes.content[0] as { text: string }).text).toMatch(
        /转交主控收件箱|routed to the lead session inbox/,
      );
      // Author was NOT woken directly
      expect(agents.findAgent(author.id)!.continuationCount).toBe(beforeCont);
      // Lead inbox received the intercepted peer message
      const leadInbox = await inbox.list(parent.id);
      const intercepted = leadInbox.find(
        (item) =>
          item.kind === "agent.message" &&
          item.sourceId === downstream.id &&
          (item.payload as { interceptedPeerWrite?: boolean })?.interceptedPeerWrite === true,
      );
      expect(intercepted).toBeDefined();

      agents.dispose();
      inbox.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
