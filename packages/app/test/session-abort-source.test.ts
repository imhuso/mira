import { describe, expect, it } from "vitest";
import type { CallerContext } from "@mira/ui-api";
import { registerSessionRpcCommands } from "../src/rpc/session-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";

type Handler = (params: Record<string, unknown>, caller?: CallerContext) => Promise<unknown>;

function setup(driver?: { id: string; label: string }) {
  const handlers = new Map<string, Handler>();
  const aborts: Array<Record<string, unknown>> = [];
  const sessions: Record<string, Record<string, unknown>> = {
    s1: { id: "s1" },
    child: { id: "child", parentSessionId: "s1" },
    other: { id: "other", title: "Release helper" },
  };
  registerSessionRpcCommands({
    commands: {
      register: (cmd: { id: string; handler: Handler }) => handlers.set(cmd.id, cmd.handler),
    },
    sessions: {
      getSession: (id: string) => sessions[id],
      abort: async (_id: string, options: Record<string, unknown>) => {
        aborts.push(options);
        return { stoppedAgentsCount: 0, stoppedJobsCount: 0 };
      },
    },
    autopilot: {
      getSessionDriverContext: () => (driver ? { cwd: "/repo", driver } : undefined),
    },
  } as unknown as RpcContext);
  return async (params: Record<string, unknown>, caller?: CallerContext) => {
    await handlers.get("session.abort")!({ sessionId: "s1", ...params }, caller);
    return aborts.at(-1)?.interruptedBy;
  };
}

const CLI: CallerContext = { kind: "local", surface: "cli" };

describe("session.abort source", () => {
  it("attributes stops from the app and an interactive terminal to the user", async () => {
    const abort = setup({ id: "external", label: "Antigravity" });
    expect(await abort({}, { kind: "local", surface: "desktop-ui" })).toEqual({ kind: "user" });
    expect(await abort({ cliInteractive: true }, CLI)).toEqual({ kind: "user" });
  });

  it("names the external autopilot driver and keeps a redacted reason", async () => {
    const abort = setup({ id: "external", label: "Antigravity" });
    expect(await abort({ reason: "  Wrong\nmodel " }, CLI)).toEqual({
      kind: "external",
      id: "external",
      label: "Antigravity",
      reason: "Wrong model",
    });
    const secret = `ghp_${"a1B2".repeat(9)}`;
    expect(JSON.stringify(await abort({ reason: `token ${secret}` }, CLI))).not.toContain(secret);
  });

  it("separates the session itself, other sessions and unknown callers", async () => {
    const abort = setup();
    expect(await abort({ invokerSessionId: "child" }, CLI)).toEqual({
      kind: "session",
      id: "child",
    });
    expect(await abort({ invokerSessionId: "other" }, CLI)).toEqual({
      kind: "external",
      id: "other",
      label: "Release helper",
    });
    expect(await abort({})).toEqual({ kind: "external", id: "unknown" });
  });
});
