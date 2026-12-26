import { describe, expect, it } from "vitest";
import {
  isDangerousApprovalRequest,
  isHardGated,
  matchHardGate,
  requiresApprovalForToolClass,
  type HardGateRequest,
} from "../src/tool-permissions.ts";

function shell(command: string, toolName = "bash"): HardGateRequest {
  return { toolName, input: { command } };
}

const gated = (req: HardGateRequest) => matchHardGate(req).gated;
const approval = (req: Record<string, unknown>) => requiresApprovalForToolClass(req as never);

describe("privacy-loosen hard gate", () => {
  it("gates every way to weaken masking from the shell", () => {
    const commands = [
      "mira privacy set --enabled false",
      "mira privacy set --enabled=false",
      "mira privacy set --secrets false",
      "mira privacy set --personal=false",
      "mira privacy set --no-secrets",
      "mira privacy set --kinds '{\"EMAIL\":\"off\"}'",
      "mira privacy set --providers '{\"acme\":\"off\"}'",
      "mira privacy kind set EMAIL off",
      "mira privacy kind set EMAIL warn",
      "mira privacy provider set acme off",
      "mira privacy list add allow SecretProject",
      "mira privacy list remove terms abcd1234",
      "mira privacy reset",
      "mira privacy list reveal terms",
      "mira privacy record reveal '{{API_KEY_ab12cd34}}'",
      "mira privacy record allow '{{API_KEY_ab12cd34}}'",
      "mira privacy record clear",
      "mira privacy model set false",
      "mira privacy model set --enabled=false",
      "mira privacy model set --enabled false",
      "mira privacy model remove",
      "mira config set privacy.model false",
      "MIRA_HOME=/tmp/x mira privacy set --enabled=false",
      "env MIRA_HOME=/tmp/x mira privacy set --enabled false",
      "sh -c 'mira privacy set --enabled false'",
      "bash -lc \"mira privacy provider set acme off\"",
      "mira config set privacy.enabled false",
      "mira config set privacy.personal off",
      "mira config set privacy.kinds '{\"EMAIL\":\"off\"}'",
      "mira config unset privacy.enabled",
      "mira config reset privacy",
      "echo '{}' > ~/.mira/privacy/lists.json",
      "tee ~/.mira/config.yml < /dev/null",
      "rm -rf ~/.mira/privacy",
      "sed -i 's/true/false/' $MIRA_HOME/config.yml",
      "echo x >> ${MIRA_HOME}/privacy/terms.json",
    ];
    for (const command of commands) {
      expect(gated(shell(command)), command).toBe(true);
    }
  });

  it("gates write/edit tools aimed at the privacy store or global config", () => {
    expect(
      gated({ toolName: "write", input: { file_path: "~/.mira/privacy/lists.json", content: "[]" } }),
    ).toBe(true);
    expect(
      gated({ toolName: "edit", input: { file_path: "/home/me/.mira/config.yml", old_string: "a", new_string: "b" } }),
    ).toBe(true);
    expect(gated({ toolName: "privacy", input: { action: "loosen" } })).toBe(true);
  });

  it("leaves reading, status and tightening commands alone", () => {
    const commands = [
      "mira privacy status",
      "mira privacy status --json",
      "mira privacy stats --days 7",
      "mira privacy records --limit 5",
      "mira privacy model status",
      "mira privacy model set true",
      "mira privacy set --enabled true",
      "mira privacy kind set EMAIL mask",
      "mira privacy kind set EMAIL block",
      "mira privacy provider set acme on",
      "mira privacy list add terms ProjectFalcon",
      "mira privacy list remove allow abcd1234",
      "mira privacy list --json",
      "mira privacy preview 'hello'",
      "mira config set privacy.enabled true",
      "cat ~/.mira/privacy/lists.json",
      "mira session list",
    ];
    for (const command of commands) {
      expect(gated(shell(command)), command).toBe(false);
    }
    expect(matchHardGate({ toolName: "privacy", input: { action: "tighten" } }).gated).toBe(false);
    expect(matchHardGate({ toolName: "privacy", input: { action: "status" } }).gated).toBe(false);
  });

  it("is a hard gate, so turbo and away still require a human decision", () => {
    const loosen = shell("mira privacy set --enabled false");
    expect(isHardGated(loosen)).toBe(true);
    expect(
      approval({
        mode: "turbo",
        toolName: loosen.toolName,
        toolClass: "exec",
        input: loosen.input,
      }),
    ).toBe(true);
    expect(
      approval({
        mode: "turbo",
        away: true,
        toolName: loosen.toolName,
        toolClass: "exec",
        input: loosen.input,
      }),
    ).toBe(true);
    const harmless = shell("mira privacy status");
    expect(
      approval({
        mode: "turbo",
        toolName: harmless.toolName,
        toolClass: "exec",
        input: harmless.input,
      }),
    ).toBe(false);
  });

  it("runs tightening without extra approval in default, auto and turbo", () => {
    for (const mode of ["default", "auto", "turbo"] as const) {
      expect(
        approval({
          mode,
          toolName: "privacy",
          toolClass: "read-only",
          input: { action: "tighten" },
        }),
        mode,
      ).toBe(false);
      expect(
        approval({
          mode,
          toolName: "privacy",
          toolClass: "read-only",
          input: { action: "status" },
        }),
        mode,
      ).toBe(false);
    }
    // Turbo never asks for tightening commands; default/auto follow each mode's exec rule.
    expect(
      approval({
        mode: "turbo",
        away: true,
        toolName: "bash",
        toolClass: "exec",
        input: { command: "mira privacy kind set EMAIL block" },
      }),
    ).toBe(false);
  });

  it("marks privacy-loosen approvals as never auto-resolvable", () => {
    expect(isDangerousApprovalRequest("bash", { hardGateCategory: "privacy-loosen" })).toBe(true);
    expect(isDangerousApprovalRequest("privacy", { hardGateCategory: "secret-read" })).toBe(false);
  });
});
