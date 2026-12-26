import type { Decision } from "@mira/runtime-api";
import type { CallerContext, CommandDefinition } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.ts";
import { registerSessionRpcCommands } from "../src/rpc/session-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";

const USER_ONLY_CARD = {
  kind: "merge-approval",
  userOnly: true,
  ruleId: "merge-gate.high-risk",
  repo: "acme/demo",
  prNumber: 101,
  headSha: "sha_1111aaaa",
  rules: ["blockedPaths"],
  htmlUrl: "https://github.com/acme/demo/pull/101",
  summary: "Touches a blocked path.",
};

interface RespondedCall {
  readonly sessionId: string;
  readonly requestId: string;
  readonly decision: Decision;
}

function setup(detail: unknown = USER_ONLY_CARD): {
  handler: CommandDefinition["handler"];
  responded: RespondedCall[];
} {
  const defs = new Map<string, CommandDefinition>();
  const responded: RespondedCall[] = [];
  const ctx = {
    commands: {
      register: (def: CommandDefinition) => {
        defs.set(def.id, def);
      },
    },
    sessions: {
      listPendingApprovals: () => [
        { id: "appr_1", sessionId: "sess_1", action: "merge", detail, createdAt: 0 },
      ],
      respond: async (
        sessionId: string,
        requestId: string,
        decision: Decision,
      ) => {
        responded.push({ sessionId, requestId, decision });
      },
    },
  } as unknown as RpcContext;
  registerSessionRpcCommands(ctx);
  const def = defs.get("session.respond");
  if (!def) throw new Error("session.respond was not registered");
  return { handler: def.handler, responded };
}

const AGENT_PARAMS = {
  sessionId: "sess_1",
  requestId: "appr_1",
  kind: "allow",
  invokerSessionId: "sess_agent",
};

