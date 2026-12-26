import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentModelSwitchRecord, AgentRecord, AgentTerminationRecord } from "@mira/store-api";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("SQLite agent reasons persistence", () => {
  it("persists termination.reason and modelSwitch across SQLite reopen", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-reasons-sqlite-"));
    const dbPath = path.join(dir, "state.sqlite");
    try {
      const term: AgentTerminationRecord = {
        by: "lead",
        trigger: "proc_kill",
        reason: "范围变更，终止旧任务",
        at: 1700000000000,
      };
      const ms: AgentModelSwitchRecord = {
        from: "magpie/group/claude-best",
        fromResolved: "anthropic/claude-opus-5-5",
        to: "openai/gpt-5.4",
        toVendor: "openai",
        reason: "cross_vendor",
        conflicts: [{ vendor: "anthropic", authors: ["编码-前端", "lead"] }],
        at: 1700000000100,
      };
      const rec: AgentRecord = {
        id: "agent_persist1",
        name: "评审-持久化",
        parentSessionId: "sess_1",
        role: "reviewer",
        model: "openai/gpt-5.4",
        status: "killed",
        assignment: "review",
        requestCount: 1,
        tokens: 0,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1700000000000,
        endedAt: 1700000000200,
        lastActivityAt: 1700000000200,
        termination: term,
        modelSwitch: ms,
        depth: 1,
      };

      const store1 = createSqliteStore({ filename: dbPath });
      await store1.agents.upsert(rec);
      store1.close();

      const store2 = createSqliteStore({ filename: dbPath });
      const loaded = await store2.agents.get(rec.id);
      store2.close();

      expect(loaded?.termination).toEqual(term);
      expect(loaded?.modelSwitch).toEqual(ms);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
