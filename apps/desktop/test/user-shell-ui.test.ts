import { describe, expect, it } from "vitest";
import {
  extractExecutableShellCommand,
  isExecutableShellFence,
} from "../src/lib/user-shell-client.ts";
import {
  findTargetAssistantIndex,
  reconstructFromHistoryEvents,
  type PersistedHistoryEvent,
} from "../src/store/session/stream-reducers.ts";

describe("user-shell-client helpers & stream reconstruction", () => {
  it("identifies executable shell fences and excludes file-path fences", () => {
    expect(isExecutableShellFence("bash")).toBe(true);
    expect(isExecutableShellFence("zsh")).toBe(true);
    expect(isExecutableShellFence("sh")).toBe(true);
    expect(isExecutableShellFence("console")).toBe(true);
    expect(isExecutableShellFence("bash", "scripts/deploy.sh")).toBe(false);
    expect(isExecutableShellFence("typescript")).toBe(false);
    expect(isExecutableShellFence("")).toBe(false);
  });

  it("extracts clean executable shell commands from prompt-prefixed and multiline fences", () => {
    expect(
      extractExecutableShellCommand("$ git status\n$ bun run test", "bash"),
    ).toBe("git status\nbun run test");

    expect(
      extractExecutableShellCommand(
        "$ bun --version\n1.3.0\n$ echo ok \\\n  && pwd\nok",
        "console",
      ),
    ).toBe("bun --version\necho ok \\\n  && pwd");

    const script = 'FOO=bar\necho "$FOO"\nif [ -n "$FOO" ]; then\n  pwd\nfi';
    expect(extractExecutableShellCommand(script, "bash")).toBe(script);
  });

  it("reconstructs user shell history events without interfering with assistant turn targeting", () => {
    const events: PersistedHistoryEvent[] = [
      {
        seq: 1,
        type: "session.user_prompt",
        payload: {
          text: "hello",
          checkpoint: { turnIndex: 0, canRestoreFiles: true },
        },
        timestamp: 1000,
      },
      {
        seq: 2,
        type: "session.event",
        payload: { event: { type: "text.delta", text: "Run `git status`" } },
        timestamp: 1100,
      },
      {
        seq: 3,
        type: "session.event",
        payload: { event: { type: "turn.end", reason: "done" } },
        timestamp: 1200,
      },
      {
        seq: 4,
        type: "session.shell.started",
        payload: {
          sessionId: "s1",
          runId: "ush_1",
          command: "git status",
          includeInContext: false,
          source: "codeblock",
          startedAt: 1300,
        },
        timestamp: 1300,
      },
      {
        seq: 5,
        type: "session.shell.finished",
        payload: {
          sessionId: "s1",
          runId: "ush_1",
          command: "git status",
          status: "done",
          output: "On branch main\n",
          exitCode: 0,
          durationMs: 42,
          includeInContext: false,
          sentToModel: false,
          source: "codeblock",
          startedAt: 1300,
          finishedAt: 1342,
        },
        timestamp: 1342,
      },
      {
        seq: 6,
        type: "session.shell.updated",
        payload: {
          sessionId: "s1",
          runId: "ush_1",
          includeInContext: true,
          sentToModel: true,
        },
        timestamp: 1400,
      },
    ];

    const reconstructed = reconstructFromHistoryEvents("s1", events);
    expect(reconstructed.messages.length).toBe(3);
    const shellMsg = reconstructed.messages[2]!;
    expect(shellMsg.userShell).toBeDefined();
    expect(shellMsg.userShell?.command).toBe("git status");
    expect(shellMsg.userShell?.output).toBe("On branch main\n");
    expect(shellMsg.userShell?.includeInContext).toBe(true);
    expect(shellMsg.userShell?.sentToModel).toBe(true);

    // Trailing userShell message must NOT be mistaken for an open assistant message
    expect(findTargetAssistantIndex(reconstructed.messages, "s1")).toBe(-1);
  });
});
