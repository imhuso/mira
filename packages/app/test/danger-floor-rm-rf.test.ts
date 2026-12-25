import { describe, expect, it } from "vitest";
import { BUILTIN_DANGER_FLOOR_RULES } from "../src/config/config-schema.ts";
import { BUILTIN_DANGER_FLOOR_HOOK } from "../src/hook-service.ts";

describe("rm-rf-root danger-floor rule", () => {
  const rule = BUILTIN_DANGER_FLOOR_RULES.find((r) => r.id === "rm-rf-root");
  if (!rule) throw new Error("rm-rf-root rule not found");
  const re = new RegExp(rule.pattern, "i");

  const mustBlock = [
    "rm -rf /",
    "rm -rf / ",
    "rm -rf /*",
    'rm -rf "/"',
    "rm -fr /",
    "rm -r -f /",
    "rm --recursive --force /",
    "rm -rf -- /",
    "rm -rf ~",
    "rm -rf ~/",
    "rm -rf ~/*",
    "rm -rf $HOME",
    "rm -rf $HOME/",
    'rm -rf "${HOME}"',
    "rm -rf / && echo done",
    "rm -rf /; ls",
  ];

  const mustAllow = [
    "rm -rf /Users/alice/Workspace/github.com/acme/demo/temp/release-v1.0.0",
    "rm -rf /tmp/build-cache",
    "rm -rf ~/project/temp",
    'rm -rf "$HOME/temp"',
    "rm -rf ${HOME}/.cache/foo",
  ];

  for (const cmd of mustBlock) {
    it(`blocks: ${cmd}`, async () => {
      expect(re.test(cmd)).toBe(true);
      const verdict = await BUILTIN_DANGER_FLOOR_HOOK.run({
        phase: "tool.before",
        toolName: "bash",
        command: cmd,
        args: { command: cmd },
        sessionId: "s1",
        cwd: "/tmp",
      } as never);
      expect(verdict.allow).toBe(false);
    });
  }

  for (const cmd of mustAllow) {
    it(`allows: ${cmd}`, async () => {
      expect(re.test(cmd)).toBe(false);
      const verdict = await BUILTIN_DANGER_FLOOR_HOOK.run({
        phase: "tool.before",
        toolName: "bash",
        command: cmd,
        args: { command: cmd },
        sessionId: "s1",
        cwd: "/tmp",
      } as never);
      expect(verdict.allow).toBe(true);
    });
  }
});
