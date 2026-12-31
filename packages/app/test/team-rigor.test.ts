import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LayeredConfigService,
  compilePathGlob,
  computeRigor,
  evaluateMergeReadiness,
  hasPathGlobMagic,
  matchPathGlob,
  moduleOfPath,
} from "../src/index.ts";

describe("team-rigor", () => {
  it("classifies modules", () => {
    expect(moduleOfPath("packages/app/src/index.ts")).toBe("packages/app");
    expect(moduleOfPath("plugins/github-issues/src/index.ts")).toBe("plugins/github-issues");
    expect(moduleOfPath("apps/desktop/src/App.tsx")).toBe("apps/desktop");
    expect(moduleOfPath("adapters/store-sqlite/src/index.ts")).toBe("adapters/store-sqlite");
    expect(moduleOfPath("docs/architecture.md")).toBe("docs");
    expect(moduleOfPath("README.md")).toBe("(root)");
  });

  it("computes self / standard / strict deterministically across paths, labels, crossModules, destructive SQL, raise, and head-pinned override", () => {
    // Docs-only or no changes -> self
    expect(computeRigor({ files: [] }).level).toBe("self");
    expect(computeRigor({ files: ["README.md", "docs/guide.md"] }).level).toBe("self");

    // Ordinary code -> self by default, standard when configured
    expect(computeRigor({ files: ["packages/app/src/foo.ts"] }).level).toBe("self");
    expect(
      computeRigor({ files: ["packages/app/src/foo.ts"], config: { default: "standard" } }).level,
    ).toBe("standard");

    // Strict path match -> strict
    const authRes = computeRigor({
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
    });
    expect(authRes.level).toBe("strict");
    expect(authRes.triggers.length).toBeGreaterThan(0);

    // Risk label -> strict
    const labelRes = computeRigor({
      files: ["packages/app/src/foo.ts"],
      labels: ["风险:高"],
    });
    expect(labelRes.level).toBe("strict");

    // Cross-module threshold -> strict
    const crossRes = computeRigor({
      files: ["packages/app/src/a.ts", "plugins/github-issues/src/b.ts"],
      config: { strict: { crossModules: 2 } },
    });
    expect(crossRes.level).toBe("strict");

    // Destructive SQL -> always strict
    const sqlRes = computeRigor({
      files: ["docs/notes.md"],
      patch: "+ ALTER TABLE users DROP COLUMN secret;",
    });
    expect(sqlRes.level).toBe("strict");

    // Raise only goes up
    const raised = computeRigor({
      files: ["README.md"],
      raised: "strict",
    });
    expect(raised.level).toBe("strict");

    // Head-pinned override lowers only for matching headSha
    const overridden = computeRigor({
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      headSha: "abc1234",
      override: {
        to: "standard",
        headSha: "abc1234",
        reason: "trivial comment",
        approvedAt: Date.now(),
      },
    });
    expect(overridden.level).toBe("standard");
    expect(overridden.overrideApplied).toBe(true);

    // Different headSha invalidates override
    const invalidated = computeRigor({
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      headSha: "def5678",
      override: {
        to: "standard",
        headSha: "abc1234",
        reason: "trivial comment",
        approvedAt: Date.now(),
      },
    });
    expect(invalidated.level).toBe("strict");
    expect(invalidated.overrideApplied).toBe(false);
  });

  it("reports a version mismatch instead of a missing verdict when a recorded verdict targets another version", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const headTreeHash = "aaaaaaaa89abcdef0123456789abcdef01234567";
    const base = {
      headSha,
      headTreeHash,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
    };
    const stale = evaluateMergeReadiness({
      ...base,
      verdicts: [
        {
          agentId: "a1",
          agentName: "qa-1",
          role: "qa",
          verdict: {
            outcome: "pass",
            kind: "gate",
            treeHash: "bbbbbbbb89abcdef0123456789abcdef01234567",
            findings: [],
            role: "qa",
            at: 1,
          },
        },
      ],
    });
    expect(stale.ok).toBe(false);
    const gate = stale.missing.find((m) => m.kind === "gate")!;
    expect(gate.reason).toContain("version does not match");
    expect(gate.reason).toContain("outcome pass, bound to treeHash bbbbbbbb");
    expect(gate.reason).toContain("commit 01234567 (treeHash aaaaaaaa)");
    expect(stale.blockedReason).toContain(gate.reason);
    // The review kind has no recorded verdict at all, so it keeps the plain missing text.
    expect(stale.missing.find((m) => m.kind === "review")!.reason).toContain("缺少评审结论");

    const disabled = evaluateMergeReadiness({
      ...base,
      availableGateRoles: [],
      availableReviewRoles: [],
      verdicts: (["gate", "review"] as const).map((kind) => ({
        agentId: kind,
        agentName: kind,
        role: kind === "gate" ? "qa" : "reviewer",
        verdict: {
          outcome: "pass" as const,
          kind,
          commit: "fedcba9876543210fedcba9876543210fedcba98",
          findings: [],
          role: kind === "gate" ? "qa" : "reviewer",
          at: 1,
        },
      })),
    });
    expect(disabled.ok).toBe(false);
    expect(disabled.missing.map((m) => m.kind)).toEqual(["gate", "review"]);
    for (const item of disabled.missing) {
      expect(item.reason).toContain("version does not match");
      expect(item.reason).toContain("is disabled");
    }

    const none = evaluateMergeReadiness({ ...base, verdicts: [] });
    expect(none.missing.find((m) => m.kind === "gate")!.reason).toContain("缺少门禁结论");
  });

  it("lets a review verdict cover the gate only when no qa role is defined", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const review = {
      agentId: "a1",
      agentName: "rev-1",
      role: "reviewer",
      verdict: {
        outcome: "pass" as const,
        kind: "review" as const,
        commit: headSha,
        findings: [],
        role: "reviewer",
        vendor: "openai",
        at: 1,
      },
    };
    const base = {
      headSha,
      files: ["src/foo.ts"],
      availableGateRoles: [],
      availableReviewRoles: ["reviewer"],
    };
    for (const level of ["standard", "strict"] as const) {
      const config = { default: level };
      const noQa = { ...base, config, gateRoleDefined: false };
      expect(evaluateMergeReadiness({ ...noQa, verdicts: [review] }).ok).toBe(true);
      const missing = evaluateMergeReadiness({ ...noQa, verdicts: [] });
      expect(missing.missing).toHaveLength(1);
      expect(missing.missing[0]!.command).toContain("派发 reviewer");
      // A qa role that exists but is disabled still blocks.
      const disabled = evaluateMergeReadiness({ ...base, config, gateRoleDefined: true, verdicts: [review] });
      expect(disabled.missing.map((m) => m.kind)).toEqual(["gate"]);
    }
  });

  it("blocks merge when required verdicts are missing and passes when verdicts match current commit", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const missing = evaluateMergeReadiness({
      headSha,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      verdicts: [],
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
    });
    expect(missing.ok).toBe(false);
    expect(missing.level).toBe("strict");
    expect(missing.missing.map((m) => m.kind).sort()).toEqual(["gate", "review"]);
    expect(missing.blockedReason).toContain("reviewer");

    // Passing both gate + review verdicts bound to headSha -> ok
    const ready = evaluateMergeReadiness({
      headSha,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      verdicts: [
        {
          agentId: "a1",
          agentName: "qa-1",
          role: "qa",
          verdict: {
            outcome: "pass",
            kind: "gate",
            commit: headSha,
            findings: [],
            role: "qa",
            at: 1000,
          },
        },
        {
          agentId: "a2",
          agentName: "rev-1",
          role: "reviewer",
          verdict: {
            outcome: "pass",
            kind: "review",
            commit: headSha,
            findings: [],
            role: "reviewer",
            vendor: "openai",
            at: 2000,
          },
        },
      ],
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
      authorVendor: "anthropic",
    });
    expect(ready.ok).toBe(true);
    expect(ready.missing).toHaveLength(0);
  });

  it("reports doctor error when strict rigor is configured but all review roles are forbidden", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-rigor-doc-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-rigor-doc-repo-"));
    try {
      const cfg = new LayeredConfigService({
        homeDir,
        globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
      });
      cfg.set("team.rigor.strict.paths", ["src/auth/**"], { scope: "project", cwd: repoDir });
      cfg.set("team.guard.forbidRoles", ["reviewer", "security-reviewer"], {
        scope: "project",
        cwd: repoDir,
      });
      const report = cfg.doctor(repoDir);
      expect(report.ok).toBe(false);
      expect(
        report.issues.some((i) => i.key === "team.rigor.strict" && i.severity === "error"),
      ).toBe(true);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("compares review vendor against EVERY author and notes a same-vendor review without blocking (P1-2)", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const baseVerdicts = [
      {
        agentId: "qa1",
        agentName: "qa-1",
        role: "qa",
        verdict: {
          outcome: "pass" as const,
          kind: "gate" as const,
          commit: headSha,
          findings: [],
          role: "qa",
          at: 1000,
        },
      },
    ];

    // Authors used anthropic + google; a google review counts and is noted
    const sameAsOneAuthor = evaluateMergeReadiness({
      headSha,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      verdicts: [
        ...baseVerdicts,
        {
          agentId: "r1",
          agentName: "rev-google",
          role: "reviewer",
          verdict: {
            outcome: "pass",
            kind: "review",
            commit: headSha,
            findings: [],
            role: "reviewer",
            vendor: "google",
            at: 2000,
          },
        },
      ],
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
      authorVendors: ["anthropic", "google"],
    });
    expect(sameAsOneAuthor.ok).toBe(true);
    expect(sameAsOneAuthor.vendorCheckNote).toContain("同厂商");

    // A verdict whose vendor is unknown counts, and is not reported as same-vendor
    const unidentified = evaluateMergeReadiness({
      headSha,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      verdicts: [
        ...baseVerdicts,
        {
          agentId: "r0",
          agentName: "rev-group",
          role: "reviewer",
          verdict: {
            outcome: "pass",
            kind: "review",
            commit: headSha,
            findings: [],
            role: "reviewer",
            servedModel: "magpie/group/team-reviewer",
            at: 2000,
          },
        },
      ],
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
      authorVendors: ["anthropic"],
    });
    expect(unidentified.ok).toBe(true);
    expect(unidentified.vendorCheckNote).toContain("厂商未识别");
    expect(unidentified.vendorCheckNote).toContain("magpie/group/team-reviewer");
    expect(unidentified.vendorCheckNote).not.toContain("与作者同厂商");

    // An openai reviewer differs from both authors -> passes
    const distinctFromAll = evaluateMergeReadiness({
      headSha,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      verdicts: [
        ...baseVerdicts,
        {
          agentId: "r2",
          agentName: "rev-openai",
          role: "reviewer",
          verdict: {
            outcome: "pass",
            kind: "review",
            commit: headSha,
            findings: [],
            role: "reviewer",
            vendor: "openai",
            at: 3000,
          },
        },
      ],
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
      authorVendors: ["anthropic", "google"],
    });
    expect(distinctFromAll.ok).toBe(true);
    expect(distinctFromAll.vendorCheckNote).toBeUndefined();
  });

  it("supports brace expansion combined with **, *, ?, and leading / in strict.paths and unified path-glob", () => {
    const javaDomainPattern =
      "/**/*{Order,Cart,Payment,Checkout,Refund,Coupon,Auth,Security,Member,Customer,Account}*.java";
    const config = { strict: { paths: [javaDomainPattern] } };

    // Deep nested Java domain files escalate to strict
    expect(
      computeRigor({
        files: [
          "module-order/src/main/java/com/acme/order/service/OrderService.java",
        ],
        config,
      }).level,
    ).toBe("strict");
    expect(
      computeRigor({
        files: ["PaymentGatewayImpl.java"],
        config,
      }).level,
    ).toBe("strict");
    expect(
      computeRigor({
        files: ["./checkout-core/src/AuthTokenFilter.java"],
        config,
      }).level,
    ).toBe("strict");

    // Non-matching domain or extension must NOT escalate to strict
    expect(
      computeRigor({
        files: [
          "module-catalog/src/main/java/com/acme/catalog/ProductService.java",
        ],
        config: { ...config, default: "standard" },
      }).level,
    ).toBe("standard");
    expect(
      computeRigor({
        files: ["docs/OrderArchitecture.md"],
        config,
      }).level,
    ).toBe("self");

    // Nested braces, literal single-token braces, and segment/prefix modes
    expect(
      matchPathGlob(
        "src/core/payment/hooks/useCharge.tsx",
        "src/{billing,core/{auth,payment}}/**/*.{ts,tsx}",
      ),
    ).toBe(true);
    expect(
      matchPathGlob(
        "src/core/catalog/hooks/useItem.tsx",
        "src/{billing,core/{auth,payment}}/**/*.{ts,tsx}",
      ),
    ).toBe(false);
    expect(hasPathGlobMagic("app/routes/orders/{id}/route.ts")).toBe(false);
    expect(
      matchPathGlob(
        "app/routes/orders/{id}/route.ts",
        "app/routes/orders/{id}/route.ts",
      ),
    ).toBe(true);
    expect(
      matchPathGlob("packages/app/node_modules/pkg/index.js", "node_modules", {
        mode: "segment",
      }),
    ).toBe(true);
    expect(
      matchPathGlob("src/payment/stripe.ts", "src/{auth,payment}", {
        mode: "prefix",
      }),
    ).toBe(true);
    expect(compilePathGlob("src/{a,b}/*.ts")).toBe(
      compilePathGlob("src/{a,b}/*.ts"),
    );
  });

  it("surfaces conflicting commit SHAs and servedModels in evaluateMergeReadiness when review vendor collides", () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const readiness = evaluateMergeReadiness({
      headSha,
      files: ["src/auth/login.ts"],
      config: { strict: { paths: ["src/auth/**"] } },
      verdicts: [
        {
          agentId: "q1",
          agentName: "qa-1",
          role: "qa",
          verdict: {
            outcome: "pass",
            kind: "gate",
            commit: headSha,
            findings: [],
            role: "qa",
            vendor: "google",
            at: 1000,
          },
        },
        {
          agentId: "r1",
          agentName: "rev-claude",
          role: "reviewer",
          verdict: {
            outcome: "pass",
            kind: "review",
            commit: headSha,
            findings: [],
            role: "reviewer",
            vendor: "anthropic",
            at: 2000,
          },
        },
      ],
      availableGateRoles: ["qa"],
      availableReviewRoles: ["reviewer"],
      authorVendors: ["google", "anthropic"],
      authorAttributions: [
        {
          actor: "编码-1",
          role: "coder",
          commit: "a1b2c3d400000000000000000000000000000001",
          servedModel: "google/gemini-3.1-pro",
          vendor: "google",
        },
        {
          actor: "lead",
          role: "lead",
          commit: "e5f6a7b800000000000000000000000000000002",
          servedModel: "anthropic/claude-opus-5-5",
          vendor: "anthropic",
        },
      ],
    });
    expect(readiness.ok).toBe(true);
    expect(readiness.vendorCheckNote).toContain("commit a1b2c3d4");
    expect(readiness.vendorCheckNote).toContain("google/gemini-3.1-pro");
    expect(readiness.vendorCheckNote).toContain("commit e5f6a7b8");
    expect(readiness.vendorCheckNote).toContain("anthropic/claude-opus-5-5");
  });
});
