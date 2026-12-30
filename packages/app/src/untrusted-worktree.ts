import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Lives in the worktree's private git directory, which its session cannot write to. */
const UNTRUSTED_MARKER = "mira-untrusted";

export type WorktreeLocation =
  | { readonly kind: "none" }
  /** A repository of its own, or a `.git` entry that is not a linked worktree. */
  | { readonly kind: "main"; readonly root: string }
  | {
      readonly kind: "linked";
      readonly root: string;
      readonly gitDir: string;
      readonly commonDir: string;
    };

/** Finds the checkout that contains `cwd` without running git. */
export function locateWorktree(cwd: string): WorktreeLocation {
  let root: string;
  try {
    root = fs.realpathSync(cwd);
  } catch {
    return { kind: "none" };
  }
  for (;;) {
    const entry = path.join(root, ".git");
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile()) return { kind: "main", root };
      try {
        const target = /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(entry, "utf8"))?.[1];
        if (!target) return { kind: "main", root };
        const gitDir = fs.realpathSync(path.resolve(root, target));
        const commonDir = fs.realpathSync(
          path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim()),
        );
        return path.dirname(gitDir) === path.join(commonDir, "worktrees")
          ? { kind: "linked", root, gitDir, commonDir }
          : { kind: "main", root };
      } catch {
        return { kind: "main", root };
      }
    }
    const parent = path.dirname(root);
    if (parent === root) return { kind: "none" };
    root = parent;
  }
}

/** Records that the files of this linked worktree are written by an untrusted session. */
export function markUntrustedWorktree(cwd: string): void {
  const location = locateWorktree(cwd);
  if (location.kind !== "linked") {
    throw new Error(`"${cwd}" is not a linked git worktree.`);
  }
  fs.writeFileSync(path.join(location.gitDir, UNTRUSTED_MARKER), "");
}

export function isUntrustedWorktree(cwd: string): boolean {
  const location = locateWorktree(cwd);
  return location.kind === "linked" && fs.existsSync(path.join(location.gitDir, UNTRUSTED_MARKER));
}

/**
 * Settings that keep git from running anything named by the files of a checkout: hooks and
 * fsmonitor, filters and diff drivers selected by `.gitattributes`, and bare repositories hidden
 * among the files.
 */
export function hardenedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const first = Number.parseInt(base.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const settings = [
    ["core.hooksPath", os.devNull],
    ["core.fsmonitor", "false"],
    ["safe.bareRepository", "explicit"],
  ] as const;
  const env: NodeJS.ProcessEnv = {
    ...base,
    GIT_CONFIG_COUNT: String(first + settings.length),
    // The empty tree, so no attributes are read from the checkout.
    GIT_ATTR_SOURCE: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  };
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${first + i}`] = key;
    env[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  return env;
}

/** The environment for git calls Core makes in `cwd`; `base` itself unless the worktree is marked. */
export function sessionGitEnv(
  cwd: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return isUntrustedWorktree(cwd) ? hardenedGitEnv(base) : base;
}

/** Why a repository must not be opened to an untrusted session. */
export type UntrustedRepoProblem = "credentials" | "program" | "gitVersion";

const PROGRAM_KEYS = /^(?:core\.sshcommand|gpg(?:\..+)?\.program|credential(?:\..+)?\.helper)$/;

function configProblem(listing: string): UntrustedRepoProblem | undefined {
  for (const entry of listing.split("\0")) {
    const split = entry.indexOf("\n");
    const key = (split < 0 ? entry : entry.slice(0, split)).toLowerCase();
    const value = split < 0 ? "" : entry.slice(split + 1);
    if (
      /https?:\/\/[^/\s@]+@/i.test(entry) ||
      key.endsWith(".extraheader") ||
      (key.startsWith("credential.") && /password\s*=/i.test(value))
    ) {
      return "credentials";
    }
    // Relative programs are looked up among the files the session writes.
    if (
      (key === "diff.external" && value) ||
      (PROGRAM_KEYS.test(key) && /(?:^|[\s!"'])[^\s/~$"'!-][^\s/"']*\//.test(value))
    ) {
      return "program";
    }
  }
  return undefined;
}

/**
 * The session can read the shared git directory, and Core runs git on its files, so the
 * repository's own config must hold no credentials and name no program inside the checkout.
 */
export async function findUntrustedRepoProblem(
  cwd: string,
): Promise<UntrustedRepoProblem | undefined> {
  const { stdout: version } = await execFileAsync("git", ["version"], { encoding: "utf8" });
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  // Older versions ignore GIT_ATTR_SOURCE.
  if (major < 2 || (major === 2 && minor < 41)) return "gitVersion";

  const { stdout: dirs } = await execFileAsync(
    "git",
    ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"],
    { encoding: "utf8" },
  );
  const [commonDir = "", gitDir = ""] = dirs.split("\n");
  for (const file of [path.join(commonDir, "config"), path.join(gitDir, "config.worktree")]) {
    if (!fs.existsSync(file)) continue;
    const { stdout } = await execFileAsync(
      "git",
      ["config", "--file", file, "--includes", "--list", "-z"],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    const problem = configProblem(stdout);
    if (problem) return problem;
  }
  return undefined;
}
