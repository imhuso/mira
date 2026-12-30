import { describe, expect, it } from "vitest";
import { AcpStdioClient } from "../src/acp-client.ts";
import { AgyRuntime, type AgyClientLike } from "../src/agy-runtime.ts";

describe("runtime-agy hardening", () => {
  it("buffers partial stderr chunks into complete lines", async () => {
    const stderrLines: string[] = [];
    const client = new AcpStdioClient({
      command: process.execPath,
      args: [
        "-e",
        [
          'process.stderr.write("part-one-");',
          'setTimeout(() => { process.stderr.write("part-two\\nfinal-line"); setTimeout(() => process.exit(0), 20); }, 20);',
        ].join(" "),
      ],
      onStderr: (line) => stderrLines.push(line),
    });

    const closed = new Promise<void>((resolve) => {
      client.onClose(() => resolve());
    });
    client.start();
    await closed;
    await client.close();

    expect(stderrLines).toEqual(["part-one-part-two", "final-line"]);
  });

  it("closes ACP client when initialize fails in connectInternal", async () => {
    let closedCount = 0;
    const fakeClient: AgyClientLike = {
      isConnected: true,
      pid: 12345,
      start: () => {},
      onNotification: () => () => {},
      onClose: () => () => {},
      setServerRequestHandler: () => {},
      request: async () => {
        throw new Error("initialize boom");
      },
      notify: () => {},
      close: async () => {
        closedCount += 1;
      },
    };

    const runtime = new AgyRuntime({
      command: "agy",
      clientFactory: () => fakeClient,
    });

    await expect(
      runtime.createSession({ cwd: process.cwd() }),
    ).rejects.toThrow("initialize boom");
    expect(closedCount).toBe(1);
    await runtime.dispose();
  });

  it("rolls back session registration and closes session when post-create setup fails", async () => {
    const methods: string[] = [];
    const fakeClient: AgyClientLike = {
      isConnected: true,
      pid: 54321,
      start: () => {},
      onNotification: () => () => {},
      onClose: () => () => {},
      setServerRequestHandler: () => {},
      request: async <T = unknown>(
        method: string,
        params?: unknown,
      ): Promise<T> => {
        methods.push(method);
        if (method === "initialize") {
          return { agentInfo: { version: "1.0.0" } } as T;
        }
        if (method === "session/new") {
          return { sessionId: "sess-rollback-1" } as T;
        }
        if (
          method === "session/set_config_option" &&
          (params as { configId?: string } | undefined)?.configId ===
            "thought_level"
        ) {
          throw new Error("unsupported thought_level");
        }
        return {} as T;
      },
      notify: () => {},
      close: async () => {},
    };

    const runtime = new AgyRuntime({
      command: "agy",
      modelSetRetryDelayMs: 1,
      clientFactory: () => fakeClient,
    });

    await expect(
      runtime.createSession({
        cwd: process.cwd(),
        thinkingLevel: "high",
      }),
    ).rejects.toThrow("unsupported thought_level");

    expect(methods).toContain("session/close");
    await runtime.dispose();
  });
});
