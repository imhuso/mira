import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIssueLocalProvider,
  parseIssueDocument,
  resolveLocalIssueLocation,
  serializeIssueDocument,
} from "../src/provider.ts";

const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function clock(start = "2026-12-17T08:00:00.000Z"): () => Date {
  let current = new Date(start).getTime();
  return () => {
    const date = new Date(current);
    current += 60_000;
    return date;
  };
}

function requireProvider(options: Parameters<typeof createIssueLocalProvider>[0]) {
  const provider = createIssueLocalProvider(options);
  const { create, update, comment, get, list, detect } = provider;
  if (!create || !update || !comment || !get || !list || !detect) {
    throw new Error("本地需求来源缺少必需方法");
  }
  return { provider, create, update, comment, get, list, detect };
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("issue-local provider", () => {
  it("stores, updates, comments and lists issues inside a git project", async () => {
    const repo = tempDir("mira-issue-repo-");
    fs.mkdirSync(path.join(repo, ".git"));
    const { create, update, comment, get, list, detect } = requireProvider({
      miraHomeDir: tempDir("mira-issue-home-"),
      now: clock(),
      defaultAuthor: "测试用户",
    });
    expect(await detect({ cwd: repo })).toBe(true);
    const scope = { cwd: repo };
    const first = await create(scope, {
      title: "第一个需求",
      body: "正文",
      labels: ["功能", "功能"],
    });
    expect(first.id).toBe("local:1");
    expect(first.ref).toEqual({ providerId: "local", key: "1" });
    expect(first.labels).toEqual(["功能"]);
    const second = await create(scope, { title: "第二个需求" });
    expect(second.ref.key).toBe("2");

    const updated = await update(scope, "1", {
      status: "in_progress",
      blockedBy: ["2"],
      parent: "2",
    });
    expect(updated.status).toBe("in_progress");
    expect(updated.blockedBy).toEqual(["local:2"]);
    expect(updated.parent).toBe("local:2");
    await comment(scope, "1", "进展正常");
    const detail = await get(scope, "1");
    expect(detail.body).toBe("正文");
    expect(detail.comments).toHaveLength(1);
    expect(detail.comments[0]).toMatchObject({ author: "测试用户", body: "进展正常" });

    const all = await list(scope);
    expect(all.map((issue) => issue.ref.key)).toEqual(["1", "2"]);
    const ready = await list(scope, { status: "ready" });
    expect(ready.map((issue) => issue.ref.key)).toEqual(["2"]);
    expect(fs.readdirSync(path.join(repo, ".mira", "issues"))).toHaveLength(2);
  });

  it("falls back to the mirahub directory outside git", async () => {
    const project = tempDir("mira-issue-plain-");
    const home = tempDir("mira-issue-home-");
    const { create, list, detect } = requireProvider({ miraHomeDir: home, now: clock() });
    expect(await detect({ cwd: project })).toBe(true);
    const scope = { cwd: project };
    const created = await create(scope, { title: "无仓库项目需求" });
    expect(created.ref.key).toBe("1");
    const location = resolveLocalIssueLocation(project, { miraHomeDir: home });
    expect(location.isGit).toBe(false);
    expect(location.issuesDir.startsWith(path.join(home, "projects"))).toBe(true);
    expect((await list(scope))[0]?.title).toBe("无仓库项目需求");
  });

  it("marks duplicate number files with distinct keys and conflict information", async () => {
    const repo = tempDir("mira-issue-dup-");
    fs.mkdirSync(path.join(repo, ".git"));
    const { create, list } = requireProvider({
      miraHomeDir: tempDir("mira-issue-home-"),
      now: clock(),
    });
    const scope = { cwd: repo };
    const first = await create(scope, { title: "A" });
    expect(first.ref.key).toBe("1");
    const issuesDir = path.join(repo, ".mira", "issues");
    const original = fs.readdirSync(issuesDir)[0];
    if (!original) {
      throw new Error("expected issue file");
    }
    fs.copyFileSync(path.join(issuesDir, original), path.join(issuesDir, "1-copy.md"));
    const issues = await list(scope);
    expect(issues).toHaveLength(2);
    expect(issues.every((issue) => Boolean(issue.conflict))).toBe(true);
    expect(new Set(issues.map((issue) => issue.ref.key)).size).toBe(2);
  });

  it("round-trips frontmatter documents", () => {
    const doc = parseIssueDocument(
      "---\nid: 3\ntitle: \"标题\"\nstatus: done\n---\n\n正文\n",
      1,
    );
    expect(doc.id).toBe(3);
    expect(doc.status).toBe("done");
    expect(parseIssueDocument(serializeIssueDocument(doc), 1).title).toBe("标题");
  });

  it("derives a stable completion identity that changes after reopen and re-complete", async () => {
    const repo = tempDir("mira-issue-complete-");
    fs.mkdirSync(path.join(repo, ".git"));
    // Frozen clock verifies completionKey changes even within the same millisecond.
    const frozen = () => new Date("2026-12-17T08:00:00.000Z");
    const { create, update, comment, get } = requireProvider({
      miraHomeDir: tempDir("mira-issue-home-"),
      now: frozen,
    });
    const scope = { cwd: repo };
    const created = await create(scope, { title: "A" });
    expect(created.completedAt).toBeUndefined();
    expect(created.completionKey).toBeUndefined();

    const done1 = await update(scope, created.ref.key, { status: "done" });
    expect(done1.closeReason).toBe("completed");
    expect(done1.completedAt).toBe("2026-12-17T08:00:00.000Z");
    expect(done1.completionKey).toBeTruthy();

    // Editing or commenting on a completed issue keeps the same completionKey.
    await update(scope, created.ref.key, { title: "A edited" });
    await comment(scope, created.ref.key, "note");
    const stillDone = await get(scope, created.ref.key);
    expect(stillDone.completionKey).toBe(done1.completionKey);

    // Reopening clears completion metadata.
    const reopened = await update(scope, created.ref.key, { status: "ready" });
    expect(reopened.completedAt).toBeUndefined();
    expect(reopened.closeReason).toBeUndefined();
    expect(reopened.completionKey).toBeUndefined();

    // Re-completing yields a distinct completionKey even at the exact same timestamp.
    const done2 = await update(scope, created.ref.key, { status: "done" });
    expect(done2.closeReason).toBe("completed");
    expect(done2.completionKey).toBeTruthy();
    expect(done2.completionKey).not.toBe(done1.completionKey);
  });

  it("derives a stable completion identity for hand-edited done files", async () => {
    const repo = tempDir("mira-issue-manual-done-");
    fs.mkdirSync(path.join(repo, ".git"));
    const issuesDir = path.join(repo, ".mira", "issues");
    fs.mkdirSync(issuesDir, { recursive: true });
    fs.writeFileSync(
      path.join(issuesDir, "1-manual.md"),
      "---\nid: 1\ntitle: \"Manual\"\nstatus: done\nupdatedAt: \"2026-12-17T09:00:00.000Z\"\n---\n",
      "utf8",
    );
    const { get } = requireProvider({ miraHomeDir: tempDir("mira-issue-home-") });
    const first = await get({ cwd: repo }, "1");
    const second = await get({ cwd: repo }, "1");
    expect(first.completionKey).toBeTruthy();
    expect(first.completionKey).toBe(second.completionKey);
    expect(first.completedAt).toBe("2026-12-17T09:00:00.000Z");
  });

  it("rejects path traversal projectId values in resolveLocalIssueLocation", () => {
    const nonGit = tempDir("mira-issue-nongit-");
    const home = tempDir("mira-issue-home-");
    for (const bad of ["..", ".", "../escape", "a/b", "a\\b"]) {
      expect(() =>
        resolveLocalIssueLocation(nonGit, { miraHomeDir: home, projectId: bad }),
      ).toThrow(/Invalid projectId/);
    }
    const dotPrefixed = resolveLocalIssueLocation(nonGit, {
      miraHomeDir: home,
      projectId: "..project",
    });
    expect(dotPrefixed.issuesDir).toBe(
      path.resolve(home, "projects", "..project", "issues"),
    );
  });

  it("blocks symlink escapes for projectId, issues dir, and issue files without blocking normal paths", async () => {
    const root = tempDir("mira-issue-symlink-");
    const nonGit = path.join(root, "plain-project");
    const home = path.join(root, "mira-home");
    const outside = path.join(root, "outside");
    const projectsBase = path.join(home, "projects");
    fs.mkdirSync(nonGit, { recursive: true });
    fs.mkdirSync(projectsBase, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // Normal project directory under tmpdir (which may sit behind /tmp or /var symlink).
    const normalIssues = path.join(projectsBase, "normal-project", "issues");
    fs.mkdirSync(normalIssues, { recursive: true });
    expect(
      resolveLocalIssueLocation(nonGit, { miraHomeDir: home, projectId: "normal-project" })
        .issuesDir,
    ).toBe(path.resolve(normalIssues));

    // Symlinked project directory pointing outside projectsBase.
    fs.symlinkSync(outside, path.join(projectsBase, "escaped-project"));
    expect(() =>
      resolveLocalIssueLocation(nonGit, { miraHomeDir: home, projectId: "escaped-project" }),
    ).toThrow(/Invalid projectId/);

    // Symlinked issues directory pointing outside the project directory.
    const linkedIssuesProject = path.join(projectsBase, "escaped-issues");
    fs.mkdirSync(linkedIssuesProject, { recursive: true });
    fs.symlinkSync(outside, path.join(linkedIssuesProject, "issues"));
    expect(() =>
      resolveLocalIssueLocation(nonGit, { miraHomeDir: home, projectId: "escaped-issues" }),
    ).toThrow(/Invalid projectId/);

    // Dangling chained symlink for issues directory pointing outside.
    const danglingProject = path.join(projectsBase, "dangling-project");
    fs.mkdirSync(danglingProject, { recursive: true });
    const hop = path.join(danglingProject, "hop");
    fs.symlinkSync(path.join(outside, "missing-dir"), hop);
    fs.symlinkSync(hop, path.join(danglingProject, "issues"));
    expect(() =>
      resolveLocalIssueLocation(nonGit, { miraHomeDir: home, projectId: "dangling-project" }),
    ).toThrow(/Invalid projectId/);

    // Symlinked issue file inside a git repo's issues directory escaping issuesDir.
    const repo = tempDir("mira-issue-file-symlink-");
    fs.mkdirSync(path.join(repo, ".git"));
    const repoIssuesDir = path.join(repo, ".mira", "issues");
    fs.mkdirSync(repoIssuesDir, { recursive: true });
    const secretFile = path.join(outside, "secret.md");
    fs.writeFileSync(secretFile, "---\nid: 1\ntitle: \"Secret\"\nstatus: ready\n---\n", "utf8");
    fs.symlinkSync(secretFile, path.join(repoIssuesDir, "1-secret.md"));
    const { list, get } = requireProvider({ miraHomeDir: home, now: clock() });
    expect(await list({ cwd: repo })).toEqual([]);
    await expect(get({ cwd: repo }, "1")).rejects.toThrow();
  });
});
