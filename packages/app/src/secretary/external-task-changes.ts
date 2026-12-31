import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { findSensitivePrFiles, scanDiffForSecrets } from "./external-intake-guard.ts";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_FILES = 50;
const MAX_DIFF_CHARS = 4_000;

/** What one external task changed, safe to quote to the channel that requested it. */
export interface ExternalTaskChanges {
  readonly files: readonly string[];
  /** Files left out of `files`, because they are sensitive or over the cap. */
  readonly omittedFiles: number;
  readonly diff?: string;
  readonly diffTruncated: boolean;
}

/**
 * Collects committed and uncommitted changes of a task directory since it left the project's HEAD.
 * Git runs in a temporary repository, so the task's own Git config (filters, hooks, fsmonitor)
 * is never used.
 */
export async function captureExternalTaskChanges(input: {
  readonly taskDir: string;
  readonly projectDir: string;
  readonly secretValues: readonly string[];
  readonly redact: (text: string) => Promise<string>;
}): Promise<ExternalTaskChanges> {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mira-task-changes-"));
  const repo = path.join(tmp, "repo");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_LITERAL_PATHSPECS: "1",
  };
  const git = async (cwd: string, args: readonly string[]): Promise<string> => {
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", ...args],
      { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: "utf8" },
    );
    return stdout;
  };
  try {
    await git(tmp, [
      "clone", "--quiet", "--shared", "--no-checkout", "--template=", "--", input.projectDir, repo,
    ]);
    await git(repo, [
      "fetch", "--quiet", "--no-tags", "--", input.taskDir, "HEAD:refs/mira/task",
    ]);
    const base = (await git(repo, ["merge-base", "HEAD", "refs/mira/task"])).trim();
    const onTask = [`--git-dir=${path.join(repo, ".git")}`, `--work-tree=${input.taskDir}`];
    await git(input.taskDir, [...onTask, "read-tree", base]);
    await git(input.taskDir, [...onTask, "add", "-A"]);
    const diffArgs = [
      ...onTask, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
    ];
    const changed = (await git(input.taskDir, [...diffArgs, "--name-only", "-z", base]))
      .split("\0")
      .filter(Boolean);
    const sensitive = new Set(findSensitivePrFiles(changed));
    const files = changed.filter((file) => !sensitive.has(file)).slice(0, MAX_FILES);
    const result = {
      files: await Promise.all(files.map((file) => input.redact(file))),
      omittedFiles: changed.length - files.length,
    };
    if (files.length === 0) return { ...result, diffTruncated: false };

    const patch = await git(input.taskDir, [...diffArgs, base, "--", ...files]);
    // The scanner reads added lines only; removed and context lines would be quoted as well.
    const lines = patch.split("\n");
    const everyLineAdded = [
      "diff --git a/changes b/changes",
      "--- a/changes",
      "+++ b/changes",
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line.slice(1)}`),
    ].join("\n");
    if (
      scanDiffForSecrets(patch, input.secretValues).length > 0 ||
      scanDiffForSecrets(everyLineAdded, input.secretValues).length > 0
    ) {
      return { ...result, diffTruncated: false };
    }
    const safe = await input.redact(patch);
    return {
      ...result,
      diff: safe.slice(0, MAX_DIFF_CHARS),
      diffTruncated: safe.length > MAX_DIFF_CHARS,
    };
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}
