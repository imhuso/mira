import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  clampSubagentPermissionMode,
  loadRolePrompt,
} from "../src/subagent-helpers.ts";

describe("subagent-helpers", () => {
  it("clamps child permission modes so they never exceed the parent mode", () => {
    expect(clampSubagentPermissionMode(undefined, "default")).toBe("default");
    expect(clampSubagentPermissionMode("turbo", "review")).toBe("review");
    expect(clampSubagentPermissionMode("auto", "default")).toBe("default");
    expect(clampSubagentPermissionMode("review", "turbo")).toBe("review");
    expect(clampSubagentPermissionMode("default", "auto")).toBe("default");
    expect(clampSubagentPermissionMode("turbo", "turbo")).toBe("turbo");
  });

  it("loads role prompt markdown from workspace .mira/agents or agents/ directories", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-role-prompt-"));
    try {
      const agentsDir = path.join(tmpDir, ".mira", "agents");
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentsDir, "reviewer.md"),
        "Review all changes carefully.\n",
        "utf8",
      );
      expect(loadRolePrompt("reviewer", tmpDir)).toBe(
        "Review all changes carefully.",
      );
      expect(loadRolePrompt("nonexistent-role-xyz", tmpDir)).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
