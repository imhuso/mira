import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
} from "@mira/ui-api";
import { createGithubIssuesPlugin } from "../src/index.ts";

/**
 * A governed lead session rejects a
 * `model` outside the lead candidate pool, and the plugin must forward the
 * desktop `operatorInitiated` marker while surfacing Core's structured
 * rejection (code + data) untouched — Core owns the pool check itself.
 */
function governanceError(code: string, data: Record<string, unknown>) {
  const err = new Error(`${code}`) as Error & {
    code: string;
    rpcCode: number;
    data: Record<string, unknown>;
  };
  err.code = code;
  err.rpcCode = -32010;
  err.data = data;
  return err;
}

const REJECTION_DATA = {
  candidates: [
    {
      model: "magpie/group/team-lead",
      enabled: true,
      available: true,
    },
  ],
  overrideEnabled: false,
  hint: "省略 model 由 Mira 在候选列表里选；需要固定模型请先加进主控候选列表。",
};

async function setupGovernanceEnv() {
  const kv = new Map<string, unknown>();
  const startedSessions: Array<Record<string, unknown>> = [];
  const setModelCalls: Array<{
    readonly sessionId: string;
    readonly model: { readonly provider?: string; readonly id: string } | null;
    readonly thinkingLevel?: string;
    readonly opts?: { readonly operatorInitiated?: boolean };
  }> = [];
  const liveSessions = new Map<
    string,
    { id: string; cwd: string; projectCwd: string; status: string }
  >();

  let startRejection: Error | undefined;
  let setModelRejection: Error | undefined;

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/repos/acme/demo/issues")) {
      return Response.json([
        {
          number: 42,
          title: "Govern the lead model",
          body: "Lead model must come from session.leadCandidates",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/42",
          updated_at: "2026-12-18T10:00:00Z",
          user: { login: "alice" },
          author_association: "OWNER",
          labels: [{ name: "enhancement" }],
        },
      ]);
    }
    return Response.json([]);
  }) as unknown as typeof fetch;

  const kernel = createKernel({
    pluginsConfig: {
      plugins: [
        {
          id: "github-issues",
          enabled: true,
          config: {
            repo: "acme/demo",
            token: "ghp_test_token",
            defaultWorkspace: "/tmp/demo-repo",
            useWorktree: false,
            claimMode: "off",
            enforceClaimGuard: false,
          },
        },
      ],
    },
  });

  kernel.services.register("app", {
    forPlugin() {
      return {
        sessions: {
          list() {
            return [...liveSessions.values()].map((s) => ({ ...s, metadata: {} }));
          },
          get(sessionId: string) {
            const found = liveSessions.get(sessionId);
            return found ? { ...found, metadata: {} } : undefined;
          },
          async start(opts: Record<string, unknown>) {
            startedSessions.push(opts);
            if (startRejection) throw startRejection;
            const id = `sess_${100 + startedSessions.length}`;
            const snap = {
              id,
              cwd: String(opts.cwd),
              projectCwd: String(opts.cwd),
              status: "idle",
            };
            liveSessions.set(id, snap);
            return snap;
          },
          async setModel(
            sessionId: string,
            model: { readonly provider?: string; readonly id: string } | null,
            thinkingLevel?: string,
            opts?: { readonly operatorInitiated?: boolean },
          ) {
            setModelCalls.push({
              sessionId,
              model,
              ...(thinkingLevel ? { thinkingLevel } : {}),
              ...(opts ? { opts } : {}),
            });
            if (setModelRejection) throw setModelRejection;
          },
        },
        workspaces: {
          async getDefault() {
            return { path: "/tmp/demo-repo" };
          },
        },
        views: { invalidate() {} },
        storage: {
          async get<T>(key: string) {
            return kv.get(key) as T | undefined;
          },
          async set<T>(key: string, value: T) {
            kv.set(key, value);
          },
        },
        notify() {},
        every() {
          return () => {};
        },
      };
    },
  });
  kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
  await kernel.reconcile();

  const getCmd = (id: string): CommandDefinition => {
    const cmd = kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id);
    if (!cmd) throw new Error(`Command not found: ${id}`);
    return cmd;
  };

  // Sync the mocked issue list so commands can resolve #42.
  await getCmd("github.sync").handler({ cwd: "/tmp/demo-repo" });

  return {
    kernel,
    startedSessions,
    setModelCalls,
    liveSessions,
    getCmd,
    failStartWith(err: Error | undefined) {
      startRejection = err;
    },
    failSetModelWith(err: Error | undefined) {
      setModelRejection = err;
    },
  };
}