describe("session.respond on user-only approval cards", () => {
  it("rejects allow from an agent's own session", async () => {
    const { handler, responded } = setup();
    let caught: unknown;
    try {
      await handler(AGENT_PARAMS, { kind: "local" } as CallerContext);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({
      code: "APPROVAL_USER_ONLY",
      rpcCode: -32010,
    });
    expect(responded).toHaveLength(0);
  });

  it("rejects allow from an IM (remote-chat) caller", async () => {
    const { handler, responded } = setup();
    let caught: unknown;
    try {
      await handler(
        { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "allow" } },
        { kind: "remote-chat", channel: "weixin" } as CallerContext,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({ code: "APPROVAL_USER_ONLY", rpcCode: -32010 });
    expect(responded).toHaveLength(0);
  });

  it("allows deny from an agent's own session", async () => {
    const { handler, responded } = setup();
    await handler(
      { ...AGENT_PARAMS, kind: "deny", reason: "no longer needed" },
      { kind: "local" } as CallerContext,
    );
    expect(responded).toEqual([
      {
        sessionId: "sess_1",
        requestId: "appr_1",
        decision: { kind: "deny", reason: "no longer needed" },
      },
    ]);
  });

  it("allows deny from an IM (remote-chat) caller", async () => {
    const { handler, responded } = setup();
    await handler(
      { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "deny" } },
      { kind: "remote-chat", channel: "weixin" } as CallerContext,
    );
    expect(responded).toEqual([
      { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "deny" } },
    ]);
  });

  it("allows allow when the user decides in the desktop app", async () => {
    const { handler, responded } = setup();
    await handler(
      { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "allow", scope: "once" } },
      { kind: "local" } as CallerContext,
    );
    expect(responded).toEqual([
      {
        sessionId: "sess_1",
        requestId: "appr_1",
        decision: { kind: "allow", scope: "once" },
      },
    ]);
  });

  it("does not restrict ordinary (non user-only) cards", async () => {
    const { handler, responded } = setup({ action: "bash", command: "ls" });
    await handler(AGENT_PARAMS, { kind: "local" } as CallerContext);
    expect(responded).toHaveLength(1);
    expect(responded[0]?.decision).toEqual({ kind: "allow" });
  });

  it("rejects allow on user-only cards from local/remote CLI callers while allowing deny and UI surfaces", async () => {
    const { handler, responded } = setup();

    // Local non-interactive CLI (e.g. external AI driver calling `mira session respond`)
    await expect(
      handler(
        { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "allow" } },
        { kind: "local", surface: "cli" } as CallerContext,
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_USER_ONLY", rpcCode: -32010 });

    // Remote CLI caller
    await expect(
      handler(
        { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "allow" } },
        { kind: "remote", platform: "cli", surface: "cli" } as CallerContext,
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_USER_ONLY", rpcCode: -32010 });
    expect(responded).toHaveLength(0);

    // CLI caller may still deny/cancel
    await handler(
      { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "deny", reason: "abort" } },
      { kind: "local", surface: "cli" } as CallerContext,
    );
    expect(responded).toHaveLength(1);
    expect(responded[0]?.decision).toEqual({ kind: "deny", reason: "abort" });

    // Desktop UI and mobile UI surfaces remain allowed
    await handler(
      { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "allow", scope: "once" } },
      { kind: "local", surface: "desktop-ui" } as CallerContext,
    );
    await handler(
      { sessionId: "sess_1", requestId: "appr_1", decision: { kind: "allow", scope: "once" } },
      { kind: "remote", platform: "ios", surface: "mobile-ui" } as CallerContext,
    );
    expect(responded).toHaveLength(3);
  });

  it("blocks CLI/agent/IM answering on userOnly ask forms while allowing cancel and UI answers", async () => {
    const defs = new Map<string, CommandDefinition>();
    const answered: Array<{ sessionId: string; askId: string; payload: unknown }> = [];
    const pendingByAskId = new Map<string, { askId: string; sessionId: string; userOnly?: boolean }>([
      ["ask_high", { askId: "ask_high", sessionId: "sess_1", userOnly: true }],
      ["ask_low", { askId: "ask_low", sessionId: "sess_1", userOnly: false }],
    ]);
    const ctx = {
      commands: {
        register: (def: CommandDefinition) => {
          defs.set(def.id, def);
        },
      },
      kernel: {
        services: {
          tryGet: (name: string) =>
            name === "asks"
              ? {
                  getPending: (_sid: string, askId: string) => pendingByAskId.get(askId),
                  answer: (sessionId: string, askId: string, payload: unknown) => {
                    if (!pendingByAskId.has(askId)) return false;
                    answered.push({ sessionId, askId, payload });
                    return true;
                  },
                }
              : undefined,
        },
      },
    } as unknown as RpcContext;
    registerSessionRpcCommands(ctx);
    const answerHandler = defs.get("session.answer")!.handler;

    // CLI cannot answer a userOnly ask form
    expect(() =>
      answerHandler(
        { sessionId: "sess_1", askId: "ask_high", answers: { confirm: "yes" } },
        { kind: "local", surface: "cli" } as CallerContext,
      ),
    ).toThrowError(AppError);
    try {
      await answerHandler(
        { sessionId: "sess_1", askId: "ask_high", answers: { confirm: "yes" } },
        { kind: "local", surface: "cli" } as CallerContext,
      );
    } catch (err) {
      expect(err).toMatchObject({ code: "ASK_USER_ONLY", rpcCode: -32010 });
    }

    // Agent shell and remote-chat cannot answer userOnly ask form
    try {
      await answerHandler(
        {
          sessionId: "sess_1",
          askId: "ask_high",
          answers: { confirm: "yes" },
          invokerSessionId: "sess_agent",
        },
        { kind: "local", surface: "desktop-ui" } as CallerContext,
      );
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toMatchObject({ code: "ASK_USER_ONLY", rpcCode: -32010 });
    }

    // CLI MAY cancel a userOnly ask form
    await answerHandler(
      { sessionId: "sess_1", askId: "ask_high", cancelled: true },
      { kind: "local", surface: "cli" } as CallerContext,
    );
    expect(answered).toHaveLength(1);
    expect(answered[0]?.payload).toEqual({ cancelled: true });

    // Desktop UI MAY answer userOnly ask form
    await answerHandler(
      { sessionId: "sess_1", askId: "ask_high", answers: { confirm: "yes" } },
      { kind: "local", surface: "desktop-ui" } as CallerContext,
    );
    expect(answered).toHaveLength(2);

    // CLI MAY answer ordinary (non-userOnly) ask forms
    await answerHandler(
      { sessionId: "sess_1", askId: "ask_low", answers: { choice: "a" } },
      { kind: "local", surface: "cli" } as CallerContext,
    );
    expect(answered).toHaveLength(3);
  });
});
