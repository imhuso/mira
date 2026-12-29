import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import {
  AgentService,
  LayeredConfigService,
  MiraConfigStore,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  pickCrossVendorVerifierModel,
} from "../src/index.ts";
import { formatInboxDelivery } from "../src/session-inbox.ts";
import { readInternalUrl, writeInternalUrl } from "../src/tools/internal-url.ts";

function makeRuntime() {
  let seq = 0;
  return {
    id: "fake",
    label: "Fake",
    capabilities() {
      return {
        streaming: true,
        toolCalls: true,
        modelSwitching: true,
        modelSwitchInTurn: false,
        thinkingLevels: true,
      };
    },
    async createSession(input: { model?: { provider: string; id: string } }) {
      const sessionId = `rt_${++seq}`;
      return {
        ref: { runtimeId: "fake", sessionId },
        model: input.model,
        async prompt() {},
        async abort() {},
        async dispose() {},
        async setModel() {},
        async setThinkingLevel() {},
        subscribe() {
          return () => {};
        },
      };
    },
    async dispose() {},
  };
}

async function setupHarness(opts?: {
  parentModel?: { provider: string; id: string };
  verifierModels?: string[];
}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-reasons-home-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-reasons-repo-"));
  const kernel = createKernel();
  kernel.services.register("runtime", makeRuntime());
  const globalConfigPath = path.join(homeDir, ".mira", "config.yml");
  const configStore = new MiraConfigStore(globalConfigPath);
  configStore.write({ language: "zh-CN" });
  kernel.services.register("mira.config.store", configStore);
  const layered = new LayeredConfigService({ homeDir, globalConfigPath });
  if (opts?.verifierModels) {
    layered.set("team.verifier.models", opts.verifierModels, {
      scope: "project",
      cwd: repoDir,
    });
  }
  kernel.services.register("config.layered", layered);
  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions);
  const roles = new RoleRegistry(kernel);
  const agents = new AgentService(kernel, sessions, roles, inbox);
  kernel.services.register("agents", agents);
  const parent = await sessions.createSession({
    cwd: repoDir,
    permissionMode: "auto",
    model: opts?.parentModel ?? { provider: "anthropic", id: "claude-opus-5-5" },
  });
  return {
    kernel,
    sessions,
    inbox,
    agents,
    parent,
    repoDir,
    async cleanup() {
      await agents.killAll({ sessionId: parent.id, deliverToParent: false }).catch(() => {});
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    },
  };
}