describe("lead model governance pass-through", () => {
  it("never carries operatorInitiated from CLI github.start or spoofed params", async () => {
    const env = await setupGovernanceEnv();
    const startCmd = env.getCmd("github.start");

    const cliRes = (await startCmd.handler({
      number: 42,
      cwd: "/tmp/demo-repo",
      forceClaim: "true",
    })) as { ok: boolean };
    expect(cliRes.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(1);
    expect(env.startedSessions[0]?.operatorInitiated).toBeUndefined();

    // An external agent cannot spoof the marker through command params either.
    const finished = env.liveSessions.get("sess_101");
    if (finished) {
      finished.status = "idle";
      env.liveSessions.set("sess_101", finished);
    }
    const spoofed = (await startCmd.handler({
      number: 42,
      cwd: "/tmp/demo-repo",
      operatorInitiated: true,
      forceClaim: "true",
    })) as { ok: boolean };
    expect(spoofed.ok).toBe(true);
    expect(env.startedSessions).toHaveLength(2);
    expect(env.startedSessions[1]?.operatorInitiated).toBeUndefined();
  });

  it("propagates a structured lead-model rejection from app.sessions.start", async () => {
    const env = await setupGovernanceEnv();
    const startCmd = env.getCmd("github.start");
    const rejection = governanceError("LEAD_MODEL_NOT_ALLOWED", REJECTION_DATA);
    env.failStartWith(rejection);

    await expect(
      startCmd.handler({
        number: 42,
        cwd: "/tmp/demo-repo",
        model: "magpie/group/outsider",
      }),
    ).rejects.toBe(rejection);

    const caught = (await Promise.resolve(
      startCmd.handler({ number: 42, cwd: "/tmp/demo-repo" }),
    ).catch((err: unknown) => err)) as { code?: string; data?: unknown };
    expect(caught.code).toBe("LEAD_MODEL_NOT_ALLOWED");
    expect(caught.data).toEqual(REJECTION_DATA);
  });

  it("keeps CLI github.configure --model as a non-user operation", async () => {
    const env = await setupGovernanceEnv();
    await env.getCmd("github.start").handler({
      number: 42,
      cwd: "/tmp/demo-repo",
    });

    const configureCmd = env.getCmd("github.configure");
    await configureCmd.handler({
      number: 42,
      cwd: "/tmp/demo-repo",
      model: "magpie/group/team-lead",
    });
    expect(env.setModelCalls).toHaveLength(1);
    expect(env.setModelCalls[0]?.opts).toBeUndefined();
  });

  it("propagates a structured rejection from app.sessions.setModel without swallowing it", async () => {
    const env = await setupGovernanceEnv();
    await env.getCmd("github.start").handler({
      number: 42,
      cwd: "/tmp/demo-repo",
    });

    const rejection = governanceError("LEAD_MODEL_NOT_ALLOWED", REJECTION_DATA);
    env.failSetModelWith(rejection);

    const caught = (await Promise.resolve(
      env.getCmd("github.configure").handler({
        number: 42,
        cwd: "/tmp/demo-repo",
        model: "magpie/group/outsider",
      }),
    ).catch((err: unknown) => err)) as { code?: string; data?: unknown };
    expect(caught).toBe(rejection);
    expect(caught.code).toBe("LEAD_MODEL_NOT_ALLOWED");
    expect(caught.data).toEqual(REJECTION_DATA);
  });

  it("documents the lead-candidate restriction on every model cli parameter", async () => {
    const env = await setupGovernanceEnv();
    const ids = [
      "github.start",
      "github.start-auto",
      "github.start-batch",
      "github.triage",
      "github.configure",
      "github.review",
    ];
    for (const id of ids) {
      const cmd = env.getCmd(id);
      const props = (
        cmd.inputSchema as {
          readonly properties?: Record<string, { readonly description?: string }>;
        }
      ).properties;
      expect(props?.model?.description, id).toContain("restricted to the lead candidate pool");
      expect(props?.model?.description, id).toContain("omit to let Mira choose from the candidate pool");
    }
  });
});
