import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  IssueClaimMirrorInput,
  IssueClaimSnapshot,
  IssueClaimWriteInput,
  IssueClaimWriteResult,
  IssueDetail,
  IssueProvider,
  IssueScope,
} from "@mira/issue-api";
import type { ToolResult } from "@mira/tool-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaimEngine,
  createIssueBoardService,
  createIssueBoardToolProvider,
  getActiveClaimWithBridge,
  IssueProviderSource,
} from "../src/index.ts";

const NOW = new Date("2026-12-17T08:00:00.000Z");
const temps: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-claim-bridge-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createStorage() {
  const kv = new Map<string, unknown>();
  return {
    get: async <T,>(key: string) => kv.get(key) as T | undefined,
    set: async <T,>(key: string, value: T) => void kv.set(key, value),
  };
}

function snapshot(overrides: Partial<IssueClaimSnapshot> = {}): IssueClaimSnapshot {
  return {
    ownerToken: "tok-1",
    sessionId: "sess-legacy",
    holder: "legacy-holder",
    host: "legacy-host",
    mode: "local",
    acquiredAt: "2026-12-17T07:50:00.000Z",
    since: "2026-12-17T07:50:00.000Z",
    expiresAt: "2026-12-17T09:00:00.000Z",
    worktree: "/tmp/worktree",
    branch: "fix/1",
    paths: ["src/api"],
    tool: "mira",
    ...overrides,
  };
}

function createClaimProvider(options: {
  readonly providerId?: string;
  readonly capability?: "local" | "git-ref";
  readonly writeClaim?: (
    scope: IssueScope,
    key: string,
    input: IssueClaimWriteInput,
  ) => Promise<IssueClaimWriteResult>;
  readonly loadClaim?: (
    scope: IssueScope,
    key: string,
  ) => Promise<IssueClaimSnapshot | null | undefined>;
  readonly listClaims?: (
    scope: IssueScope,
  ) => Promise<readonly { readonly key: string; readonly claim: IssueClaimSnapshot }[] | undefined>;
  readonly checkStart?: IssueProvider["checkStart"];
}) {
  const providerId = options.providerId ?? "github";
  const issue: IssueDetail = {
    id: `${providerId}:acme/platform#1`,
    ref: { providerId, key: "acme/platform#1" },
    key: "acme/platform#1",
    providerId,
    title: "Bridge claim",
    status: "ready",
    labels: [],
    blockedBy: [],
    updatedAt: "2026-12-17T07:00:00.000Z",
    body: "",
    comments: [],
  };
  const mirrorCalls: Array<{
    readonly key: string;
    readonly input: IssueClaimMirrorInput;
  }> = [];
  const writeCalls: IssueClaimWriteInput[] = [];
  const provider: IssueProvider = {
    id: providerId,
    label: "GitHub",
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      dependencies: true,
      claim: options.capability ?? "local",
      delivery: "git",
    },
    async detect() {
      return true;
    },
    async list() {
      return [];
    },
    async get() {
      return issue;
    },
    ...(options.checkStart ? { checkStart: options.checkStart } : {}),
    ...(options.loadClaim ? { loadClaim: options.loadClaim } : {}),
    ...(options.listClaims ? { listClaims: options.listClaims } : {}),
    async mirrorClaim(_scope, key, input) {
      mirrorCalls.push({ key, input });
    },
    ...(options.writeClaim
      ? {
          async writeClaim(scope, key, input) {
            writeCalls.push(input);
            return options.writeClaim!(scope, key, input);
          },
        }
      : {}),
  };
  return { provider, mirrorCalls, writeCalls, issue };
}

function jsonOf(result: ToolResult): Record<string, unknown> {
  const block = result.content.find((item) => item.type === "json");
  if (!block || block.type !== "json") {
    throw new Error("tool result missing json block");
  }
  return block.data as Record<string, unknown>;
}

