import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel, type Kernel } from "@mira/kernel";
import {
  CHANGE_CHECK_CONTRIBUTION_POINT,
  type ChangeCheck,
  type ChangeSubject,
} from "@mira/ui-api";
import {
  ChangeGateService,
  parseChangeGatePolicyPatch,
  scanSqlPatch,
} from "../src/change-gate-service.ts";
import { LayeredConfigService } from "../src/config/layered-config-service.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerChangeGateRpcCommands } from "../src/rpc/change-gate-rpc.ts";
import { RpcParamError, type RpcContext } from "../src/rpc/types.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function baseSubject(overrides: Partial<ChangeSubject> = {}): ChangeSubject {
  return {
    key: "github:acme/demo#101",
    revision: "sha_11111111",
    cwd: "/tmp/demo-repo",
    title: "Fix typo in README",
    description: "Small copy fix.",
    files: [{ path: "docs/guide.md", additions: 2, deletions: 1 }],
    diff: "--- a/docs/guide.md\n+++ b/docs/guide.md\n-old\n+new\n",
    labels: ["bug"],
    ...overrides,
  };
}

function layeredGate(): {
  gate: ChangeGateService;
  layered: LayeredConfigService;
  kernel: Kernel;
  home: string;
} {
  const home = mkTempDir("mira-cg-home-");
  const layered = new LayeredConfigService({
    globalConfigPath: path.join(home, "config.yml"),
    miraHomeDir: home,
  });
  const kernel = createKernel();
  kernel.services.register("config.layered", layered);
  return { gate: new ChangeGateService(kernel), layered, kernel, home };
}

function failedSources(verdict: { findings: readonly { source: string; passed: boolean }[] }): string[] {
  return verdict.findings.filter((f) => !f.passed).map((f) => f.source);
}