describe("agent modelSwitch, termination reasons, and concise cross-vendor rejection", () => {
  it("records modelSwitch and emits clear warning when cross-vendor rule switches reviewer model", async () => {
    const h = await setupHarness({
      parentModel: { provider: "anthropic", id: "claude-opus-5-5" },
      verifierModels: ["openai/gpt-5.4"],
    });
    try {
      const res = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [
          { task: "implement feature", agent: "task", name: "编码-甲" },
          { task: "review feature", agent: "reviewer", name: "评审-甲", reviews: ["编码-甲"] },
        ],
      });
      const reviewer = res.agents[1]!;
      expect(reviewer.model).toBe("openai/gpt-5.4");
      expect(reviewer.modelSwitch).toBeDefined();
      expect(reviewer.modelSwitch?.reason).toBe("cross_vendor");
      expect(reviewer.modelSwitch?.to).toBe("openai/gpt-5.4");
      expect(reviewer.modelSwitch?.toVendor).toBe("openai");
      expect(reviewer.modelSwitch?.conflicts).toEqual([
        { vendor: "anthropic", authors: ["编码-甲"] },
      ]);

      expect(res.warnings).toBeDefined();
      const warn = res.warnings!.find((w) => w.includes("评审-甲"));
      expect(warn).toBeDefined();
      expect(warn).toContain("openai/gpt-5.4");
      expect(warn).toContain("并非渠道故障");
      expect(warn).toContain("无需终止重派");
      expect(warn).toContain("anthropic");
      expect(warn).toContain("编码-甲");

      const toolCtx = {
        cwd: h.repoDir,
        session: { id: h.parent.id },
      } as unknown as Parameters<typeof readInternalUrl>[1];
      const readRes = await readInternalUrl(`agent://${reviewer.id}`, toolCtx, h.kernel);
      expect(readRes).toBeDefined();
      const text = readRes!.content[0]?.type === "text" ? readRes!.content[0].text : "";
      expect(text).toContain("Model switched (cross_vendor)");
      expect(text).toContain("openai/gpt-5.4");
    } finally {
      await h.cleanup();
    }
  });

  it("records termination with by=lead and consistent reason across record, inbox, notice, and tool output", async () => {
    const h = await setupHarness({
      parentModel: { provider: "anthropic", id: "claude-opus-5-5" },
      verifierModels: ["openai/gpt-5.4"],
    });
    try {
      const res = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [
          { task: "code task", agent: "task", name: "编码-普通" },
          { task: "review task", agent: "reviewer", name: "评审-核验", reviews: ["编码-普通"] },
        ],
      });
      const coder = res.agents[0]!;
      const reviewer = res.agents[1]!;

      const coderReason = "需求已取消，不再需要该改动";
      const toolCtx = {
        cwd: h.repoDir,
        session: { id: h.parent.id },
      } as unknown as Parameters<typeof writeInternalUrl>[2];
      const coderKillOut = await writeInternalUrl(
        `proc://${coder.id}/kill`,
        coderReason,
        toolCtx,
        h.kernel,
      );
      expect(coderKillOut).toBeDefined();
      const coderKillText =
        coderKillOut!.content[0]?.type === "text" ? coderKillOut!.content[0].text : "";
      expect(coderKillText).toContain("by lead");
      expect(coderKillText).toContain(coderReason);

      const killedCoder = h.agents.findAgent(coder.id)!;
      expect(killedCoder.termination?.by).toBe("lead");
      expect(killedCoder.termination?.reason).toBe(coderReason);
      expect(killedCoder.reasonCode).toBe("killed");
      expect(killedCoder.reasonText).toContain("主控");
      expect(killedCoder.reasonText).toContain(coderReason);
      expect(killedCoder.reasonText).not.toContain("被 user 终止");

      // Normal teammate should NOT generate a verifier replacement system.notice
      const inboxAfterCoder = await h.inbox.list(h.parent.id);
      const verifierNoticeForCoder = inboxAfterCoder.find(
        (m) => m.kind === "system.notice" && m.sourceId === `verifier-terminated:${coder.id}`,
      );
      expect(verifierNoticeForCoder).toBeUndefined();
      const coderResultMsg = inboxAfterCoder.find(
        (m) => m.kind === "agent.result" && m.sourceId === coder.id,
      );
      expect(coderResultMsg).toBeDefined();
      const coderPayload = coderResultMsg!.payload as Record<string, unknown>;
      expect(coderPayload.termination).toMatchObject({
        by: "lead",
        reason: coderReason,
      });
      expect(String(coderPayload.body)).toContain(coderReason);

      // Verifier termination SHOULD emit system.notice with Chinese actor label and same reason
      const reviewerReason = "评审范围调整，稍后重新派发";
      const revKillOut = await writeInternalUrl(
        `proc://${reviewer.id}/kill`,
        reviewerReason,
        toolCtx,
        h.kernel,
      );
      expect(revKillOut).toBeDefined();
      const revKillText =
        revKillOut!.content[0]?.type === "text" ? revKillOut!.content[0].text : "";
      expect(revKillText).toContain("by lead");
      expect(revKillText).toContain(reviewerReason);

      const inboxAfterRev = await h.inbox.list(h.parent.id);
      const verifierNotice = inboxAfterRev.find(
        (m) => m.kind === "system.notice" && m.sourceId === `verifier-terminated:${reviewer.id}`,
      );
      expect(verifierNotice).toBeDefined();
      const noticeMsg = String((verifierNotice!.payload as Record<string, unknown>).message ?? "");
      expect(noticeMsg).toContain("terminated by lead");
      expect(noticeMsg).toContain(reviewerReason);
      expect(noticeMsg).not.toContain("terminated by user");
      expect((verifierNotice!.payload as Record<string, unknown>).notice).toMatchObject({
        code: "verifierTerminated",
        agents: [{ id: reviewer.id, name: reviewer.name, role: reviewer.role }],
        params: { missingKind: "review" },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("records user termination with default by=user and empty reason wording", async () => {
    const h = await setupHarness();
    try {
      const res = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "work", agent: "task", name: "编码-用户停" }],
      });
      const agent = res.agents[0]!;
      const killed = await h.agents.kill(agent.id);
      expect(killed.termination?.by).toBe("user");
      expect(killed.termination?.reason).toBeUndefined();
      expect(killed.reasonText).toContain("用户");
      expect(killed.reasonText).toContain("未填写原因");
      expect(killed.reasonText).not.toContain("被 user 终止");
    } finally {
      await h.cleanup();
    }
  });

  it("produces concise cross-vendor rejection when 12+ commits conflict without listing SHAs", () => {
    const commits = Array.from({ length: 14 }, (_, i) => ({
      actor: i < 8 ? `编码-前端-${i + 1}` : `编码-后端-${i - 7}`,
      commit: `${(i + 10).toString(16).padStart(40, "a")}`,
      servedModel: i < 8 ? "anthropic/claude-opus-5-5" : "google/gemini-3-pro",
      vendor: i < 8 ? "anthropic" : "google",
    }));

    const res = pickCrossVendorVerifierModel({
      authors: commits,
      candidateModelString: "anthropic/claude-sonnet-4-6",
      verifierModels: ["google/gemini-3-pro"],
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;

    const lines = res.error.split("\n");
    expect(lines[0]).toMatch(/^派发被拒：/);
    expect(res.error).toContain("处理办法：");
    expect(res.error).toContain("申请下调严谨度");
    expect(res.error).toContain("不得改用同厂商模型或只读角色顶替");
    expect(res.error).not.toContain("lower_rigor");
    expect(res.error).not.toContain("conflictingAuthors");
    expect(res.error).not.toContain("servedModel");
    expect(res.error).toContain("anthropic：");
    expect(res.error).toContain("等共 8 人");
    expect(res.error).toContain("google：");
    expect(res.error).toContain("team://rigor");
    // Must not list raw commit SHAs
    expect(res.error).not.toMatch(/[0-9a-f]{8,40}/i);
    expect(res.error.length).toBeLessThan(500);
  });

  it("propagates lead termination to child subagents with parent name and reason", async () => {
    const h = await setupHarness();
    try {
      const parentRes = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "lead sub-work", agent: "task", name: "上级队员" }],
      });
      const parentAgent = h.agents.findAgent(parentRes.agents[0]!.id)!;
      expect(parentAgent.childSessionId).toBeDefined();

      const childRes = await h.agents.spawn({
        parentSessionId: parentAgent.childSessionId!,
        tasks: [{ task: "nested work", agent: "task", name: "下级队员" }],
      });
      const childAgent = childRes.agents[0]!;

      await h.agents.kill(parentAgent.id, {
        by: "lead",
        trigger: "proc_kill",
        reason: "上级方向调整",
      });

      const stoppedChild = h.agents.findAgent(childAgent.id)!;
      expect(stoppedChild.status).toBe("aborted");
      expect(stoppedChild.termination?.by).toBe("lead");
      expect(stoppedChild.termination?.reason).toContain("上级队员「上级队员」已被终止");
      expect(stoppedChild.termination?.reason).toContain("上级方向调整");
    } finally {
      await h.cleanup();
    }
  });

  it("records system termination with readable reason on session archive", async () => {
    const h = await setupHarness();
    try {
      const res = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "work", agent: "task", name: "归档测试队员" }],
      });
      const agent = res.agents[0]!;
      await h.sessions.archiveSession(h.parent.id, { force: true });

      const stopped = h.agents.findAgent(agent.id)!;
      expect(stopped.status).toBe("aborted");
      expect(stopped.termination?.by).toBe("system");
      expect(stopped.termination?.reason).toBe("会话已归档");
      expect(stopped.reasonText).toContain("系统");
      expect(stopped.reasonText).toContain("会话已归档");
    } finally {
      await h.cleanup();
    }
  });

  it("clears termination on message() continuation while preserving modelSwitch", async () => {
    const h = await setupHarness({
      parentModel: { provider: "anthropic", id: "claude-opus-5-5" },
      verifierModels: ["openai/gpt-5.4"],
    });
    try {
      const res = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [
          { task: "code", agent: "task", name: "编码-续跑" },
          { task: "review", agent: "reviewer", name: "评审-续跑", reviews: ["编码-续跑"] },
        ],
      });
      const reviewer = res.agents[1]!;
      expect(reviewer.modelSwitch).toBeDefined();

      const stopped = await h.agents.stop(reviewer.id, {
        by: "user",
        trigger: "stop",
        reason: "先暂停一下",
      });
      expect(stopped.termination?.reason).toBe("先暂停一下");

      const resumed = await h.agents.message(reviewer.id, "继续评审剩余文件");
      expect(resumed.termination).toBeUndefined();
      expect(resumed.modelSwitch).toBeDefined();
      expect(resumed.modelSwitch?.to).toBe("openai/gpt-5.4");
    } finally {
      await h.cleanup();
    }
  });

  it("formats multiline cross-vendor spawn rejection cleanly without duplicating prefix", async () => {
    const h = await setupHarness({
      parentModel: { provider: "anthropic", id: "claude-opus-5-5" },
      verifierModels: ["anthropic/claude-sonnet-4-6"],
    });
    try {
      let errMsg = "";
      try {
        await h.agents.spawn({
          parentSessionId: h.parent.id,
          tasks: [{ task: "review", agent: "reviewer", name: "评审-被拒" }],
        });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      const lines = errMsg.split("\n");
      expect(lines[0]).toMatch(/^Task #1 "评审-被拒" failed dispatch validation:/);
      expect(errMsg).toContain("whole batch was NOT dispatched");
      expect(errMsg).toContain("处理办法：");
      expect(errMsg).toContain("team://rigor");
    } finally {
      await h.cleanup();
    }
  });

  it("preserves termination and modelSwitch in inboxMeta.items for agent.result and verifier system.notice across replay", async () => {
    const h = await setupHarness({
      parentModel: { provider: "anthropic", id: "claude-opus-5-5" },
      verifierModels: ["openai/gpt-5.4"],
    });
    try {
      const res = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [
          { task: "code", agent: "task", name: "编码-信箱" },
          { task: "review", agent: "reviewer", name: "评审-信箱", reviews: ["编码-信箱"] },
        ],
      });
      const reviewer = res.agents[1]!;
      expect(reviewer.modelSwitch).toBeDefined();

      const reason = "核验范围调整，暂先终止";
      await h.agents.kill(reviewer.id, {
        by: "lead",
        trigger: "proc_kill",
        reason,
      });

      const items = await h.inbox.list(h.parent.id);
      const formatted = formatInboxDelivery(items, 4000);
      const resultMeta = formatted.meta.items.find(
        (i) => i.kind === "agent.result" && i.sourceId === reviewer.id,
      );
      expect(resultMeta).toBeDefined();
      expect(resultMeta?.termination).toMatchObject({ by: "lead", reason });
      expect(resultMeta?.modelSwitch).toMatchObject({
        reason: "cross_vendor",
        to: "openai/gpt-5.4",
      });

      const noticeMeta = formatted.meta.items.find(
        (i) => i.kind === "system.notice" && i.sourceId === `verifier-terminated:${reviewer.id}`,
      );
      expect(noticeMeta).toBeDefined();
      expect(noticeMeta?.termination).toMatchObject({ by: "lead", reason });

      // Simulate history replay serialization/deserialization
      const replayed = JSON.parse(JSON.stringify(formatted.meta)) as typeof formatted.meta;
      const replayedResult = replayed.items.find(
        (i) => i.kind === "agent.result" && i.sourceId === reviewer.id,
      );
      expect(replayedResult?.termination).toMatchObject({ by: "lead", reason });
      expect(replayedResult?.modelSwitch).toMatchObject({
        reason: "cross_vendor",
        to: "openai/gpt-5.4",
      });
    } finally {
      await h.cleanup();
    }
  });
});
