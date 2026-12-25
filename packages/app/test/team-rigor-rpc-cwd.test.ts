import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import { TeamModeService } from "../src/team-mode-service.ts";

function initTempGitRepo(label: string): { readonly dir: string; readonly headSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mira-rigor-${label}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@mira.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Mira Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${label}\n`, "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", `init ${label}`], { cwd: dir, stdio: "ignore" });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  return { dir, headSha };
}

function setupTeamRpcHarness(
  sessionList: readonly { readonly id: string; readonly cwd: string }[],
  rigorDefaultByCwd?: Readonly<Record<string, "self" | "standard" | "strict">>,
) {
  const kernel = createKernel();
  const commands = new CoreCommandRegistry(kernel);
  const sessions = {
    getSession: (id: string) => sessionList.find((s) => s.id === id),
    listSessions: () =>
      sessionList.map((s) => ({
        id: s.id,
        cwd: s.cwd,
        status: "idle",
        archived: false,
        lastActiveAt: Date.now(),
      })),
    requestInteractiveApproval: () => new Promise(() => {}),
  };
  kernel.services.register("sessions", sessions);
  if (rigorDefaultByCwd) {
    kernel.services.register("config.layered", {
      getSnapshot: (cwd?: string) => {
        const key = cwd ? path.resolve(cwd) : "";
        const def = rigorDefaultByCwd[key] ?? "standard";
        return {
          config: {
            team: {
              enabled: true,
              guard: { enabled: true, forbidRoles: [] },
              flow: { allow: [] },
              rigor: { default: def, selfPaths: [] },
            },
          },
          diagnostics: [],
        };
      },
    });
  }
  const teamMode = new TeamModeService(kernel);
  const ctx = {
    commands,
    sessions,
    teamMode,
    roles: { discoverRoles: () => [] },
  } as unknown as RpcContext;
  registerTeamRpcCommands(ctx);
  return { commands, teamMode };
}

describe("team rigor RPC cwd precedence", () => {
  it("uses target session worktree for headSha when --cwd is omitted and shellCwd differs", async () => {
    const sessionRepo = initTempGitRepo("session");
    const shellRepo = initTempGitRepo("shell");
    const explicitRepo = initTempGitRepo("explicit");
    try {
      const { commands } = setupTeamRpcHarness([{ id: "sess-1", cwd: sessionRepo.dir }]);
      const lowerCmd = commands.get("team.rigor.lower.request");
      expect(lowerCmd).toBeDefined();

      // 1. --session given, --cwd omitted, CLI supplied shellCwd pointing to a different repo
      const fromSession = (await lowerCmd!.handler({
        session: "sess-1",
        to: "standard",
        reason: "docs only",
        shellCwd: shellRepo.dir,
      })) as { ok: boolean; status: string; headSha: string };
      expect(fromSession.ok).toBe(true);
      expect(fromSession.status).toBe("pending_approval");
      expect(fromSession.headSha).toBe(sessionRepo.headSha);
      expect(fromSession.headSha).not.toBe(shellRepo.headSha);

      // 2. Explicit --cwd still takes priority over session worktree
      const fromExplicit = (await lowerCmd!.handler({
        session: "sess-1",
        to: "standard",
        reason: "explicit cwd override",
        cwd: explicitRepo.dir,
        shellCwd: shellRepo.dir,
      })) as { ok: boolean; status: string; headSha: string };
      expect(fromExplicit.ok).toBe(true);
      expect(fromExplicit.headSha).toBe(explicitRepo.headSha);

      // 3. Neither --session nor --cwd given; shellCwd is an unrelated repo, so session resolution
      //    falls back to the active session and headSha must still come from that session's worktree.
      const fromFallbackSession = (await lowerCmd!.handler({
        to: "standard",
        reason: "fallback to active session",
        shellCwd: shellRepo.dir,
      })) as { ok: boolean; status: string; headSha: string };
      expect(fromFallbackSession.ok).toBe(true);
      expect(fromFallbackSession.headSha).toBe(sessionRepo.headSha);
    } finally {
      fs.rmSync(sessionRepo.dir, { recursive: true, force: true });
      fs.rmSync(shellRepo.dir, { recursive: true, force: true });
      fs.rmSync(explicitRepo.dir, { recursive: true, force: true });
    }
  });

  it("team.rigor.get and team.rigor.check prefer session cwd over shellCwd when --session is given", async () => {
    const sessionRepo = initTempGitRepo("rigor-get-session");
    const shellRepo = initTempGitRepo("rigor-get-shell");
    const explicitRepo = initTempGitRepo("rigor-get-explicit");
    try {
      const { commands } = setupTeamRpcHarness([{ id: "sess-1", cwd: sessionRepo.dir }], {
        [path.resolve(sessionRepo.dir)]: "strict",
        [path.resolve(explicitRepo.dir)]: "standard",
        [path.resolve(shellRepo.dir)]: "self",
      });
      const getCmd = commands.get("team.rigor.get")!;
      const checkCmd = commands.get("team.rigor.check")!;

      const statusWithSession = (await getCmd.handler({
        session: "sess-1",
        shellCwd: shellRepo.dir,
      })) as { cwd: string; default: string };
      expect(statusWithSession.cwd).toBe(path.resolve(sessionRepo.dir));
      expect(statusWithSession.default).toBe("strict");

      const statusWithExplicitCwd = (await getCmd.handler({
        session: "sess-1",
        cwd: explicitRepo.dir,
        shellCwd: shellRepo.dir,
      })) as { cwd: string; default: string };
      expect(statusWithExplicitCwd.cwd).toBe(path.resolve(explicitRepo.dir));
      expect(statusWithExplicitCwd.default).toBe("standard");

      const statusWithoutSession = (await getCmd.handler({
        shellCwd: shellRepo.dir,
      })) as { cwd: string; default: string };
      expect(statusWithoutSession.cwd).toBe(path.resolve(shellRepo.dir));
      expect(statusWithoutSession.default).toBe("self");

      const checkWithSession = (await checkCmd.handler({
        session: "sess-1",
        files: "src/app.ts",
        shellCwd: shellRepo.dir,
      })) as { level: string };
      expect(checkWithSession.level).toBe("strict");

      const checkWithExplicit = (await checkCmd.handler({
        session: "sess-1",
        files: "src/app.ts",
        cwd: explicitRepo.dir,
        shellCwd: shellRepo.dir,
      })) as { level: string };
      expect(checkWithExplicit.level).toBe("standard");

      const checkWithoutSession = (await checkCmd.handler({
        files: "src/app.ts",
        shellCwd: shellRepo.dir,
      })) as { level: string };
      expect(checkWithoutSession.level).toBe("self");
    } finally {
      fs.rmSync(sessionRepo.dir, { recursive: true, force: true });
      fs.rmSync(shellRepo.dir, { recursive: true, force: true });
      fs.rmSync(explicitRepo.dir, { recursive: true, force: true });
    }
  });

  it("throws SESSION_NOT_FOUND before git snapshot when session does not exist even with non-git cwd", async () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-rigor-nongit-"));
    try {
      const { commands, teamMode } = setupTeamRpcHarness([]);
      const lowerCmd = commands.get("team.rigor.lower.request")!;

      await expect(
        teamMode.requestRigorLower({
          sessionId: "missing-session",
          to: "standard",
          reason: "verify session check first",
          cwd: nonGitDir,
          wait: false,
        }),
      ).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
        rpcCode: -32004,
      });

      await expect(
        lowerCmd.handler({
          session: "missing-session",
          to: "standard",
          reason: "verify rpc session check first",
          cwd: nonGitDir,
        }),
      ).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
        rpcCode: -32004,
      });
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});