describe("ChangeGateService (deterministic high-risk only)", () => {
  it("allows a large ordinary change with no CI information (no size, CI or model hurdles)", async () => {
    const gate = new ChangeGateService(createKernel());
    const files = Array.from({ length: 40 }, (_, i) => ({
      path: `src/feature/module-${i}.ts`,
      additions: 30,
      deletions: 5,
    }));
    const verdict = await gate.evaluate(
      baseSubject({ title: "Big refactor", files, labels: [] }),
    );
    expect(files.reduce((n, f) => n + f.additions + f.deletions, 0)).toBeGreaterThan(500);
    expect(verdict.allowed).toBe(true);
    expect(failedSources(verdict)).toEqual([]);
  });

  it("flags .env, deploy/CI/auth paths and blocking labels as high-risk", async () => {
    const gate = new ChangeGateService(createKernel());

    for (const [i, filePath] of [
      ".env",
      "config/.env.production",
      ".github/workflows/release.yml",
      "deploy/k8s/app.yaml",
      "src/auth/session.ts",
    ].entries()) {
      const verdict = await gate.evaluate(
        baseSubject({
          revision: `sha_path_${i}`,
          files: [{ path: filePath, additions: 1, deletions: 0 }],
        }),
      );
      expect(verdict.allowed, filePath).toBe(false);
      expect(failedSources(verdict)).toEqual(["rule:blockedPaths"]);
    }

    const labelled = await gate.evaluate(
      baseSubject({ revision: "sha_label", labels: ["待人工验证"] }),
    );
    expect(labelled.allowed).toBe(false);
    expect(failedSources(labelled)).toEqual(["rule:blockedLabels"]);

    // Dependency manifests are no longer high-risk by default.
    const deps = await gate.evaluate(
      baseSubject({
        revision: "sha_deps",
        files: [
          { path: "package.json", additions: 1, deletions: 1 },
          { path: "bun.lock", additions: 20, deletions: 3 },
        ],
      }),
    );
    expect(deps.allowed).toBe(true);
  });

  it("sqlScan flags destructive SQL and unreadable migrations; allows additive migrations and test fixtures", async () => {
    const gate = new ChangeGateService(createKernel());

    const drop = await gate.evaluate(
      baseSubject({
        revision: "sha_drop",
        files: [
          {
            path: "db/migrations/001_drop.sql",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+DROP TABLE legacy_orders;\n",
          },
        ],
      }),
    );
    expect(drop.allowed).toBe(false);
    expect(failedSources(drop)).toEqual(["rule:sqlScan"]);

    const deleteNoWhere = await gate.evaluate(
      baseSubject({
        revision: "sha_delete",
        files: [
          {
            path: "migrations/002_cleanup.sql",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+DELETE FROM sessions;\n",
          },
        ],
      }),
    );
    expect(failedSources(deleteNoWhere)).toEqual(["rule:sqlScan"]);

    expect(scanSqlPatch("+UPDATE users SET active = 0;\n")).toHaveLength(1);
    expect(scanSqlPatch("+TRUNCATE TABLE audit_logs;\n")).toContain("TRUNCATE");
    expect(scanSqlPatch("+DROP PROCEDURE IF EXISTS backfill_x;\n")).toEqual([]);
    expect(scanSqlPatch("+DROP VIEW v; DROP TABLE t;\n")).toContain("DROP");
    expect(scanSqlPatch("+ALTER TABLE users MODIFY COLUMN name VARCHAR(32);\n")).toContain(
      "ALTER (MODIFY/CHANGE/RENAME/DROP)",
    );

    const missingPatch = await gate.evaluate(
      baseSubject({
        revision: "sha_missing",
        files: [{ path: "db/migrate/003_no_patch.sql", additions: 10, deletions: 0 }],
      }),
    );
    expect(failedSources(missingPatch)).toEqual(["rule:sqlScan"]);

    const additive = await gate.evaluate(
      baseSubject({
        revision: "sha_additive",
        files: [
          {
            path: "db/migrations/004_add_feature.sql",
            additions: 3,
            deletions: 0,
            patch: [
              "@@ -0,0 +1,3 @@",
              "+CREATE TABLE feature_flags (id INT PRIMARY KEY, name VARCHAR(64));",
              "+ALTER TABLE users ADD COLUMN type VARCHAR(32);",
              "+UPDATE feature_flags SET name = 'beta_v2' WHERE id = 1;",
            ].join("\n"),
          },
        ],
      }),
    );
    expect(additive.allowed).toBe(true);
    expect(additive.findings.some((f) => f.source === "rule:sqlScan" && f.passed)).toBe(true);

    const fixtures = await gate.evaluate(
      baseSubject({
        revision: "sha_fixture",
        files: [
          {
            path: "src/test/resources/reset_fixture.sql",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+DROP TABLE test_tmp;\n",
          },
          { path: "tests/fixtures/seed.sql", additions: 5, deletions: 0 },
        ],
      }),
    );
    expect(fixtures.allowed).toBe(true);
    expect(fixtures.findings.some((f) => f.source === "rule:sqlScan")).toBe(false);
  });

  it("flags a change when an extension check fails or throws", async () => {
    const kernel = createKernel();
    const failing: ChangeCheck = {
      id: "migration-order",
      evaluate: async () => ({ source: "check:migration-order", passed: false, reason: "out of order" }),
    };
    const throwing: ChangeCheck = {
      id: "boom",
      evaluate: async () => {
        throw new Error("exploded");
      },
    };
    kernel.contributions.add(CHANGE_CHECK_CONTRIBUTION_POINT, failing, "test");
    kernel.contributions.add(CHANGE_CHECK_CONTRIBUTION_POINT, throwing, "test");
    const verdict = await new ChangeGateService(kernel).evaluate(baseSubject());
    expect(verdict.allowed).toBe(false);
    expect(failedSources(verdict)).toEqual(["check:migration-order", "check:boom"]);
  });

  it("parses policy patches field by field, layers project over global, and drops a cached verdict when policy changes", async () => {
    const warnings: string[] = [];
    const parsed = parseChangeGatePolicyPatch(
      { mode: "enforce", maxLines: 300, blockedLabels: ["manual", "", 123], sqlScan: "yes" },
      (w) => warnings.push(w),
    );
    expect(parsed).toEqual({ blockedLabels: ["manual"] });
    expect(warnings.length).toBeGreaterThanOrEqual(4);

    const { gate, home } = layeredGate();
    const repoDir = mkTempDir("mira-cg-repo-");
    gate.setPolicy({ blockedLabels: ["hold"] }, { scope: "global" });
    gate.setPolicy({ sqlScan: false }, { cwd: repoDir, scope: "project" });
    expect(gate.getPolicy().policy.sqlScan).toBe(true);
    const projectPolicy = gate.getPolicy(repoDir).policy;
    expect(projectPolicy.sqlScan).toBe(false);
    expect(projectPolicy.blockedLabels).toEqual(["hold"]);

    const subject = baseSubject({ cwd: home, labels: ["hold"] });
    expect((await gate.evaluate(subject)).allowed).toBe(false);
    expect(await gate.get(subject.key, subject.revision)).toBeDefined();
    gate.setPolicy({ blockedLabels: [] }, { scope: "global" });
    expect(await gate.get(subject.key, subject.revision)).toBeUndefined();
    expect((await gate.evaluate(subject)).allowed).toBe(true);

    const stats = await gate.stats({ cwd: home });
    expect(stats).toEqual({
      total: 2,
      allowedCount: 1,
      blockedCount: 1,
      blockReasons: { "rule:blockedLabels": 1 },
    });
  });

  it("RPC policy.set writes the active layer, accepts the three rule flags and rejects relative cwd", () => {
    const { gate, layered, kernel } = layeredGate();
    const repoDir = mkTempDir("mira-cg-layer-repo-");
    layered.set("changeGate.sqlScan", true, { cwd: repoDir, scope: "local" });

    const commands = new CoreCommandRegistry(kernel);
    registerChangeGateRpcCommands({ commands, changeGate: gate } as unknown as RpcContext);
    const setCmd = commands.get("change.gate.policy.set")!;
    expect(() => setCmd.handler({ cwd: ".", sqlScan: "false" })).toThrow(RpcParamError);
    expect(() => commands.get("change.gate.policy.get")!.handler({ cwd: "./sub" })).toThrow(
      RpcParamError,
    );
    expect(commands.get("change.gate.outcome")).toBeUndefined();
    expect(commands.get("change.gate.graduation")).toBeUndefined();

    const res = setCmd.handler({
      cwd: repoDir,
      sqlScan: "false",
      blockedPaths: "**/secrets/**,.env*",
      blockedLabels: '["待人工验证","hold"]',
    }) as { ok: boolean; scope: string; policy: { sqlScan: boolean; blockedPaths: string[]; blockedLabels: string[] } };
    expect(res.ok).toBe(true);
    expect(res.scope).toBe("local");
    expect(res.policy.sqlScan).toBe(false);
    expect(res.policy.blockedPaths).toEqual(["**/secrets/**", ".env*"]);
    expect(res.policy.blockedLabels).toEqual(["待人工验证", "hold"]);
    expect(layered.explain("changeGate.blockedPaths", { cwd: repoDir }).source).toBe("local");

    const explicit = gate.setPolicy({ sqlScan: true }, { cwd: repoDir, scope: "project" });
    expect(explicit.policy.sqlScan).toBe(false);
    expect(explicit.warnings.some((w) => w.includes("local"))).toBe(true);
  });

  it("matches brace-expanded blockedPaths via unified path-glob", async () => {
    const { gate } = layeredGate();
    gate.setPolicy(
      {
        sqlScan: false,
        blockedPaths: [
          "/**/*{Order,Payment,Auth}*.java",
          "deploy/{prod,staging}/**",
        ],
      },
      { scope: "global" },
    );

    const blockedJava = await gate.evaluate(
      baseSubject({
        key: "github:acme/demo#642-1",
        files: [
          {
            path: "services/order/src/main/java/OrderSettlementService.java",
            additions: 10,
            deletions: 2,
          },
        ],
      }),
    );
    expect(blockedJava.allowed).toBe(false);
    expect(failedSources(blockedJava)).toEqual(["rule:blockedPaths"]);

    const blockedDeploy = await gate.evaluate(
      baseSubject({
        key: "github:acme/demo#642-2",
        files: [{ path: "deploy/staging/values.yaml", additions: 3, deletions: 0 }],
      }),
    );
    expect(blockedDeploy.allowed).toBe(false);

    const allowedCatalog = await gate.evaluate(
      baseSubject({
        key: "github:acme/demo#642-3",
        files: [
          {
            path: "services/catalog/src/main/java/ProductQueryService.java",
            additions: 5,
            deletions: 1,
          },
          { path: "deploy/dev/values.yaml", additions: 1, deletions: 0 },
        ],
      }),
    );
    expect(allowedCatalog.allowed).toBe(true);
  });
});
