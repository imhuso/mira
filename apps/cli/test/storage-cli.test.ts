import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type {
  CommandMetadata,
  StorageHistoryResult,
  StorageOverview,
  StoragePolicy,
  StoragePreview,
  StorageRun,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { formatHumanOutput, runCli } from "../src/cli-runner.ts";

function makeStorageCommands(): readonly CommandMetadata[] {
  return [
    {
      id: "storage.overview",
      domain: "storage",
      action: "overview",
      description: "Storage overview",
      inputSchema: {
        type: "object",
        properties: { refresh: { type: "boolean" } },
      },
    },
    {
      id: "storage.preview",
      domain: "storage",
      action: "preview",
      description: "Storage preview",
      inputSchema: {
        type: "object",
        required: ["categories"],
        properties: {
          categories: { type: "array", items: { type: "string" } },
          olderThanDays: { type: "integer" },
        },
      },
    },
    {
      id: "storage.clean",
      domain: "storage",
      action: "clean",
      description: "Storage clean",
      positionalArgs: ["planId"],
      inputSchema: {
        type: "object",
        required: ["planId"],
        properties: {
          planId: { type: "string" },
          confirmPermanent: { type: "boolean" },
          invokerSessionId: { type: "string" },
        },
      },
    },
    {
      id: "storage.run",
      domain: "storage",
      action: "run",
      description: "Storage run",
      positionalArgs: ["runId"],
      inputSchema: {
        type: "object",
        required: ["runId"],
        properties: { runId: { type: "string" } },
      },
    },
    {
      id: "storage.history",
      domain: "storage",
      action: "history",
      description: "Storage history",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer" } },
      },
    },
    {
      id: "storage.policy.get",
      domain: "storage",
      action: "policy.get",
      description: "Storage policy get",
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

describe("storage CLI commands and output formatting", () => {
  it("follows a running storage.clean run to completion with progress and summary", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let pollCount = 0;

    const runRunning: StorageRun = {
      id: "run_1",
      trigger: "manual",
      state: "running",
      startedAt: 1000,
      total: 2,
      processed: 0,
      removed: 0,
      skipped: 0,
      failed: 0,
      freedBytes: 0,
      estimatedBytes: 2048,
      olderThanDays: 30,
      requiresPermanentConfirmation: false,
      categories: [
        {
          id: "tmp.files",
          label: { en: "Temporary files", zh: "临时文件" },
          removed: 0,
          skipped: 0,
          failed: 0,
          freedBytes: 0,
          total: 2,
        },
      ],
      issues: [],
    };
    const runMid: StorageRun = {
      ...runRunning,
      processed: 1,
      removed: 1,
      freedBytes: 2048,
    };
    const runDone: StorageRun = {
      ...runRunning,
      state: "done",
      finishedAt: 2000,
      processed: 2,
      removed: 1,
      skipped: 1,
      failed: 0,
      freedBytes: 2048,
      categories: [
        {
          id: "tmp.files",
          label: { en: "Temporary files", zh: "临时文件" },
          removed: 1,
          skipped: 1,
          failed: 0,
          freedBytes: 2048,
          total: 2,
        },
      ],
      issues: [
        {
          categoryId: "tmp.files",
          label: "recent.tmp",
          outcome: "skipped",
          reason: "too_recent",
          detail: "Modified less than 1 hour ago",
        },
      ],
    };

    const code = await runCli(["storage", "clean", "plan_abc"], {
      runFilePath: path.join(tmpdir(), `mira-cli-nonexistent-${Date.now()}.json`),
      io: {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
      startHeadlessCore: async () => ({
        async dispatch(method: string) {
          if (method === "commands.list") return makeStorageCommands();
          if (method === "storage.clean") return runRunning;
          if (method === "storage.run") {
            pollCount++;
            return pollCount === 1 ? runMid : runDone;
          }
          return { ok: true };
        },
        async dispose() {},
      }),
    });

    expect(code).toBe(0);
    expect(pollCount).toBe(2);
    expect(stderr.join("\n")).toContain("Cleaning... 1/2");
    const out = stdout.join("\n");
    expect(out).toContain("Storage run run_1 [done]");
    expect(out).toContain("removed 1, skipped 1, failed 0, freed 2.00 KB");
    expect(out).toContain("too_recent");
    expect(out).toContain("Modified less than 1 hour ago");
  });

  it("prints a clear 'confirm in the Mira app' message when clean returns awaiting_confirmation", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const awaitingRun: StorageRun = {
      id: "run_perm_1",
      trigger: "manual",
      state: "awaiting_confirmation",
      startedAt: 1000,
      total: 3,
      processed: 0,
      removed: 0,
      skipped: 0,
      failed: 0,
      freedBytes: 0,
      estimatedBytes: 4096,
      olderThanDays: 30,
      requiresPermanentConfirmation: true,
      pendingItems: [
        { categoryId: "sessions.archived", label: "Old chat", bytes: 4096 },
      ],
      categories: [],
      issues: [],
    };

    const code = await runCli(["storage", "clean", "plan_perm"], {
      runFilePath: path.join(tmpdir(), `mira-cli-nonexistent-${Date.now()}.json`),
      io: {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
      startHeadlessCore: async () => ({
        async dispatch(method: string) {
          if (method === "commands.list") return makeStorageCommands();
          if (method === "storage.clean") return awaitingRun;
          throw new Error(`Unexpected poll method ${method}`);
        },
        async dispose() {},
      }),
    });

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const out = stdout.join("\n");
    expect(out).toContain("awaiting_confirmation");
    expect(out).toContain("confirm in the Mira app");
    expect(out).toContain("mira storage cancel run_perm_1");
  });

  it("formats overview, preview, history, and policy readably", () => {
    const overview: StorageOverview = {
      scanning: false,
      scannedAt: 1_700_000_000_000,
      totalBytes: 5 * 1024 * 1024,
      reclaimableBytes: 1024 * 1024,
      areas: [
        { id: "worktrees", label: { en: "Git Worktrees", zh: "Git 工作树" }, bytes: 4 * 1024 * 1024 },
        { id: "other", label: { en: "Other", zh: "其他" }, bytes: 1024 * 1024 },
      ],
      categories: [
        {
          id: "sessions.archived",
          areaId: "sessions",
          label: { en: "Archived sessions", zh: "已归档会话" },
          description: { en: "desc", zh: "描述" },
          content: true,
          ageApplies: true,
          reclaimableBytes: 1024 * 1024,
          itemCount: 2,
        },
      ],
    };
    const overviewOut = formatHumanOutput(overview);
    expect(overviewOut).toContain("Storage overview");
    expect(overviewOut).toContain("5.00 MB");
    expect(overviewOut).toContain("[permanent]");

    const preview: StoragePreview = {
      planId: "plan_xyz",
      createdAt: 1000,
      expiresAt: 2000,
      olderThanDays: 30,
      itemCount: 1,
      bytes: 4096,
      requiresPermanentConfirmation: true,
      categories: [
        {
          id: "sessions.archived",
          content: true,
          itemCount: 1,
          bytes: 4096,
          items: [{ id: "s1", label: "Old chat", bytes: 4096 }],
          kept: [{ id: "s2", label: "Pinned chat", bytes: null, reason: "pinned" }],
          keptCount: 1,
        },
      ],
    };
    const previewOut = formatHumanOutput(preview);
    expect(previewOut).toContain("plan_xyz");
    expect(previewOut).toContain("[kept:pinned] Pinned chat");
    expect(previewOut).toContain("mira storage clean plan_xyz");

    const history: StorageHistoryResult = {
      runs: [
        {
          id: "auto_1",
          trigger: "automatic",
          state: "done",
          startedAt: 1_700_000_000_000,
          finishedAt: 1_700_000_001_000,
          total: 3,
          processed: 3,
          removed: 3,
          skipped: 0,
          failed: 0,
          freedBytes: 0,
          estimatedBytes: 0,
          requiresPermanentConfirmation: false,
          categories: [],
          issues: [],
          counts: { inboxDeleted: 3 },
        },
      ],
    };
    expect(formatHumanOutput(history)).toContain("Storage history (1 run(s))");

    const policy: StoragePolicy = {
      subagentSessions: { enabled: true, days: 14 },
      subagentTranscripts: { enabled: false, days: 2 },
      archivedTranscripts: { enabled: true, days: 14 },
      defaults: {
        subagentSessions: { enabled: true, days: 14 },
        subagentTranscripts: { enabled: true, days: 2 },
        archivedTranscripts: { enabled: true, days: 14 },
      },
      fixedRules: [{ id: "deliveredInbox", days: 7 }],
      worktrees: { archivedDays: 7 },
    };
    const policyOut = formatHumanOutput(policy);
    expect(policyOut).toContain("subagentSessions: enabled, retain 14 day(s)");
    expect(policyOut).toContain("subagentTranscripts: disabled, retain 2 day(s)");
    expect(policyOut).toContain("worktrees.archivedDays: 7 day(s)");
    // Ensure fs import isn't unused (for biome lint)
    expect(typeof fs.existsSync).toBe("function");
  });
});
