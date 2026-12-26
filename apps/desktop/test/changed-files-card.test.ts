import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { ChangedFilesCard } from "../src/components/stream/ChangedFilesCard.tsx";
import { StructuredYieldBody } from "../src/components/stream/StructuredYieldBody.tsx";
import {
  buildChangedFilesSummary,
  type ChangedFileBatchesCache,
  type DescendantSessionsCache,
  EMPTY_CHANGED_FILE_BATCHES,
  EMPTY_DESCENDANT_SESSIONS,
  parseToolOutputFileMutations,
  selectStabilizedAgentIsolationBatches,
  selectStabilizedChildSessionBatches,
  selectStabilizedDescendantSessions,
} from "../src/lib/changed-files-summary.ts";
import { preloadCmLanguage } from "../src/lib/codemirror-setup.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

// These cases cover expanded card content, so render in detailed mode.
Object.assign(useSettingsStore.getInitialState(), { compactStream: false });

describe("changed-files-summary & ChangedFilesCard", () => {
  it("parses multi-file edit output with real line numbers, moves, deletions, and per-file diagnostics", () => {
    const output = [
      "[apps/desktop/src/Alpha.tsx#1A2B] (+2 -1)",
      "--- a/apps/desktop/src/Alpha.tsx",
      "+++ b/apps/desktop/src/Alpha.tsx",
      "@@ -10,3 +10,4 @@",
      " export function Alpha() {",
      "-  return null;",
      "+  const ready = true;",
      "+  return ready ? <div /> : null;",
      " }",
      "",
      "[apps/desktop/src/Legacy.ts -> apps/desktop/src/Modern.ts#3C4D] (+1 -0)",
      "--- a/apps/desktop/src/Legacy.ts",
      "+++ b/apps/desktop/src/Modern.ts",
      "@@ -1,1 +1,2 @@",
      " export const v = 1;",
      "+export const v2 = 2;",
      "",
      "[apps/desktop/src/Obsolete.ts] (deleted)",
      "",
      "Diagnostics (1 error, 1 warning):",
      "  apps/desktop/src/Alpha.tsx:11:9 error [TS2322]: Type mismatch",
      "  apps/desktop/src/Modern.ts:2:14 warn [TS6133]: Unused export",
    ].join("\n");

    const blocks = parseToolOutputFileMutations(output, "/repo");
    expect(blocks).toHaveLength(3);

    expect(blocks[0]?.filePath).toBe("apps/desktop/src/Alpha.tsx");
    expect(blocks[0]?.operation).toBe("modified");
    expect(blocks[0]?.additions).toBe(2);
    expect(blocks[0]?.deletions).toBe(1);
    expect(blocks[0]?.diagnosticErrors).toBe(1);
    expect(blocks[0]?.diff?.lines.find((l) => l.kind === "add")?.newLine).toBe(11);

    expect(blocks[1]?.filePath).toBe("apps/desktop/src/Modern.ts");
    expect(blocks[1]?.previousPath).toBe("apps/desktop/src/Legacy.ts");
    expect(blocks[1]?.operation).toBe("moved");
    expect(blocks[1]?.diagnosticWarnings).toBe(1);

    expect(blocks[2]?.filePath).toBe("apps/desktop/src/Obsolete.ts");
    expect(blocks[2]?.operation).toBe("deleted");
  });

  it("renders rich end-of-session ChangedFilesCard with badges, diffstat bars, contributor attribution, and scope toggle", async () => {
    await preloadCmLanguage("src/feature.ts");

    const summary = buildChangedFilesSummary({
      cwd: "/repo",
      batches: [
        {
          sessionId: "main",
          changedFiles: ["/repo/src/created.ts", "/repo/src/feature.ts"],
          toolCalls: [
            {
              id: "tc-write",
              name: "write",
              status: "done",
              input: { path: "src/created.ts", content: "export const a = 1;\nexport const b = 2;" },
              output: "[src/created.ts#AAAA] Wrote 2 lines (39 bytes, created).",
            },
            {
              id: "tc-edit-1",
              name: "edit",
              status: "done",
              input: { path: "src/feature.ts", oldText: "const x = 1;", newText: "const x = 2;" },
              output: [
                "[src/feature.ts#BBBB] (+1 -1)",
                "--- a/src/feature.ts",
                "+++ b/src/feature.ts",
                "@@ -42,1 +42,1 @@",
                "-const x = 1;",
                "+const x = 2;",
              ].join("\n"),
            },
            {
              id: "tc-edit-2",
              name: "edit",
              status: "done",
              input: { path: "src/feature.ts", oldText: "const x = 2;", newText: "const x = 3;" },
              output: [
                "[src/feature.ts#CCCC] (+1 -1)",
                "--- a/src/feature.ts",
                "+++ b/src/feature.ts",
                "@@ -42,1 +42,1 @@",
                "-const x = 2;",
                "+const x = 3;",
              ].join("\n"),
            },
          ],
        },
        {
          sessionId: "sub-1",
          changedFiles: ["/repo/src/worker-out.ts"],
          toolCalls: [
            {
              id: "tc-sub-write",
              name: "write",
              status: "done",
              input: { path: "src/worker-out.ts", content: "export const ok = true;" },
              output: "[src/worker-out.ts#DDDD] Wrote 1 lines (23 bytes, created).",
            },
          ],
          contributor: { sessionId: "sub-1", label: "coder-1" },
        },
      ],
    });

    expect(summary.entries).toHaveLength(3);
    expect(summary.addedCount).toBe(2);
    expect(summary.modifiedCount).toBe(1);
    expect(summary.totalAdditions).toBe(5);
    expect(summary.totalDeletions).toBe(2);

    const featureEntry = summary.entries.find((e) => e.relPath === "src/feature.ts");
    expect(featureEntry?.editCount).toBe(2);
    expect(featureEntry?.firstChangedLine).toBe(42);

    const workerEntry = summary.entries.find((e) => e.relPath === "src/worker-out.ts");
    expect(workerEntry?.contributors[0]?.label).toBe("coder-1");

    // End-of-session card in detailed mode with broader sessionBatches than current turn
    const html = renderToStaticMarkup(
      createElement(ChangedFilesCard, {
        disclosureId: "files",
        files: ["/repo/src/feature.ts"],
        toolCalls: [
          {
            id: "tc-edit-2",
            name: "edit",
            status: "done",
            input: { path: "src/feature.ts", oldText: "const x = 2;", newText: "const x = 3;" },
          },
        ],
        sessionBatches: [
          {
            sessionId: "main",
            changedFiles: ["/repo/src/created.ts", "/repo/src/feature.ts"],
            toolCalls: [
              {
                id: "tc-write",
                name: "write",
                status: "done",
                input: { path: "src/created.ts", content: "export const a = 1;" },
                output: "[src/created.ts#AAAA] Wrote 1 lines (19 bytes, created).",
              },
              {
                id: "tc-edit-2",
                name: "edit",
                status: "done",
                input: { path: "src/feature.ts", oldText: "const x = 2;", newText: "const x = 3;" },
              },
            ],
          },
          {
            sessionId: "sub-1",
            changedFiles: ["/repo/src/worker-out.ts"],
            toolCalls: [],
            contributor: { sessionId: "sub-1", label: "coder-1" },
          },
        ],
        cwd: "/repo",
        streaming: false,
      }),
    );

    expect(html).toContain('data-open="true"');
    expect(html).toContain("created.ts");
    expect(html).toContain("feature.ts");
    expect(html).toContain("worker-out.ts");
    expect(html).toContain("coder-1");
    expect(html).toMatch(/Added|新建/);
    expect(html).toMatch(/Session 3|会话 3/);
    expect(html).toMatch(/Turn 1|本轮 1/);
    expect(html).toMatch(/Review|审阅/);
  });

  it("renders session-wide changed files on final verification turn even when turn files is empty", () => {
    const html = renderToStaticMarkup(
      createElement(ChangedFilesCard, {
        disclosureId: "files",
        files: [],
        toolCalls: [],
        sessionBatches: [
          {
            sessionId: "main",
            changedFiles: ["packages/app/src/index.ts"],
            toolCalls: [
              {
                id: "tc-1",
                name: "edit",
                status: "done",
                input: { path: "packages/app/src/index.ts", oldText: "a", newText: "b" },
              },
            ],
          },
        ],
        cwd: "/repo",
        streaming: false,
      }),
    );

    expect(html).toContain("index.ts");
    expect(html).toContain("packages/app/src");
    expect(html).toMatch(/changed in session|会话共 1 个文件改动/);
  });

  it("renders bare file references in StructuredYieldBody items as clickable file chips", () => {
    const html = renderToStaticMarkup(
      createElement(StructuredYieldBody, {
        parsed: {
          kind: "structured",
          primaryText: "Implemented requested changes.",
          rawJson: "{}",
          fields: [
            {
              key: "files",
              value: "",
              items: ["apps/desktop/src/App.tsx", "packages/kernel/src/kernel.ts"],
              tone: "default",
            },
          ],
        },
      }),
    );

    expect(html).toContain("mira-file-chip");
    expect(html).toContain("apps/desktop/src/App.tsx");
    expect(html).toContain("packages/kernel/src/kernel.ts");
  });

  it("keeps stabilized Zustand selectors referentially identical across team -> empty/null session transitions (React #185 regression)", () => {
    const descendantsCache: DescendantSessionsCache = {
      sig: "",
      items: EMPTY_DESCENDANT_SESSIONS,
    };
    const childBatchesCache: ChangedFileBatchesCache = {
      sig: "",
      batches: EMPTY_CHANGED_FILE_BATCHES,
    };
    const agentIsoCache: ChangedFileBatchesCache = {
      sig: "",
      batches: EMPTY_CHANGED_FILE_BATCHES,
    };

    const sessions = [
      { id: "root-team" },
      { id: "child-1", parentSessionId: "root-team", metadata: { agentName: "coder-1" } },
      { id: "solo-session" },
    ];
    const messagesBySession = {
      "child-1": [
        {
          id: "msg-1",
          changedFiles: ["src/a.ts"],
          toolCalls: [{ id: "tc-1", name: "edit", status: "done" as const, input: {} }],
        },
      ],
    };
    const agents = [
      {
        id: "agent-1",
        name: "coder-1",
        parentSessionId: "root-team",
        childSessionId: "child-1",
        isolation: { changedFiles: ["src/iso.ts"] },
      },
    ];

    // 1. Populate caches with active team session that has subagents + changed files.
    const desc1 = selectStabilizedDescendantSessions("root-team", sessions, descendantsCache);
    const desc2 = selectStabilizedDescendantSessions("root-team", sessions, descendantsCache);
    expect(Object.is(desc1, desc2)).toBe(true);
    expect(desc1).toHaveLength(1);

    const child1 = selectStabilizedChildSessionBatches(desc1, messagesBySession, childBatchesCache);
    const child2 = selectStabilizedChildSessionBatches(desc1, messagesBySession, childBatchesCache);
    expect(Object.is(child1, child2)).toBe(true);
    expect(child1).toHaveLength(1);

    const iso1 = selectStabilizedAgentIsolationBatches("root-team", agents, agentIsoCache);
    const iso2 = selectStabilizedAgentIsolationBatches("root-team", agents, agentIsoCache);
    expect(Object.is(iso1, iso2)).toBe(true);
    expect(iso1).toHaveLength(1);

    // 2. Switch to a solo/subagent session with zero descendants:
    // React 19 `useSyncExternalStore` calls `getSnapshot()` back-to-back and throws #185
    // if `Object.is(snapA, snapB)` is false.
    const soloDescA = selectStabilizedDescendantSessions("solo-session", sessions, descendantsCache);
    const soloDescB = selectStabilizedDescendantSessions("solo-session", sessions, descendantsCache);
    expect(Object.is(soloDescA, soloDescB)).toBe(true);
    expect(soloDescA).toBe(EMPTY_DESCENDANT_SESSIONS);

    const soloChildA = selectStabilizedChildSessionBatches(
      soloDescA,
      messagesBySession,
      childBatchesCache,
    );
    const soloChildB = selectStabilizedChildSessionBatches(
      soloDescA,
      messagesBySession,
      childBatchesCache,
    );
    expect(Object.is(soloChildA, soloChildB)).toBe(true);
    expect(soloChildA).toBe(EMPTY_CHANGED_FILE_BATCHES);

    const soloIsoA = selectStabilizedAgentIsolationBatches("solo-session", agents, agentIsoCache);
    const soloIsoB = selectStabilizedAgentIsolationBatches("solo-session", agents, agentIsoCache);
    expect(Object.is(soloIsoA, soloIsoB)).toBe(true);
    expect(soloIsoA).toBe(EMPTY_CHANGED_FILE_BATCHES);

    // 3. Re-populate then transition to `activeSessionId = null` (New Thread / EmptyHome).
    selectStabilizedDescendantSessions("root-team", sessions, descendantsCache);
    selectStabilizedChildSessionBatches(desc1, messagesBySession, childBatchesCache);
    selectStabilizedAgentIsolationBatches("root-team", agents, agentIsoCache);

    const nullDescA = selectStabilizedDescendantSessions(null, sessions, descendantsCache);
    const nullDescB = selectStabilizedDescendantSessions(null, sessions, descendantsCache);
    expect(Object.is(nullDescA, nullDescB)).toBe(true);
    expect(nullDescA).toBe(EMPTY_DESCENDANT_SESSIONS);

    const nullIsoA = selectStabilizedAgentIsolationBatches(null, agents, agentIsoCache);
    const nullIsoB = selectStabilizedAgentIsolationBatches(null, agents, agentIsoCache);
    expect(Object.is(nullIsoA, nullIsoB)).toBe(true);
    expect(nullIsoA).toBe(EMPTY_CHANGED_FILE_BATCHES);
  });

  it("short-circuits selectStabilizedDescendantSessions in O(1) when rootId and sessions reference are unchanged", () => {
    const cache: DescendantSessionsCache = {
      sig: "",
      items: EMPTY_DESCENDANT_SESSIONS,
    };
    const baseSessions = [
      { id: "root-1" },
      { id: "child-1", parentSessionId: "root-1", metadata: { agentName: "worker-1" } },
    ];
    let reads = 0;
    const trackedSessions = new Proxy(baseSessions, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          reads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const first = selectStabilizedDescendantSessions("root-1", trackedSessions, cache);
    expect(first).toHaveLength(1);
    expect(reads).toBeGreaterThan(0);

    reads = 0;
    const second = selectStabilizedDescendantSessions("root-1", trackedSessions, cache);
    expect(second).toBe(first);
    expect(reads).toBe(0);
  });
});