function setup(options: Parameters<typeof createClaimProvider>[0] = {}) {
  const cwd = tempDir();
  const claims = new ClaimEngine({
    storage: createStorage(),
    now: () => NOW,
    leaseMinutes: () => 60,
    hostname: () => "test-host",
  });
  const fixture = createClaimProvider(options);
  const source = new IssueProviderSource(() => [fixture.provider]);
  const service = createIssueBoardService({
    source,
    claims,
    holderName: () => "mira@holder",
    start: async () => ({
      ok: false,
      message: "unused",
      data: { mode: "single", started: [], skipped: [] },
    }),
    triage: async () => ({
      ok: false,
      message: "unused",
      data: { mode: "single", started: [], skipped: [] },
    }),
  });
  const tools = createIssueBoardToolProvider({
    source,
    claims,
    holderName: () => "mira@holder",
  });
  const callTool = (name: string, args: Record<string, unknown>) =>
    tools.callTool(
      { id: "call-1", name, arguments: { cwd, id: fixture.issue.id, ...args } },
      { cwd, metadata: { sessionId: "sess-target" } },
    );
  return { cwd, claims, source, service, tools, callTool, ...fixture };
}

describe("issue-board claim bridge", () => {
  it("mirrors acquire/release/handover and normalizes paths through the legacy tool name", async () => {
    const { callTool, tools, mirrorCalls, claims } = setup();
    expect((await tools.listTools()).map((tool) => tool.name)).toEqual(["issue_claim"]);

    const acquired = await callTool("github_issue_claim", {
      action: "acquire",
      paths: "./src/api/, src/api, src//",
      branch: "fix/1",
    });
    expect(acquired.isError).toBeUndefined();
    expect(jsonOf(acquired)).toMatchObject({
      ok: true,
      claim: {
        issueNumber: 1,
        repoSlug: "acme/platform",
        sessionId: "sess-target",
        paths: ["src/api", "src"],
      },
    });
    expect(mirrorCalls).toHaveLength(1);
    expect(mirrorCalls[0]).toMatchObject({
      key: "acme/platform#1",
      input: {
        action: "acquire",
        claim: {
          sessionId: "sess-target",
          holder: "mira@holder",
          mode: "local",
          paths: ["src/api", "src"],
        },
      },
    });
    const stored = await claims.loadAll();
    expect(stored["github:acme/platform#1"]?.paths).toEqual(["src/api", "src"]);

    const handed = await callTool("issue_claim", {
      action: "handover",
      force: true,
      branch: "fix/1-v2",
    });
    expect(handed.isError).toBeUndefined();
    expect(mirrorCalls).toHaveLength(2);
    expect(mirrorCalls[1]?.input).toMatchObject({
      action: "handover",
      claim: { sessionId: "sess-target" },
      previous: { sessionId: "sess-target" },
    });

    const released = await callTool("issue_claim", { action: "release" });
    expect(released.isError).toBeUndefined();
    expect(mirrorCalls).toHaveLength(3);
    expect(mirrorCalls[2]?.input).toMatchObject({
      action: "release",
      previous: { sessionId: "sess-target" },
    });
    expect(await claims.loadAll()).toEqual({});
  });

  it("forwards writes to provider.writeClaim and maps all conflict codes", async () => {
    type Case = {
      readonly providerCode: string;
      readonly legacyCode: string;
    };
    const cases: readonly Case[] = [
      { providerCode: "BLOCKING_LABEL", legacyCode: "BLOCKING_LABEL" },
      { providerCode: "PATH_OVERLAP", legacyCode: "PATH_OVERLAP" },
      { providerCode: "SESSION_LIMIT_REACHED", legacyCode: "SESSION_LIMIT_REACHED" },
      { providerCode: "blocked_dependency", legacyCode: "BLOCKED_DEPENDENCY" },
      { providerCode: "parent_issue", legacyCode: "PARENT_ISSUE" },
      { providerCode: "REMOTE_ERROR", legacyCode: "REMOTE_ERROR" },
      { providerCode: "already_claimed", legacyCode: "ALREADY_CLAIMED" },
    ];

    for (const item of cases) {
      const { callTool, writeCalls, mirrorCalls } = setup({
        writeClaim: async () => ({
          ok: false,
          code: item.providerCode,
          message: "rejected",
          conflictHolder: snapshot(),
        }),
      });
      const result = await callTool("issue_claim", { action: "acquire" });
      expect(result.isError).toBe(true);
      expect(jsonOf(result)).toMatchObject({
        ok: false,
        code: item.legacyCode,
        conflictHolder: {
          issueNumber: 1,
          repoSlug: "acme/platform",
          sessionId: "sess-legacy",
        },
      });
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0]).toMatchObject({
        action: "acquire",
        sessionId: "sess-target",
        cwd: expect.any(String),
      });
      expect(mirrorCalls).toHaveLength(0);
    }
  });

  it("returns checkStart failures through the legacy error code mapping", async () => {
    const { callTool } = setup({
      checkStart: async () => ({
        ok: false,
        code: "path_overlap",
        message: "paths overlap",
      }),
    });
    const result = await callTool("issue_claim", {
      action: "acquire",
      paths: "./src/shared/",
    });
    expect(result.isError).toBe(true);
    expect(jsonOf(result)).toEqual({
      ok: false,
      code: "PATH_OVERLAP",
      message: "paths overlap",
    });
  });

  it("adopts legacy snapshots and clears stale store entries on null", async () => {
    let legacy: IssueClaimSnapshot | null = snapshot();
    const { service, claims, source, issue, cwd } = setup({
      loadClaim: async () => legacy,
    });
    const issueKey = issue.ref.key;
    const target = {
      issueId: issue.id,
      providerId: "github",
      key: issueKey,
      cwd,
      mechanism: "local" as const,
    };
    const adopted = await getActiveClaimWithBridge(
      claims,
      source.byId("github")!,
      { cwd },
      issueKey,
      target,
    );
    expect(adopted).toMatchObject({
      issueId: issue.id,
      ownerToken: "tok-1",
      sessionId: "sess-legacy",
      holder: "legacy-holder",
      branch: "fix/1",
      paths: ["src/api"],
      mode: "local",
    });
    expect((await service.getClaim({ cwd, id: issue.id }))?.ownerToken).toBe(
      "tok-1",
    );

    legacy = null;
    expect(await service.getClaim({ cwd, id: issue.id })).toBeUndefined();
    expect(await claims.loadAll()).toEqual({});
  });

  it("mirrors legacy writes into the shared store and removes them on cleanup", async () => {
    const { service, claims, cwd, issue } = setup();
    await service.mirrorProviderClaim({
      issueId: issue.id,
      providerId: "github",
      key: issue.ref.key,
      cwd,
      claim: snapshot(),
    });
    const mirrored = await claims.getActiveClaim({
      issueId: issue.id,
      providerId: "github",
      key: issue.ref.key,
      cwd,
      mechanism: "local",
    });
    expect(mirrored).toMatchObject({
      ownerToken: "tok-1",
      sessionId: "sess-legacy",
      paths: ["src/api"],
    });

    await service.mirrorProviderClaim({
      issueId: issue.id,
      providerId: "github",
      key: issue.ref.key,
      remove: true,
    });
    expect(await claims.listActive()).toEqual([]);
  });

  it("lists bridged active claims without an explicit id", async () => {
    const { tools, cwd, provider } = setup({
      listClaims: async () => [{ key: "acme/platform#1", claim: snapshot() }],
    });
    expect(provider.id).toBe("github");
    const result = await tools.callTool(
      { id: "call-list", name: "issue_claim", arguments: { action: "status" } },
      { cwd },
    );
    expect(result.isError).toBeUndefined();
    expect(jsonOf(result)).toMatchObject({
      repo: "acme/platform",
      claimMode: "local",
      claims: [
        {
          issueNumber: 1,
          repoSlug: "acme/platform",
          sessionId: "sess-legacy",
          holderLabel: "legacy-holder",
        },
      ],
    });
  });
});
