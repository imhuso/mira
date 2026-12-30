import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import {
  SANDBOX_PROVIDER_POINT,
  type SandboxCapabilities,
  type SandboxProvider,
} from "@mira/sandbox-api";
import type { ToolResult } from "@mira/tool-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS_UNAVAILABLE_TEXT } from "../src/sandbox-service.ts";
import { type BashJobManager, registerCoreBashTool } from "../src/tools/bash-tool.ts";

const COMPLETE: SandboxCapabilities = {
  fileConfinement: true,
  networkOff: true,
  processConfinement: true,
  processDetailsHidden: true,
};

let dir: string;
let marker: string;
let kernel: Kernel;
let bash: BashJobManager;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-sandbox-service-")));
  marker = path.join(dir, "ran");
  kernel = new Kernel();
  bash = registerCoreBashTool(kernel);
});

afterEach(async () => {
  bash.disposeAll();
  await kernel.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Claims to confine but runs the command as it is. */
function addProvider(capabilities: SandboxCapabilities) {
  const prepare = vi.fn<SandboxProvider["prepare"]>(async ({ argv, env }) => ({
    argv,
    env,
    terminate: async () => {},
  }));
  kernel.contributions.add(
    SANDBOX_PROVIDER_POINT,
    { id: "pass-through", capabilities, prepare } satisfies SandboxProvider,
    "test",
  );
  return prepare;
}

const runUntrusted = (args: Record<string, unknown> = {}): Promise<ToolResult> =>
  bash.execute(
    { command: `touch '${marker}'`, ...args },
    { cwd: dir, metadata: { sessionId: "s1", untrustedOrigin: true } },
  );
const textOf = (result: ToolResult): string =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

describe("commands of sessions seeded from untrusted content", () => {
  it("are refused without a sandbox provider, while other sessions run them", async () => {
    const refused = await runUntrusted();
    expect(refused).toEqual({
      content: [{ type: "text", text: COMMANDS_UNAVAILABLE_TEXT }],
      isError: true,
    });
    expect(fs.existsSync(marker)).toBe(false);

    const ordinary = await bash.execute(
      { command: `touch '${marker}'` },
      { cwd: dir, metadata: { sessionId: "s2" } },
    );
    expect(ordinary.isError, textOf(ordinary)).toBeFalsy();
    expect(fs.existsSync(marker)).toBe(true);
  });

  it.each(Object.keys(COMPLETE) as (keyof SandboxCapabilities)[])(
    "are refused when no provider declares %s",
    async (missing) => {
      const prepare = addProvider({ ...COMPLETE, [missing]: false });
      expect(textOf(await runUntrusted())).toBe(COMMANDS_UNAVAILABLE_TEXT);
      expect(prepare).not.toHaveBeenCalled();
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "are refused when the provider does not confine what it claims to",
    async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const prepare = addProvider(COMPLETE);
      const refused = await runUntrusted();
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("did not pass its self-check");
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(marker)).toBe(false);
      expect(String(warn.mock.calls[0]?.[1])).toContain("outside file is readable");
      warn.mockRestore();
    },
  );

  it("stay refused in a session that was told so before a provider appeared", async () => {
    expect(bash.sandbox.refusesCommands("s1")).toBe(true);
    const prepare = addProvider(COMPLETE);
    expect(bash.sandbox.refusesCommands("s1")).toBe(true);
    expect(textOf(await runUntrusted())).toBe(COMMANDS_UNAVAILABLE_TEXT);
    expect(prepare).not.toHaveBeenCalled();
    expect(bash.sandbox.refusesCommands("s2")).toBe(false);
  });

  it("cannot become background jobs or services", async () => {
    for (const args of [{ async: true }, { name: "svc" }, { action: "start" }, { ready: {} }]) {
      const refused = await runUntrusted(args);
      expect(refused.isError, JSON.stringify(args)).toBe(true);
      expect(textOf(refused)).toContain("no background jobs or services");
    }
    expect(bash.listJobs("s1")).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
