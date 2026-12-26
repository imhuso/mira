import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentVerdict } from "@mira/store-api";
import {
  fetchSharedVerdicts,
  publishSharedVerdict,
  publishSharedVerdictDetailed,
} from "../src/shared-verdicts.ts";
import { evaluateMergeReadiness } from "../src/team-rigor.ts";

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function setupClones(): { a: string; b: string; head: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-shared-verdicts-"));
  const origin = path.join(root, "origin.git");
  sh(root, "init", "--bare", "-q", origin);
  const a = path.join(root, "a");
  sh(root, "clone", "-q", origin, a);
  sh(a, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  sh(a, "push", "-q", "origin", "HEAD:main");
  const b = path.join(root, "b");
  sh(root, "clone", "-q", origin, b);
  for (const clone of [a, b]) {
    sh(clone, "config", "user.name", "t");
    sh(clone, "config", "user.email", "t@t");
  }
  return { a, b, head: sh(a, "rev-parse", "HEAD") };
}

const gateFor = (commit: string, vendor = "openai"): AgentVerdict => ({
  outcome: "pass",
  kind: "gate",
  commit,
  findings: [],
  role: "qa",
  vendor,
  servedModel: "gpt-5",
  at: Date.UTC(2026, 11, 14),
});

describe("shared verdict refs", () => {
  test("a verdict published from one clone satisfies merge readiness in another", async () => {
    const { a, b, head } = setupClones();
    const ref = await publishSharedVerdict(a, gateFor(head), { id: "qa-1", name: "测试-1", tool: "omp" });
    expect(ref).toBe(`refs/verdicts/${head}/gate-qa-1`);

    const fetched = await fetchSharedVerdicts(b, [head, undefined]);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]?.verdict).toMatchObject({ kind: "gate", outcome: "pass", commit: head, vendor: "openai" });

    const readiness = evaluateMergeReadiness({
      headSha: head,
      files: ["packages/app/src/x.ts"],
      verdicts: fetched,
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
    });
    expect(readiness.ok).toBe(true);
  });

  test("the same verdict slot cannot be overwritten by a second writer", async () => {
    const { a, b, head } = setupClones();
    expect(await publishSharedVerdict(a, gateFor(head), { id: "qa-1", name: "q", tool: "mira" })).toBeDefined();
    const second = await publishSharedVerdict(b, { ...gateFor(head), outcome: "fail" }, { id: "qa-1", name: "q", tool: "omp" });
    expect(second).toBeUndefined();
    const fetched = await fetchSharedVerdicts(a, [head]);
    expect(fetched.map((c) => c.verdict.outcome)).toEqual(["pass"]);
  });

  test("a re-yield publishes under its own slot instead of colliding with the first ref", async () => {
    const { a, b, head } = setupClones();
    const first = await publishSharedVerdict(a, gateFor(head), { id: "qa-1", name: "q", tool: "mira" });
    expect(first).toBe(`refs/verdicts/${head}/gate-qa-1`);
    const second = await publishSharedVerdict(
      a,
      { ...gateFor(head), outcome: "pass", at: Date.UTC(2026, 11, 15) },
      { id: "qa-1", slot: "qa-1-r2", name: "q", tool: "mira" },
    );
    expect(second).toBe(`refs/verdicts/${head}/gate-qa-1-r2`);
    const fetched = await fetchSharedVerdicts(b, [head]);
    expect(fetched).toHaveLength(2);
  });

  test("publishSharedVerdictDetailed distinguishes expected skips from push failures", async () => {
    const localOnly = fs.mkdtempSync(path.join(os.tmpdir(), "mira-shared-no-origin-"));
    try {
      sh(localOnly, "init", "-q");
      sh(localOnly, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
      const head = sh(localOnly, "rev-parse", "HEAD");
      const noOrigin = await publishSharedVerdictDetailed(localOnly, gateFor(head), {
        id: "qa-1",
        name: "q",
        tool: "mira",
      });
      expect(noOrigin).toEqual({ status: "skipped", reason: "no_origin" });

      const noTarget = await publishSharedVerdictDetailed(
        localOnly,
        { outcome: "pass", kind: "gate", findings: [], role: "qa", at: Date.now() },
        { id: "qa-1", name: "q", tool: "mira" },
      );
      expect(noTarget).toEqual({ status: "skipped", reason: "no_target" });
    } finally {
      fs.rmSync(localOnly, { recursive: true, force: true });
    }
  });

  test("verdicts for another commit are not returned", async () => {
    const { a, b, head } = setupClones();
    await publishSharedVerdict(a, gateFor(head), { id: "qa-1", name: "q", tool: "omp" });
    expect(await fetchSharedVerdicts(b, ["0".repeat(40)])).toEqual([]);
  });
});
