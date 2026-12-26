import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SqliteUnattendedStore persistence", () => {
  it("persists unattended state and ledger entries across store restarts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-unattended-"));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, "state.sqlite");

    const store1 = createSqliteStore({ filename: dbPath });
    await store1.unattended.upsertState({
      scope: "all",
      batchId: "batch_night_1",
      repoRoot: "/repo/a",
      on: true,
      note: "night run",
      alert: "approval_needed",
      startedAt: 1000,
      autoContinueCount: 3,
      noToolTurns: 0,
      updatedAt: 2000,
    });
    await store1.unattended.insertLedger({
      id: "ul_dec_1",
      batchId: "batch_night_1",
      repoRoot: "/repo/a",
      sessionId: "s1",
      kind: "decision",
      summary: "分页策略 → 游标分页",
      topic: "分页策略",
      choice: "游标分页",
      basis: "项目既有 API 先例",
      source: "lead",
      resolved: true,
      createdAt: 1400,
    });
    await store1.unattended.insertLedger({
      id: "ul_1",
      code: "B1",
      batchId: "batch_night_1",
      repoRoot: "/repo/a",
      sessionId: "s1",
      kind: "blocker",
      summary: "发布环境：是否直接写入预发库",
      point: "迁移脚本执行",
      question: "是否直接写入预发数据库？",
      options: [
        { label: "仅本地验证", consequence: "不影响共享预发环境" },
        { label: "执行预发迁移", consequence: "会修改共享预发库表结构" },
      ],
      recommend: "仅本地验证（可回退且不动共享环境）",
      resume: "执行 packages/db 迁移脚本并补齐集成测试",
      scene: "branch feat/db-mig @ a1b2c3d",
      issue: "acme/app#42",
      source: "lead",
      resolved: false,
      createdAt: 1500,
    });
    await store1.close();

    const store2 = createSqliteStore({ filename: dbPath });
    const st = await store2.unattended.getState("all");
    expect(st?.on).toBe(true);
    expect(st?.batchId).toBe("batch_night_1");
    expect(st?.alert).toBe("approval_needed");
    expect(st?.autoContinueCount).toBe(3);

    const openBlockers = await store2.unattended.listLedger({
      repoRoot: "/repo/a",
      batchId: "batch_night_1",
      kind: "blocker",
    });
    expect(openBlockers.length).toBe(1);
    expect(openBlockers[0]!.code).toBe("B1");
    expect(openBlockers[0]!.question).toBe("是否直接写入预发数据库？");
    expect(openBlockers[0]!.options?.length).toBe(2);
    expect(openBlockers[0]!.resume).toContain("packages/db");
    expect(openBlockers[0]!.issue).toBe("acme/app#42");

    const decisions = await store2.unattended.listLedger({
      repoRoot: "/repo/a",
      kind: "decision",
      includeResolved: true,
    });
    expect(decisions.length).toBe(1);
    expect(decisions[0]!.topic).toBe("分页策略");
    expect(decisions[0]!.choice).toBe("游标分页");

    const resolved = await store2.unattended.resolveLedger(
      "ul_1",
      "按推荐方案执行",
      3000,
      "仅本地验证",
    );
    expect(resolved).toBe(true);
    const resolvedEntry = await store2.unattended.getLedger("ul_1");
    expect(resolvedEntry?.resolvedChoice).toBe("仅本地验证");
    expect(resolvedEntry?.resolvedNote).toBe("按推荐方案执行");
    expect((await store2.unattended.listLedger({ repoRoot: "/repo/a" })).length).toBe(0);
    // Automatic cleanup keeps unseen delegated decisions and clears the resolved blocker.
    expect(await store2.unattended.clearLedgerForRepo("/repo/a")).toBe(1);
    await store2.unattended.markDecisionsSeen!({ repoRoot: "/repo/a" }, 4000);
    expect(await store2.unattended.clearLedgerForRepo("/repo/a")).toBe(1);
    await store2.close();
  });

  it("persists folded question, scene, summary, detail, and inputFingerprint via updateLedgerOccurrences", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-unattended-fold-"));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, "state.sqlite");

    const store1 = createSqliteStore({ filename: dbPath });
    await store1.unattended.insertLedger({
      id: "ul_fold_1",
      code: "B1",
      batchId: "batch_fold",
      repoRoot: "/repo/a",
      sessionId: "s1",
      kind: "blocker",
      topic: "hard-gate:publish-release-deploy",
      summary: "硬闸拦截 bash：旧原因",
      question: "是否放行「bash」：npm publish --tag alpha？",
      scene: '{"command":"npm publish --tag alpha"}',
      inputFingerprint: "fp-1",
      occurrences: 1,
      source: "lead",
      resolved: false,
      createdAt: 1000,
    });

    const ok = await store1.unattended.updateLedgerOccurrences!("ul_fold_1", 2, {
      summary: "硬闸拦截 bash：禁止直接执行发布、发版或部署操作",
      detail: "禁止直接执行发布、发版或部署操作",
      point: "硬闸：bash",
      question: "是否放行「bash」：npm publish --tag beta？（禁止直接执行发布、发版或部署操作）",
      resume: "重新执行被拦下的「bash」操作",
      scene: '{"command":"npm publish --tag beta"}',
      inputFingerprint: "fp-2",
      toolName: "bash",
    });
    expect(ok).toBe(true);
    await store1.close();

    const store2 = createSqliteStore({ filename: dbPath });
    const entry = await store2.unattended.getLedger("ul_fold_1");
    expect(entry?.occurrences).toBe(2);
    expect(entry?.summary).toBe("硬闸拦截 bash：禁止直接执行发布、发版或部署操作");
    expect(entry?.detail).toBe("禁止直接执行发布、发版或部署操作");
    expect(entry?.point).toBe("硬闸：bash");
    expect(entry?.question).toContain("npm publish --tag beta");
    expect(entry?.resume).toBe("重新执行被拦下的「bash」操作");
    expect(entry?.scene).toContain("npm publish --tag beta");
    expect(entry?.inputFingerprint).toBe("fp-2");
    expect(entry?.toolName).toBe("bash");
    await store2.close();
  });
});
