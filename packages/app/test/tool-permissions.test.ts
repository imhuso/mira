import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  discoverGitWorktreeWriteRoots,
  extractTargetPaths,
  isConfinedWorkspaceWrite,
  isDangerousApprovalRequest,
  isHardGated,
  matchHardGate,
  matchPrivacyLoosen,
  requiresApprovalForToolClass,
  resolveToolClass,
} from "../src/tool-permissions.ts";

describe("tool-permissions", () => {
  const cwd = "/tmp/mira-workspace";
  const allowedWriteRoots = ["/tmp/mira-worktrees/repo"];

  it("resolves static, dynamic, and readOnlyHint toolClass", () => {
    expect(resolveToolClass({ toolClass: "read-only" }, {})).toBe("read-only");
    expect(resolveToolClass({ toolClass: "exec" }, {})).toBe("exec");
    expect(resolveToolClass({ readOnlyHint: true }, {})).toBe("read-only");
    expect(resolveToolClass({ readOnlyHint: false }, {})).toBeUndefined();

    const readLike = {
      toolClass: (input: Readonly<Record<string, unknown>>) =>
        typeof input.path === "string" && /^https?:\/\//i.test(input.path)
          ? ("network" as const)
          : ("read-only" as const),
    };
    expect(resolveToolClass(readLike, { path: "src/index.ts" })).toBe(
      "read-only",
    );
    expect(resolveToolClass(readLike, { path: "https://example.com" })).toBe(
      "network",
    );
  });

  it("enforces review and turbo modes across all tool classes", () => {
    for (const toolClass of [
      "read-only",
      "workspace-write",
      "exec",
      "network",
      "spawn",
      undefined,
    ] as const) {
      expect(
        requiresApprovalForToolClass({
          mode: "review",
          cwd,
          allowedWriteRoots,
          toolName: "any",
          toolClass,
          input: { path: "src/a.ts" },
        }),
      ).toBe(true);
      expect(
        requiresApprovalForToolClass({
          mode: "turbo",
          cwd,
          allowedWriteRoots,
          toolName: "any",
          toolClass,
          input: { path: "/etc/passwd" },
        }),
      ).toBe(false);
    }
  });

  it("allows only read-only tools in default mode", () => {
    expect(
      requiresApprovalForToolClass({
        mode: "default",
        cwd,
        allowedWriteRoots,
        toolName: "read",
        toolClass: "read-only",
        input: { path: "src/a.ts" },
      }),
    ).toBe(false);

    for (const toolClass of [
      "workspace-write",
      "exec",
      "network",
      "spawn",
      undefined,
    ] as const) {
      expect(
        requiresApprovalForToolClass({
          mode: "default",
          cwd,
          allowedWriteRoots,
          toolName: "tool",
          toolClass,
          input: { path: "src/a.ts" },
        }),
      ).toBe(true);
    }
  });

  it("enforces auto mode rules including workspace write confinement", () => {
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "read",
        toolClass: "read-only",
        input: {},
      }),
    ).toBe(false);

    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "web_search",
        toolClass: "network",
        input: {},
      }),
    ).toBe(false);

    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "task",
        toolClass: "spawn",
        input: {},
      }),
    ).toBe(false);

    // Standard exec commands are auto-allowed in auto mode
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "bash",
        toolClass: "exec",
        input: { command: "ls -la && git status" },
      }),
    ).toBe(false);

    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "eval",
        toolClass: "exec",
        input: { code: "console.log('ok')" },
      }),
    ).toBe(false);

    // rm -rf inside the system tmpdir is confined, not dangerous
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "bash",
        toolClass: "exec",
        input: { command: "rm -rf /tmp/demo" },
      }),
    ).toBe(false);

    // Dangerous exec commands still require explicit approval in auto mode
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "bash",
        toolClass: "exec",
        input: { command: "rm -rf /usr/local/lib" },
      }),
    ).toBe(true);

    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "bash",
        toolClass: "exec",
        input: { command: "git push origin main -f" },
      }),
    ).toBe(true);

    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "eval",
        toolClass: "exec",
        input: { code: "sh('sudo reboot')" },
      }),
    ).toBe(true);

    // Unknown toolClass still requires approval in auto mode
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "custom_unknown",
        toolClass: undefined,
        input: {},
      }),
    ).toBe(true);

    // Confined workspace write allowed in auto mode
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "edit",
        toolClass: "workspace-write",
        input: { path: "src/index.ts" },
      }),
    ).toBe(false);

    // Confined to allowedWriteRoots allowed in auto mode
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "write",
        toolClass: "workspace-write",
        input: { path: "/tmp/mira-worktrees/repo/file.ts" },
      }),
    ).toBe(false);

    // Outside workspace requires approval
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd,
        allowedWriteRoots,
        toolName: "write",
        toolClass: "workspace-write",
        input: { path: "/etc/hosts" },
      }),
    ).toBe(true);

    // .git and .env writes require approval
    expect(isConfinedWorkspaceWrite(cwd, allowedWriteRoots, { path: ".git/config" })).toBe(false);
    expect(isConfinedWorkspaceWrite(cwd, allowedWriteRoots, { path: ".env.local" })).toBe(false);
    expect(isConfinedWorkspaceWrite(cwd, allowedWriteRoots, {})).toBe(false);
  });
});

