import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { Decision } from "@mira/runtime-api";
import type { ToolResult } from "@mira/tool-api";
import { afterEach, describe, expect, it } from "vitest";
import { TeamModeService } from "../src/team-mode-service.ts";
import { readInternalUrl, writeInternalUrl } from "../src/tools/internal-url.ts";
import { createCoreTeamModeToolProvider } from "../src/tools/team-mode-tool.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

function firstText(res: ToolResult | null | undefined): string {
  const block = res?.content[0];
  return block?.type === "text" ? block.text : "";
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], { cwd, stdio: "ignore" });
}

/** Repo whose HEAD has one committed file plus an uncommitted code change in the worktree. */
function setupRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
  tempDirs.push(repoDir);
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "t@example.com"]);
  git(repoDir, ["config", "user.name", "t"]);
  fs.mkdirSync(path.join(repoDir, "packages", "app", "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "packages", "app", "src", "a.ts"), "export const a = 1;\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  fs.writeFileSync(path.join(repoDir, "packages", "app", "src", "a.ts"), "export const a = 2;\n");
  return repoDir;
}

function setup(decision: Decision = { kind: "deny" }) {
  const repoDir = setupRepo();
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-other-"));
  tempDirs.push(otherDir);
  const sessionId = "sess_614";
  const approvals: Array<{ sessionId: string; detail?: Readonly<Record<string, unknown>> }> = [];
  const kernel = createKernel();
  kernel.services.register(
    "sessions",
    {
      getSession: (id: string) => (id === sessionId ? { id, cwd: repoDir } : undefined),
      requestInteractiveApproval: async (
        sid: string,
        input: { readonly action: string; readonly detail?: Readonly<Record<string, unknown>> },
      ) => {
        approvals.push({ sessionId: sid, ...(input.detail ? { detail: input.detail } : {}) });
        return decision;
      },
    },
    "core",
  );
  const teamMode = new TeamModeService(kernel);
  kernel.services.register("teamMode", teamMode, "core");
  return { kernel, teamMode, repoDir, otherDir, sessionId, approvals };
}

describe("team rigor native entry points", () => {
  it("team://rigor reports the session's raised level against its own cwd diff, not the caller's checkout", async () => {
    const env = setup();
    env.teamMode.raiseRigor(env.sessionId, "strict");

    // Caller cwd deliberately points elsewhere: the session's own workspace must still be measured.
    const res = await readInternalUrl(
      "team://rigor",
      { cwd: env.otherDir, metadata: { sessionId: env.sessionId } },
      env.kernel,
    );
    expect(res?.isError).toBeUndefined();
    const body = JSON.parse(firstText(res)) as {
      sessionId: string;
      cwd: string;
      files: string[];
      raised?: string;
      level: string;
      ok: boolean;
      required: string[];
      missing: Array<{ kind: string; hint: string }>;
      headSha?: string;
    };
    expect(body.sessionId).toBe(env.sessionId);
    expect(fs.realpathSync(body.cwd)).toBe(fs.realpathSync(env.repoDir));
    expect(body.files).toEqual(["packages/app/src/a.ts"]);
    expect(body.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(body.raised).toBe("strict");
    expect(body.level).toBe("strict");
    expect(body.ok).toBe(false);
    expect(body.required).toEqual(expect.arrayContaining(["gate", "review"]));
    expect(body.missing.map((m) => m.kind)).toEqual(expect.arrayContaining(["gate", "review"]));
    for (const m of body.missing) {
      expect(m.hint).not.toMatch(/\bmira team\b/);
    }
  });

  it("team://rigor requires a session and is read-only", async () => {
    const env = setup();
    const noSession = await readInternalUrl("team://rigor", { cwd: env.repoDir }, env.kernel);
    expect(noSession?.isError).toBe(true);

    const sub = await readInternalUrl(
      "team://rigor/x",
      { cwd: env.repoDir, metadata: { sessionId: env.sessionId } },
      env.kernel,
    );
    expect(sub?.isError).toBe(true);

    const write = await writeInternalUrl(
      "team://rigor",
      JSON.stringify({ level: "self" }),
      { cwd: env.repoDir, metadata: { sessionId: env.sessionId } },
      env.kernel,
    );
    expect(write?.isError).toBe(true);
    expect(env.teamMode.getRigorStatus({ sessionId: env.sessionId }).override).toBeUndefined();
  });

  it("team_mode raise_rigor only goes up and is reflected in status", async () => {
    const env = setup();
    const provider = createCoreTeamModeToolProvider(env.kernel);
    const ctx = { cwd: env.repoDir, metadata: { sessionId: env.sessionId } };

    const raised = await provider.callTool(
      { id: "r1", name: "team_mode", arguments: { action: "raise_rigor" } },
      ctx,
    );
    expect(raised.isError).toBeUndefined();
    expect(env.teamMode.getRigorStatus({ sessionId: env.sessionId }).raised).toBe("strict");

    const notLowered = await provider.callTool(
      { id: "r2", name: "team_mode", arguments: { action: "raise_rigor", to: "standard" } },
      ctx,
    );
    expect(notLowered.isError).toBeUndefined();
    expect(env.teamMode.getRigorStatus({ sessionId: env.sessionId }).raised).toBe("strict");

    const invalid = await provider.callTool(
      { id: "r3", name: "team_mode", arguments: { action: "raise_rigor", to: "self" } },
      ctx,
    );
    expect(invalid.isError).toBe(true);

    const status = await provider.callTool(
      { id: "r4", name: "team_mode", arguments: { action: "status" } },
      ctx,
    );
    expect(firstText(status)).toMatch(/严谨度：\*\*strict\*\*|Rigor: \*\*strict\*\*/);
  });

  it("team_mode lower_rigor only posts a user-only approval and leaves the level unchanged on deny", async () => {
    const env = setup({ kind: "deny" });
    env.teamMode.raiseRigor(env.sessionId, "strict");
    const provider = createCoreTeamModeToolProvider(env.kernel);
    const ctx = { cwd: env.repoDir, metadata: { sessionId: env.sessionId } };

    const missingReason = await provider.callTool(
      { id: "l0", name: "team_mode", arguments: { action: "lower_rigor", to: "standard" } },
      ctx,
    );
    expect(missingReason.isError).toBe(true);
    expect(env.approvals).toHaveLength(0);

    const denied = await provider.callTool(
      {
        id: "l1",
        name: "team_mode",
        arguments: { action: "lower_rigor", to: "standard", reason: "docs only" },
      },
      ctx,
    );
    expect(denied.isError).toBe(true);
    expect(env.approvals).toHaveLength(1);
    expect(env.approvals[0]!.detail).toMatchObject({
      kind: "rigor-lower",
      userOnly: true,
      to: "standard",
      reason: "docs only",
    });
    expect(env.teamMode.getRigorStatus({ sessionId: env.sessionId }).override).toBeUndefined();

    const res = await readInternalUrl("team://rigor", ctx, env.kernel);
    const body = JSON.parse(firstText(res)) as { level: string; overrideApplied: boolean };
    expect(body.level).toBe("strict");
    expect(body.overrideApplied).toBe(false);
  });

  it("team_mode lower_rigor records a HEAD-pinned override only when the user approves", async () => {
    const env = setup({ kind: "allow" });
    env.teamMode.raiseRigor(env.sessionId, "strict");
    const provider = createCoreTeamModeToolProvider(env.kernel);
    const ctx = { cwd: env.repoDir, metadata: { sessionId: env.sessionId } };

    const approved = await provider.callTool(
      {
        id: "l2",
        name: "team_mode",
        arguments: { action: "lower_rigor", to: "standard", reason: "user agreed" },
      },
      ctx,
    );
    expect(approved.isError).toBeUndefined();
    const override = env.teamMode.getRigorStatus({ sessionId: env.sessionId }).override;
    expect(override?.to).toBe("standard");
    expect(override?.headSha).toMatch(/^[0-9a-f]{40}$/);

    const res = await readInternalUrl("team://rigor", ctx, env.kernel);
    const body = JSON.parse(firstText(res)) as { level: string; overrideApplied: boolean };
    expect(body.level).toBe("standard");
    expect(body.overrideApplied).toBe(true);
  });
});
