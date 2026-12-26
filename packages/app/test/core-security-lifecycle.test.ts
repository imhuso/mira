import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isConfinedWorkspaceWrite,
  isDangerousApprovalRequest,
  matchesDangerousCommand,
  requiresApprovalForToolClass,
} from "../src/tool-permissions.ts";
import { BashJobManager } from "../src/tools/bash-tool.ts";
import { DebugSessionManager } from "../src/tools/debug-tool.ts";

const tmpDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Core security guardrails & lifecycle regressions", () => {
  it("detects sudo variants, separated rm flags, git -C reset --hard, and git push +ref", () => {
    const dangerous = [
      "sudo -i",
      "sudo -u root ls",
      "sudo /bin/rm /tmp/x",
      "sudo ./x.sh",
      "rm -r -f /usr/local/test",
      "rm -f -r /usr/local/test",
      "rm --recursive --force /usr/local/test",
      "rm --force --recursive /usr/local/test",
      "git -C /tmp/repo reset --hard HEAD~1",
      "git push origin +main",
      "git push origin +HEAD:main",
      "git -C sub clean -fd",
    ];
    for (const cmd of dangerous) {
      expect(matchesDangerousCommand(cmd), `expected dangerous: ${cmd}`).toBe(true);
      expect(
        isDangerousApprovalRequest("bash", { command: cmd }),
        `expected approval dangerous: ${cmd}`,
      ).toBe(true);
    }

    const safe = [
      "ls -la",
      "git status",
      "git push --force-with-lease origin feat",
      "rm single-file.txt",
    ];
    for (const cmd of safe) {
      expect(matchesDangerousCommand(cmd), `expected safe: ${cmd}`).toBe(false);
    }
  });

  it("blocks symlink escapes outside workspace and into .git/.env", () => {
    const outsideDir = mkTmpDir("mira-outside-");
    const workspaceDir = mkTmpDir("mira-ws-");
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "secret", "utf8");

    // Symlink inside workspace pointing to outside directory
    const linkDir = path.join(workspaceDir, "escape");
    fs.symlinkSync(outsideDir, linkDir);

    // Symlink pointing to .env inside workspace
    const envFile = path.join(workspaceDir, ".env");
    fs.writeFileSync(envFile, "API_KEY=123", "utf8");
    const envLink = path.join(workspaceDir, "innocent.txt");
    fs.symlinkSync(envFile, envLink);

    expect(
      isConfinedWorkspaceWrite(workspaceDir, [], {
        path: path.join(linkDir, "new-file.txt"),
      }),
    ).toBe(false);
    expect(
      isConfinedWorkspaceWrite(workspaceDir, [], { path: envLink }),
    ).toBe(false);
    expect(
      isConfinedWorkspaceWrite(workspaceDir, [], {
        path: path.join(workspaceDir, "src/ok.ts"),
      }),
    ).toBe(true);
  });

  it("never allows toolAllowlisted to bypass review mode, dangerous exec, or out-of-workspace writes", () => {
    const ws = mkTmpDir("mira-perm-");
    const outside = mkTmpDir("mira-perm-out-");

    // review mode always requires approval even when allowlisted
    expect(
      requiresApprovalForToolClass({
        mode: "review",
        cwd: ws,
        allowedWriteRoots: [],
        toolName: "read",
        toolClass: "read-only",
        input: { path: path.join(ws, "a.ts") },
        toolAllowlisted: true,
      }),
    ).toBe(true);

    // dangerous exec always requires approval in default & auto even when allowlisted
    for (const mode of ["default", "auto"] as const) {
      expect(
        requiresApprovalForToolClass({
          mode,
          cwd: ws,
          allowedWriteRoots: [],
          toolName: "bash",
          toolClass: "exec",
          input: { command: "sudo -i" },
          toolAllowlisted: true,
        }),
      ).toBe(true);
    }

    // out-of-workspace write always requires approval in default & auto even when allowlisted
    for (const mode of ["default", "auto"] as const) {
      expect(
        requiresApprovalForToolClass({
          mode,
          cwd: ws,
          allowedWriteRoots: [],
          toolName: "write",
          toolClass: "workspace-write",
          input: { path: path.join(outside, "pwn.txt") },
          toolAllowlisted: true,
        }),
      ).toBe(true);
    }

    // safe confined write in default mode IS allowed when allowlisted
    expect(
      requiresApprovalForToolClass({
        mode: "default",
        cwd: ws,
        allowedWriteRoots: [],
        toolName: "write",
        toolClass: "workspace-write",
        input: { path: path.join(ws, "safe.ts") },
        toolAllowlisted: true,
      }),
    ).toBe(false);

    // PascalCase AGY dangerous exec & outside write still cannot be bypassed by toolAllowlisted
    for (const mode of ["default", "auto"] as const) {
      expect(
        requiresApprovalForToolClass({
          mode,
          cwd: ws,
          allowedWriteRoots: [],
          toolName: "write_file",
          toolClass: "workspace-write",
          input: { Path: path.join(outside, "pwn.txt") },
          toolAllowlisted: true,
        }),
      ).toBe(true);
      expect(
        requiresApprovalForToolClass({
          mode,
          cwd: ws,
          allowedWriteRoots: [],
          toolName: "run_command",
          toolClass: "exec",
          input: { CommandLine: "sudo -i" },
          toolAllowlisted: true,
        }),
      ).toBe(true);
    }

    // confined PascalCase write in default mode IS allowed when allowlisted
    expect(
      requiresApprovalForToolClass({
        mode: "default",
        cwd: ws,
        allowedWriteRoots: [],
        toolName: "write_file",
        toolClass: "workspace-write",
        input: { Path: path.join(ws, "safe.ts") },
        toolAllowlisted: true,
      }),
    ).toBe(false);
  });

  it("kills detached foreground bash process group on abort", async () => {
    const mgr = new BashJobManager();
    const ac = new AbortController();
    const p = mgr.execute(
      { command: "sleep 30", timeout: 10 },
      { cwd: os.tmpdir(), signal: ac.signal },
    );
    await new Promise((r) => setTimeout(r, 150));
    ac.abort();
    const res = await p;
    expect(res.isError).toBe(true);
    expect(res.content[0]?.type === "text" && res.content[0].text).toContain("Command aborted");
    mgr.disposeAll();
  });

  it("handles missing DAP adapter ENOENT without crashing process", async () => {
    const dbg = new DebugSessionManager();
    const res = await dbg.execute({
      action: "start",
      adapter: "__nonexistent_dap_adapter_binary_xyz__",
    });
    expect(res.isError).toBe(true);
    await dbg.disposeAll();
  });
});