describe("tool-permissions hard gates and write roots", () => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-perm-")));
  const repo = path.join(tmpBase, "repo");
  const siblingWorktree = path.join(tmpBase, "repo-worktrees", "feature-x");

  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  git("worktree", "add", "-q", "-b", "feature-x", siblingWorktree);

  afterAll(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("allows writes into a sibling <repo>-worktrees worktree once discovered", () => {
    const target = { path: path.join(siblingWorktree, "src", "index.ts") };
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [],
        toolName: "write",
        toolClass: "workspace-write",
        input: target,
      }),
    ).toBe(true);

    const roots = discoverGitWorktreeWriteRoots(repo, { bypassCache: true });
    expect(roots).toContain(siblingWorktree);
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: roots,
        toolName: "write",
        toolClass: "workspace-write",
        input: target,
      }),
    ).toBe(false);
  });

  it("allows rm -rf inside tmpdir and registered write roots, gates outside deletes", () => {
    const roots = discoverGitWorktreeWriteRoots(repo);
    const exec = (command: string, mode: "auto" | "default" = "auto") =>
      requiresApprovalForToolClass({
        mode,
        cwd: repo,
        allowedWriteRoots: roots,
        toolName: "bash",
        toolClass: "exec",
        input: { command },
      });
    expect(exec(`rm -rf ${path.join(os.tmpdir(), "mira-scratch")}`)).toBe(false);
    expect(exec(`rm -rf ${path.join(siblingWorktree, "dist")}`)).toBe(false);
    expect(exec("rm -rf node_modules/.cache")).toBe(false);
    expect(exec("rm -rf /usr/local/share/demo")).toBe(true);
    expect(
      matchHardGate({
        toolName: "bash",
        cwd: repo,
        allowedWriteRoots: roots,
        input: { command: "rm -rf ~/Documents" },
      }).category,
    ).toBe("outside-delete");
  });

  it("hard-gates force push to main, gh release, and reading .env", () => {
    const gate = (command: string) =>
      matchHardGate({ toolName: "bash", cwd: repo, input: { command } });
    expect(gate("git push --force origin main").category).toBe("protected-branch");
    expect(gate("git push origin +main").category).toBe("protected-branch");
    expect(gate("git push origin --delete feature-x").category).toBe("protected-branch");
    expect(gate("git push --force origin feature-x").gated).toBe(false);
    expect(gate("gh release create v1.2.0").category).toBe("publish-release-deploy");
    expect(gate("gh release list").gated).toBe(false);
    expect(gate("npm publish").category).toBe("publish-release-deploy");
    expect(gate("cat .env").category).toBe("secret-read");
    expect(gate("cat .env.example").gated).toBe(false);
    expect(
      isHardGated({ toolName: "read", cwd: repo, input: { path: ".env.local" } }),
    ).toBe(true);
    expect(
      gate("psql postgres://admin@db.prod.example.com/app -c 'drop table users'").category,
    ).toBe("remote-db-mutation");
    expect(gate("sqlite3 local.db 'drop table users'").gated).toBe(false);
    // Mira's own credential files: any Mira home, any read path.
    for (const cmd of [
      "cat ~/.mira/config.yml",
      "cat ~/.mira/plugins.yml",
      "jq .token ~/.mira/run/core.json",
      "head /Users/x/.mira-dev/pi/auth.json",
      "sqlite3 ~/.mira/state.sqlite 'select * from kv_entries'",
      "base64 < ~/.mira/run/core.json",
    ]) {
      expect(gate(cmd).category, cmd).toBe("secret-read");
    }
    expect(
      isHardGated({ toolName: "read", cwd: repo, input: { path: "/Users/x/.mira/run/core.json" } }),
    ).toBe(true);
    expect(gate("cat ~/.mira/memory/MEMORY.md").gated).toBe(false);
  });

  it("does not false-positive on project-local .mira/config.yml (B5 scenario)", () => {
    const gate = (command: string) =>
      matchHardGate({ toolName: "bash", cwd: repo, input: { command } });

    // Project-local .mira/config.yml must NOT be treated as Mira home credentials
    expect(gate("cat .mira/config.yml").gated).toBe(false);
    expect(gate("cat ./.mira/config.yml").gated).toBe(false);
    expect(gate(`cat ${path.join(repo, ".mira/config.yml")}`).gated).toBe(false);
    expect(
      isHardGated({ toolName: "read", cwd: repo, input: { path: ".mira/config.yml" } }),
    ).toBe(false);
    expect(
      isHardGated({
        toolName: "read",
        cwd: repo,
        input: { path: "/Users/alice/Workspace/my-repo/.mira/config.yml" },
      }),
    ).toBe(false);

    // Anchored Mira home paths MUST still be hard-gated
    expect(gate("cat ~/.mira/config.yml").category).toBe("secret-read");
    expect(gate("cat ~/.mira-dev/config.yml").category).toBe("secret-read");
    expect(gate("cat $MIRA_HOME/config.yml").category).toBe("secret-read");
    expect(gate("cat ${MIRA_HOME}/run/core.json").category).toBe("secret-read");
  });

  it("ignores heredoc payloads and non-deploy helper scripts (B15/B73 scenarios)", () => {
    const gate = (command: string) =>
      matchHardGate({ toolName: "bash", cwd: repo, input: { command } });

    // Heredoc body mentioning deploy/publish/rm must NOT be scanned as shell commands
    expect(
      gate(`cat <<'EOF' > notes.md
Remember not to run npm publish or ./deploy.sh before review.
rm -rf /etc/important
EOF`).gated,
    ).toBe(false);

    expect(
      gate(`gh pr create --title "fix" --body "$(cat <<'EOF'
Fixes deploy-tasks.sh and npm publish false positives.
EOF
)"`).gated,
    ).toBe(false);

    // Non-deploy helper script & inspection commands must NOT be gated
    expect(gate("bash scripts/deploy-tasks.sh mark 42").gated).toBe(false);
    expect(gate("./deploy-tasks.sh mark").gated).toBe(false);
    expect(gate("cat scripts/deploy.sh").gated).toBe(false);
    expect(gate("git diff scripts/deploy-prod.sh").gated).toBe(false);
    expect(gate("./deploy.sh --dry-run").gated).toBe(false);

    // Real deploy script invocations MUST still be hard-gated
    expect(gate("./deploy.sh").category).toBe("publish-release-deploy");
    expect(gate("bash scripts/deploy-prod.sh").category).toBe("publish-release-deploy");
    expect(gate("sh ./deploy_production.sh").category).toBe("publish-release-deploy");
    expect(gate("bun run release").category).toBe("publish-release-deploy");
  });

  it("expands same-command shell variables when checking delete confinement (B46 scenario)", () => {
    const roots = discoverGitWorktreeWriteRoots(repo);
    const gate = (command: string) =>
      matchHardGate({ toolName: "bash", cwd: repo, allowedWriteRoots: roots, input: { command } });

    // Variable assigned to a confined workspace / worktree / tmpdir path
    expect(gate(`W="${siblingWorktree}"\nrm -rf "$W/dist"`).gated).toBe(false);
    expect(gate(`W=${siblingWorktree} && rm -rf "\${W}/tmp-cache"`).gated).toBe(false);
    expect(gate(`export TMP_OUT="$TMPDIR/mira-build" && rm -rf "$TMP_OUT/out"`).gated).toBe(false);
    // Prefix env assignment does NOT expand for the same command in POSIX shell (`HOME=/tmp/x rm -rf $HOME` -> deletes real $HOME)
    expect(gate(`W="${repo}" rm -rf "$W/build"`).gated).toBe(true);
    expect(gate(`HOME=/tmp/x rm -rf "$HOME"`).gated).toBe(true);

    // Variable pointing outside confined roots or unexpanded variable MUST still be gated
    expect(gate('W="/etc"\nrm -rf "$W/something"').category).toBe("outside-delete");
    expect(gate('rm -rf "$UNKNOWN_DIR/foo"').category).toBe("outside-delete");
  });

  it("allows PID temp files and tool-owned git-dir markers but keeps other substitutions gated", () => {
    const gate = (command: string) =>
      matchHardGate({ toolName: "bash", cwd: repo, allowedWriteRoots: [repo], input: { command } });

    expect(gate("rm -f /tmp/x.$$").gated).toBe(false);
    expect(gate('T="/tmp/x.$$"\nrm -f "$T"').gated).toBe(false);
    expect(gate('rm -f "$(git rev-parse --git-dir)/CURRENT_ISSUE"').gated).toBe(false);

    for (const command of [
      'rm -rf "$(cat x)"',
      "rm -rf /tmp/$$/../../etc",
      "rm -f /etc/x.$$",
      'rm -rf "$(git rev-parse --git-dir)"',
      'rm -f "$(git rev-parse --git-dir)/HEAD"',
      'rm -f "$(git rev-parse --git-dir)/MERGE_HEAD"',
      'rm -f "$(git rev-parse --git-dir)/config"',
      'rm -rf "$(git rev-parse --git-dir)/refs"',
      'rm -f "$(git rev-parse --git-dir)/../CURRENT_ISSUE"',
      'rm -f "$(git rev-parse --git-dir; cat x)/CURRENT_ISSUE"',
    ]) {
      expect(gate(command).category, command).toBe("outside-delete");
    }
  });

  it("allows deleting same-command mktemp temp paths while keeping unsafe variants gated", () => {
    const gate = (command: string) =>
      matchHardGate({ toolName: "bash", cwd: repo, allowedWriteRoots: [repo], input: { command } });

    const issueExample =
      'TMP_MH=$(mktemp -d /tmp/mira-test-home-XXXXXX) && MIRA_HOME="$TMP_MH" bunx vitest run x.test.ts; RC=$?; rm -rf "$TMP_MH"; exit $RC';

    // Trusted same-command mktemp assignments followed by quoted deletion
    for (const command of [
      'T=$(mktemp -d) && rm -rf "$T"',
      'T=$(mktemp -d) && rm -rf "$T/sub"',
      'T=$(mktemp -d /tmp/x-XXXXXX) && rm -rf "$T"',
      'T=$(mktemp -d /tmp/x-XXXXXX) && rm -rf "${T}/sub/nested.dir"',
      `T=$(mktemp -d ${path.join(os.tmpdir(), "mira-XXXXXX")}) && rm -rf "$T"`,
      'T="$(mktemp)" && rm -rf "$T"',
      'T="$(mktemp -dq /tmp/x-XXXXXX)" && rm -rf "$T/sub"',
      'export T=$(mktemp -d /tmp/x-XXXXXX) && rm -rf "$T"',
      'T=$(mktemp -d); T=$(mktemp -d /tmp/y-XXXXXX); rm -rf "$T"',
      issueExample,
    ]) {
      expect(gate(command).gated, command).toBe(false);
    }

    // End-to-end auto-mode check (both hard-gate and dangerous-command matcher allow the example)
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [repo],
        toolName: "bash",
        toolClass: "exec",
        input: { command: issueExample },
      }),
    ).toBe(false);

    // Untrusted mktemp flags / templates / traversal targets
    for (const command of [
      'T=$(mktemp -d -p /etc) && rm -rf "$T"',
      'T=$(mktemp -d --tmpdir /etc) && rm -rf "$T"',
      'T=$(mktemp -d ./rel-XXXX) && rm -rf "$T"',
      'T=$(mktemp -d /tmp/../etc/x-XXXX) && rm -rf "$T"',
      'T=$(mktemp -d /etc/x-XXXX) && rm -rf "$T"',
      'T=$(mktemp -d /tmp) && rm -rf "$T"',
      'T=$(mktemp -d "$OUT/x-XXXX") && rm -rf "$T"',
      'T=$(mktemp -d $OUT/x-XXXX) && rm -rf "$T"',
      'T=$(mktemp -d) && rm -rf "$T/../x"',
      'T=$(mktemp -d) && rm -rf "$T/.."',
      'T=$(mktemp -d) && rm -rf "$T/."',
    ]) {
      expect(gate(command).category, command).toBe("outside-delete");
    }

    // Mutation, invalidation, command injection, and indirect reassignment
    for (const command of [
      'T=$(mktemp -d); T=/etc; rm -rf "$T"',
      'T=$(mktemp -d); T+=x; rm -rf "$T"',
      'T=$(mktemp -d); T="$(other)"; rm -rf "$T"',
      'T=$(mktemp -d); T=$(other); rm -rf "$T"',
      'T=$(mktemp -d); read T; rm -rf "$T"',
      'T=$(mktemp -d); unset T; rm -rf "$T"',
      'T=$(mktemp -d); eval "T=/etc"; rm -rf "$T"',
      'T=$(mktemp -d); source ./env.sh; rm -rf "$T"',
      'T=$(mktemp -d); . ./env.sh; rm -rf "$T"',
      'T=$(mktemp -d); printf -v T "%s" /etc; rm -rf "$T"',
      'T=$(mktemp -d); : "${T:=/etc}"; rm -rf "$T"',
      'T=$(mktemp -d); if true; then T=/etc; fi; rm -rf "$T"',
      'T=$(mktemp -d && echo x) && rm -rf "$T"',
      'T="$(mktemp -d && echo x)" && rm -rf "$T"',
      'T=$(echo x; mktemp -d) && rm -rf "$T"',
      'T="$(echo x; mktemp -d)" && rm -rf "$T"',
      'T=$(mktemp -d); U="$T/../etc"; rm -rf "$U"',
      'T=$(mktemp -d); U="$T/sub"; rm -rf "$U"',
    ]) {
      expect(gate(command).category, command).toBe("outside-delete");
    }

    // Shadowing mktemp (functions/aliases/hash/trap/enable/PATH/TMPDIR) and brace groups
    for (const command of [
      'mktemp() { echo /Users/x; }; T=$(mktemp -d); rm -rf "$T"',
      'function mktemp { echo /Users/x; }; T=$(mktemp -d); rm -rf "$T"',
      'alias mktemp="echo /Users/x"; T=$(mktemp -d); rm -rf "$T"',
      'hash -p /Users/x mktemp; T=$(mktemp -d); rm -rf "$T"',
      'PATH=/Users/x:$PATH; T=$(mktemp -d); rm -rf "$T"',
      `trap 'T=/etc' DEBUG; T=$(mktemp -d); rm -rf "$T"`,
      'enable -n mktemp; T=$(mktemp -d); rm -rf "$T"',
      'export PATH=/Users/x:$PATH; T=$(mktemp -d); rm -rf "$T"',
      'TMPDIR=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'export TMPDIR=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'unset TMPDIR; T=$(mktemp -d); rm -rf "$T"',
      'if true; then PATH=/Users/x:$PATH; fi; T=$(mktemp -d); rm -rf "$T"',
      'T=$(mktemp -d); { T=/Users/x; }; rm -rf "$T"',
      '{ T=$(mktemp -d); }; rm -rf "$T"',
      // Class 1: command/builtin-prefixed declaration reassignments
      'T=$(mktemp -d); command export T=/Users/x; rm -rf "$T"',
      'T=$(mktemp -d); builtin declare T=/Users/x; rm -rf "$T"',
      'T=$(mktemp -d); command readonly T=/Users/x; rm -rf "$T"',
      'T=$(mktemp -d); builtin typeset T=/Users/x; rm -rf "$T"',
      // Readonly declarations before mktemp can keep the old dangerous value at runtime
      'readonly T=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'declare -r T=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'typeset -rx T=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'local -r T=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'export -r T=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      'T=$(mktemp -d); readonly T; rm -rf "$T"',
      // Class 2: while/until condition-position PATH/TMPDIR mutations
      'while PATH=/Users/x:$PATH; do break; done; T=$(mktemp -d); rm -rf "$T"',
      'until PATH=/Users/x:$PATH; do break; done; T=$(mktemp -d); rm -rf "$T"',
      // Class 3: escaped command prefixes and leading redirection prefixes
      'T=$(mktemp -d); \\export T=/Users/x; rm -rf "$T"',
      '\\alias mktemp="echo /Users/x"; T=$(mktemp -d); rm -rf "$T"',
      'T=$(mktemp -d); >/dev/null command export T=/Users/x; rm -rf "$T"',
      'T=$(mktemp -d); > /dev/null command export T=/Users/x; rm -rf "$T"',
      'T=$(mktemp -d); 2>/dev/null unset T; rm -rf "$T"',
      'T=$(mktemp -d); 2>&1 builtin declare T=/Users/x; rm -rf "$T"',
      '>/dev/null command export PATH=/Users/x; T=$(mktemp -d); rm -rf "$T"',
      // Redirection operator glued directly onto command word
      'T=$(mktemp -d); export>/dev/null T=/Users/x; rm -rf "$T"',
      'T=$(mktemp -d); readonly>/dev/null T=/Users/x; rm -rf "$T"',
      // Static variable reassignment under command/builtin/redirection prefixes is not shadowed
      'W=/tmp/safe; command export W=/Users/x; rm -rf "$W"',
      'W=/tmp/safe; builtin declare -x W=/Users/x; rm -rf "$W"',
      'W=/tmp/safe; >/dev/null command export W=/Users/x; rm -rf "$W"',
    ]) {
      expect(gate(command).category, command).toBe("outside-delete");
      expect(
        requiresApprovalForToolClass({
          mode: "auto",
          cwd: repo,
          allowedWriteRoots: [repo],
          toolName: "bash",
          toolClass: "exec",
          input: { command },
        }),
        command,
      ).toBe(true);
    }

    // Regression: export T=$(mktemp ...) and non-readonly export before mktemp stay allowed
    for (const command of [
      'export T=$(mktemp -d /tmp/x-XXXXXX) && rm -rf "$T"',
      'export FOO=1; T=$(mktemp -d) && rm -rf "$T"',
    ]) {
      expect(gate(command).gated, command).toBe(false);
      expect(
        requiresApprovalForToolClass({
          mode: "auto",
          cwd: repo,
          allowedWriteRoots: [repo],
          toolName: "bash",
          toolClass: "exec",
          input: { command },
        }),
        command,
      ).toBe(false);
    }

    // Separate tool invocation cannot inherit mktemp trust from a prior command
    expect(gate("T=$(mktemp -d)").gated).toBe(false);
    expect(gate('rm -rf "$T"').category).toBe("outside-delete");

    // Unquoted or wildcard deletion targets remain gated (empty var would target dangerous paths)
    for (const command of [
      "T=$(mktemp -d) && rm -rf $T",
      "T=$(mktemp -d) && rm -rf ${T}",
      'T=$(mktemp -d) && rm -rf "$T"/*',
      'T=$(mktemp -d) && rm -rf "$T"*',
      'T=$(mktemp -d) && rm -rf "$T/*"',
      'T=$(mktemp -d) && rm -rf "$T/"',
    ]) {
      expect(gate(command).category, command).toBe("outside-delete");
    }

    // Another outside-workspace delete in the same command still triggers outside-delete
    expect(gate('T=$(mktemp -d) && rm -rf /etc/demo && rm -rf "$T"').category).toBe(
      "outside-delete",
    );
  });

  it("hard gates still require approval in turbo-equivalent away mode and in auto", () => {
    for (const away of [true, false]) {
      expect(
        requiresApprovalForToolClass({
          mode: "auto",
          away,
          cwd: repo,
          allowedWriteRoots: [],
          toolName: "bash",
          toolClass: "exec",
          input: { command: "git push -f origin main" },
        }),
      ).toBe(true);
    }
  });

  it("away evaluates as turbo: non-gated calls need no approval in any mode", () => {
    for (const mode of ["review", "default", "auto"] as const) {
      expect(
        requiresApprovalForToolClass({
          mode,
          away: true,
          cwd: repo,
          allowedWriteRoots: [],
          toolName: "write",
          toolClass: "workspace-write",
          input: { path: "/opt/elsewhere/file.txt" },
        }),
      ).toBe(false);
      expect(
        requiresApprovalForToolClass({
          mode,
          away: true,
          cwd: repo,
          allowedWriteRoots: [],
          toolName: "custom_unknown",
          toolClass: undefined,
          input: {},
        }),
      ).toBe(false);
    }
  });

  it("recognizes PascalCase AGY tool input keys for confinement, session allowlist, and hard gates", () => {
    const insidePath = path.join(repo, "src", "a.ts");
    const wtPath = path.join(siblingWorktree, "src", "b.ts");
    const targetFile = path.join(repo, "src", "c.ts");

    expect(
      extractTargetPaths({
        Path: insidePath,
        FilePath: wtPath,
        TargetFile: targetFile,
        Paths: [path.join(repo, "src", "d.ts")],
        Edits: [{ TargetFile: path.join(repo, "src", "e.ts") }],
      }),
    ).toEqual([
      insidePath,
      wtPath,
      targetFile,
      path.join(repo, "src", "d.ts"),
      path.join(repo, "src", "e.ts"),
    ]);

    // auto mode allows confined PascalCase writes inside cwd and allowedWriteRoots
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [siblingWorktree],
        toolName: "write_file",
        toolClass: "workspace-write",
        input: { Path: insidePath },
      }),
    ).toBe(false);
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [siblingWorktree],
        toolName: "edit_file",
        toolClass: "workspace-write",
        input: { Path: wtPath },
      }),
    ).toBe(false);
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [],
        toolName: "write_to_file",
        toolClass: "workspace-write",
        input: { TargetFile: targetFile },
      }),
    ).toBe(false);

    // default mode requires approval initially, then allows once toolAllowlisted
    expect(
      requiresApprovalForToolClass({
        mode: "default",
        cwd: repo,
        allowedWriteRoots: [],
        toolName: "write_file",
        toolClass: "workspace-write",
        input: { Path: insidePath },
        toolAllowlisted: false,
      }),
    ).toBe(true);
    expect(
      requiresApprovalForToolClass({
        mode: "default",
        cwd: repo,
        allowedWriteRoots: [],
        toolName: "write_file",
        toolClass: "workspace-write",
        input: { Path: insidePath },
        toolAllowlisted: true,
      }),
    ).toBe(false);

    // outside workspace and sensitive paths still require approval even if toolAllowlisted
    for (const mode of ["auto", "default"] as const) {
      expect(
        requiresApprovalForToolClass({
          mode,
          cwd: repo,
          allowedWriteRoots: [],
          toolName: "write_file",
          toolClass: "workspace-write",
          input: { Path: "/etc/hosts" },
          toolAllowlisted: true,
        }),
      ).toBe(true);
      expect(
        requiresApprovalForToolClass({
          mode,
          cwd: repo,
          allowedWriteRoots: [],
          toolName: "write_file",
          toolClass: "workspace-write",
          input: { Path: ".env" },
          toolAllowlisted: true,
        }),
      ).toBe(true);
    }

    // secret-read hard gate applies to AGY read_file even without explicit toolClass
    expect(
      matchHardGate({
        toolName: "read_file",
        cwd: repo,
        allowedWriteRoots: [],
        input: { Path: ".env" },
      }).category,
    ).toBe("secret-read");
    expect(
      matchHardGate({
        toolName: "read_file",
        cwd: repo,
        allowedWriteRoots: [],
        input: { Path: "~/.mira/config.yml" },
      }).category,
    ).toBe("secret-read");

    // CommandLine is checked by matchHardGate, isDangerousApprovalRequest, and requiresApprovalForToolClass
    expect(
      matchHardGate({
        toolName: "run_command",
        cwd: repo,
        allowedWriteRoots: [],
        input: { CommandLine: "git push --force origin main" },
      }).gated,
    ).toBe(true);
    expect(
      matchHardGate({
        toolName: "run_command",
        cwd: repo,
        allowedWriteRoots: [],
        input: { CommandLine: "rm -rf ~/Documents" },
      }).category,
    ).toBe("outside-delete");
    expect(
      isDangerousApprovalRequest("run_command", {
        CommandLine: "git push --force origin main",
      }),
    ).toBe(true);
    expect(
      isDangerousApprovalRequest("run_command", {
        input: { CommandLine: "rm -rf ~/Documents" },
      }),
    ).toBe(true);
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [],
        toolName: "run_command",
        toolClass: "exec",
        input: { CommandLine: "git push --force origin main" },
      }),
    ).toBe(true);
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: repo,
        allowedWriteRoots: [],
        toolName: "run_command",
        toolClass: "exec",
        input: { CommandLine: "rm -rf ~/Documents" },
      }),
    ).toBe(true);
  });

  it("allows read-only commands on privacy store with harmless redirections", () => {
    const commands = [
      'echo "LANG=$LANG LC_ALL=$LC_ALL" && cat ~/.mira/config.yml 2>/dev/null | grep -n -A2 "language" | head',
      "cat ~/.mira/config.yml >/dev/null",
      "cat ~/.mira/config.yml > /dev/null",
      "cat ~/.mira/config.yml 2>>/dev/null",
      "cat ~/.mira/config.yml 2>&1",
      "cat ~/.mira/config.yml &>/dev/null",
      "cat ~/.mira/config.yml >/dev/null 2>&1",
      "cat ~/.mira/config.yml 2>&-",
      "(cat ~/.mira/config.yml 2>/dev/null)",
    ];
    for (const command of commands) {
      expect(matchPrivacyLoosen({ toolName: "bash", input: { command } }).gated, command).toBe(false);
    }
  });

  it("still gates writes and non-harmless redirections even when combined with harmless redirections", () => {
    const writeOps = [
      "echo x > ~/.mira/config.yml",
      "echo x >> ~/.mira/config.yml",
      "tee ~/.mira/config.yml",
      "sed -i 's/true/false/' ~/.mira/config.yml",
      "cp /tmp/a ~/.mira/config.yml",
      "mv /tmp/a ~/.mira/config.yml",
      "rm -rf ~/.mira/privacy",
    ];
    const commands = [
      ...writeOps,
      ...writeOps.map((cmd) => `${cmd} 2>/dev/null`),
      "echo x 2>/dev/null >~/.mira/config.yml",
      "echo x >/dev/null>~/.mira/config.yml",
      "echo x 2>&1>~/.mira/config.yml",
      "echo x &>~/.mira/config.yml",
      "cat ~/.mira/config.yml >/dev/null/../x",
      "cat ~/.mira/config.yml >/dev/nullx",
      "cat ~/.mira/config.yml >/dev/null$X",
      'cat ~/.mira/config.yml >/dev/null"/../x"',
      "cat ~/.mira/config.yml >/dev/null\\x",
      "cat ~/.mira/config.yml >/dev/null{,x}",
      "cat ~/.mira/config.yml >/dev/null`id`",
      "cat ~/.mira/config.yml >/dev/null\u00a0x",
      "cat ~/.mira/config.yml >$OUT",
      'cat ~/.mira/config.yml >"$OUT"',
      "cat ~/.mira/config.yml >&$FD",
      "cat ~/.mira/config.yml >&1x",
    ];
    for (const command of commands) {
      expect(matchPrivacyLoosen({ toolName: "bash", input: { command } }).gated, command).toBe(true);
    }
  });

  it("exempts deleting the session's own bound non-protected remote feature branch", () => {
    const ownBranch = "issue-github-acme/demo#3391";
    const ownBranch2 = "feat/own-cleanup";
    const roots = [repo, siblingWorktree];
    const gate = (
      command: string,
      opts?: {
        readonly cwd?: string;
        readonly allowedWriteRoots?: readonly string[];
        readonly sessionBranches?: readonly string[];
      },
    ) =>
      matchHardGate({
        toolName: "bash",
        cwd: opts?.cwd ?? siblingWorktree,
        allowedWriteRoots: opts?.allowedWriteRoots ?? roots,
        sessionBranches: opts?.sessionBranches ?? [ownBranch, ownBranch2],
        input: { command },
      });

    // Positive forms: unambiguous remote deletes of own non-protected branches on origin
    const allowedCommands = [
      `git push origin --delete ${ownBranch}`,
      `git push origin -d ${ownBranch}`,
      `git push --delete origin ${ownBranch}`,
      `git push -d origin ${ownBranch}`,
      `git push origin :${ownBranch}`,
      `git push origin --delete refs/heads/${ownBranch}`,
      `git push origin :refs/heads/${ownBranch}`,
      `git push origin --delete "${ownBranch}"`,
      `git push origin --delete '${ownBranch}'`,
      `git push origin ":${ownBranch}"`,
      `git push origin ':${ownBranch}'`,
      `git push origin --delete ${ownBranch} ${ownBranch2}`,
      `git push origin :${ownBranch} :${ownBranch2}`,
      `git push origin --delete ${ownBranch} # cleanup after merge`,
      `git --no-pager -c color.ui=false push --no-verify -q origin --delete ${ownBranch} 2>&1`,
      `git push --delete origin -- ${ownBranch}`,
      `git -C "${siblingWorktree}" push origin --delete ${ownBranch}`,
      `git -C "${repo}" push origin --delete ${ownBranch}`,
      `cd "${repo}" && git push origin --delete ${ownBranch}`,
      `cd "${siblingWorktree}" && git push origin --delete ${ownBranch}`,
      `sh -c 'git push origin --delete ${ownBranch}'`,
      // Feature-branch force push keeps existing non-gated behavior
      "git push --force origin feature-x",
    ];
    for (const command of allowedCommands) {
      expect(gate(command).gated, command).toBe(false);
    }

    // Evaluator in auto and away modes also allows own-branch remote delete
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        cwd: siblingWorktree,
        allowedWriteRoots: roots,
        sessionBranches: [ownBranch],
        toolName: "bash",
        toolClass: "exec",
        input: { command: `git push origin --delete "${ownBranch}"` },
      }),
    ).toBe(false);
    expect(
      requiresApprovalForToolClass({
        mode: "auto",
        away: true,
        cwd: siblingWorktree,
        allowedWriteRoots: roots,
        sessionBranches: [ownBranch],
        toolName: "bash",
        toolClass: "exec",
        input: { command: `git push origin :${ownBranch}` },
      }),
    ).toBe(false);

    // Absent or empty sessionBranches keeps every remote delete gated
    expect(
      matchHardGate({
        toolName: "bash",
        cwd: siblingWorktree,
        allowedWriteRoots: roots,
        input: { command: `git push origin --delete ${ownBranch}` },
      }).category,
    ).toBe("protected-branch");
    expect(gate(`git push origin --delete ${ownBranch}`, { sessionBranches: [] }).category).toBe(
      "protected-branch",
    );

    // Compound commands: exempted delete still continues to check subsequent segments
    expect(gate(`git push origin --delete ${ownBranch} && npm publish`).category).toBe(
      "publish-release-deploy",
    );
    expect(gate(`sh -c 'git push origin --delete ${ownBranch} && npm publish'`).category).toBe(
      "publish-release-deploy",
    );
    expect(gate(`git push origin --delete ${ownBranch} # rm -rf /etc/demo`).category).toBe(
      "outside-delete",
    );
  });

  it("still gates protected, default, foreign, forced, mixed, expanded, or cross-repo remote deletes", () => {
    const ownBranch = "feat/own-branch";
    const roots = [repo, siblingWorktree];

    // Create a second independent repo (for cross-repo -C / cd checks) and a repo with custom default branch `trunk`
    const otherRepo = path.join(tmpBase, "other-repo");
    fs.mkdirSync(otherRepo, { recursive: true });
    execFileSync("git", ["-C", otherRepo, "init", "-q", "-b", "main"], { stdio: "ignore" });

    const customDefaultRepo = path.join(tmpBase, "custom-default-repo");
    fs.mkdirSync(customDefaultRepo, { recursive: true });
    execFileSync("git", ["-C", customDefaultRepo, "init", "-q", "-b", "trunk"], { stdio: "ignore" });
    execFileSync(
      "git",
      ["-C", customDefaultRepo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", customDefaultRepo, "update-ref", "refs/remotes/origin/trunk", "HEAD"],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", customDefaultRepo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"],
      { stdio: "ignore" },
    );

    // Repository default branch (`trunk`) stays protected even if bound to the session
    expect(
      matchHardGate({
        toolName: "bash",
        cwd: customDefaultRepo,
        allowedWriteRoots: [customDefaultRepo],
        sessionBranches: ["trunk"],
        input: { command: "git push origin --delete trunk" },
      }).category,
    ).toBe("protected-branch");

    const gate = (command: string, sessionBranches: readonly string[] = [ownBranch]) =>
      matchHardGate({
        toolName: "bash",
        cwd: siblingWorktree,
        allowedWriteRoots: roots,
        sessionBranches,
        input: { command },
      });

    // Static protected branches stay gated even if somehow bound as sessionBranches
    for (const protectedName of [
      "main",
      "master",
      "dev",
      "develop",
      "prod",
      "production",
      "release/v1.0",
    ]) {
      expect(
        gate(`git push origin --delete ${protectedName}`, [protectedName]).category,
        protectedName,
      ).toBe("protected-branch");
      expect(
        gate(`git push origin :${protectedName}`, [protectedName]).category,
        `:${protectedName}`,
      ).toBe("protected-branch");
    }

    const gatedCommands = [
      // Quoted protected branch deletes and force refspecs
      'git push origin ":main"',
      "git push origin ':main'",
      'git push origin "+main"',
      // Non-own branches and case mismatch
      "git push origin --delete other-branch",
      "git push origin --delete FEAT/OWN-BRANCH",
      // Mixed branch lists & mixed refspecs
      `git push origin --delete ${ownBranch} other-branch`,
      `git push origin :${ownBranch} :other-branch`,
      `git push origin :${ownBranch} HEAD:other-branch`,
      `git push origin :${ownBranch} other-branch`,
      // Non-origin remotes and URLs
      `git push upstream --delete ${ownBranch}`,
      `git push https://github.com/acme/repo.git --delete ${ownBranch}`,
      // Delete combined with any force flag or +ref
      `git push -f origin --delete ${ownBranch}`,
      `git push --force origin --delete ${ownBranch}`,
      `git push --force-with-lease origin :${ownBranch}`,
      `git push --force-with-lease=${ownBranch} origin --delete ${ownBranch}`,
      `git push --force-if-includes origin --delete ${ownBranch}`,
      `git push -fd origin ${ownBranch}`,
      `git push -df origin ${ownBranch}`,
      `git push origin +:${ownBranch}`,
      `git push origin --delete +${ownBranch}`,
      // Unresolved variables, command substitution, globs
      "git push origin --delete $BRANCH",
      'git push origin --delete "$BRANCH"',
      `git push origin --delete $(echo ${ownBranch})`,
      `git push origin --delete \`echo ${ownBranch}\``,
      "git push origin --delete feat/*",
      "git push origin --delete feat/own-branc?",
      // Non-heads refs & extra flags
      `git push origin --delete refs/tags/${ownBranch}`,
      `git push --prune origin --delete ${ownBranch}`,
      `git push --mirror origin --delete ${ownBranch}`,
      // Cross-repo -C, --git-dir, --work-tree, GIT_DIR, and cd
      `git -C "${otherRepo}" push origin --delete ${ownBranch}`,
      `git --git-dir="${otherRepo}/.git" push origin --delete ${ownBranch}`,
      `git --work-tree="${otherRepo}" push origin --delete ${ownBranch}`,
      `GIT_DIR="${otherRepo}/.git" git push origin --delete ${ownBranch}`,
      `cd "${otherRepo}" && git push origin --delete ${ownBranch}`,
      `cd $OTHER_DIR && git push origin --delete ${ownBranch}`,
      `cd - && git push origin --delete ${ownBranch}`,
      `cd "${otherRepo}" && sh -c 'git push origin --delete ${ownBranch}'`,
    ];

    for (const command of gatedCommands) {
      expect(gate(command).category, command).toBe("protected-branch");
    }
  });

  it("gates outer-level git push with prefixes and unrelated command substitutions while keeping sh -c evaluation accurate", () => {
    const ownBranch = "feat/own-branch";
    const roots = [repo, siblingWorktree];
    const gate = (command: string) =>
      matchHardGate({
        toolName: "bash",
        cwd: siblingWorktree,
        allowedWriteRoots: roots,
        sessionBranches: [ownBranch],
        input: { command },
      });

    // Embedded `sh -c`: own branch exempt, other/protected still gated
    expect(gate(`sh -c 'git push origin --delete ${ownBranch}'`).gated).toBe(false);
    expect(gate("sh -c 'git push origin --delete other-branch'").category).toBe(
      "protected-branch",
    );
    expect(gate("sh -c 'git push --force origin main'").category).toBe(
      "protected-branch",
    );

    // Outer-level git push with control-flow / wrapper prefixes and unrelated substitutions
    const outerPrefixedGated = [
      'if git push --force origin main -o "$(date)"; then echo ok; fi',
      '! git push --force origin main -o "$(date)"',
      'xargs git push --force origin main -o "$(date)"',
      '(git push origin --delete main -o "$(date)")',
      'if git push origin --delete other-branch -o "$(date)"; then echo ok; fi',
      'timeout 30 git push --force origin main -o "$(date)"',
      'time git push --force origin main -o "$(date)"',
      'nice git push --force origin main -o "$(date)"',
      "if git push --force origin main -o `date`; then echo ok; fi",
      "! git push --force origin main -o `date`",
      "xargs git push --force origin main -o `date`",
      "(git push origin --delete main -o `date`)",
      "timeout 30 git push --force origin main -o `date`",
      "time git push --force origin main -o `date`",
      "nice git push --force origin main -o `date`",
      "sh -c 'echo ok' $(git push --force origin main)",
      'sh -c \'echo ok\' "$(git push origin --delete main)"',
    ];

    const failures: string[] = [];
    for (const command of outerPrefixedGated) {
      if (gate(command).category !== "protected-branch") {
        failures.push(command);
      }
    }
    expect(failures).toEqual([]);
  });
});
