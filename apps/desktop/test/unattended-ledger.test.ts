import { describe, expect, it } from "vitest";
import {
  deriveBlockerOptions,
  formatBlockerBadgeCode,
  hasDistinctDetailBody,
  isShortBlockerCode,
} from "../src/components/unattended/unattended-helpers.ts";
import type { UnattendedLedgerItemView } from "../src/store/unattended-store.ts";

function makeEntry(
  overrides: Partial<UnattendedLedgerItemView>,
): UnattendedLedgerItemView {
  return {
    id: "ul_cc4f19a2",
    repoRoot: "/Users/test/mira",
    sessionId: "sess_1",
    kind: "blocker",
    summary: "需要确认切流清单",
    source: "lead",
    resolved: false,
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("unattended UI helpers", () => {
  it("never leaks internal ul_xxx primary keys as display badges", () => {
    expect(isShortBlockerCode("B1")).toBe(true);
    expect(isShortBlockerCode("b12")).toBe(true);
    expect(isShortBlockerCode("ul_cc4")).toBe(false);
    expect(isShortBlockerCode(undefined)).toBe(false);

    expect(formatBlockerBadgeCode("b2", 0)).toBe("B2");
    expect(formatBlockerBadgeCode("ul_cc4", 0)).toBe("#1");
    expect(formatBlockerBadgeCode(undefined, 2)).toBe("#3");
  });

  it("suppresses synthetic auto-generated detail strings while preserving genuine legacy detail prose", () => {
    const structured = makeEntry({
      point: "数据库迁移",
      options: [{ label: "蓝绿演进" }, { label: "停机迁移" }],
      recommend: "蓝绿演进",
      detail:
        "卡点：数据库迁移 ｜ 选项：1. 蓝绿演进；2. 停机迁移 ｜ 推荐：蓝绿演进",
    });
    expect(hasDistinctDetailBody(structured)).toBe(false);

    const legacy = makeEntry({
      detail:
        "实测：HEAD(53269e0) 的 i18n/index.ts 无 process 引用，说明工作区未提交改动引入回归。",
    });
    expect(hasDistinctDetailBody(legacy)).toBe(true);
  });

  it("derives actionable Ask choices for both structured and unstructured legacy blockers", () => {
    const tMock = ((key: string, opts?: Record<string, unknown>) =>
      opts?.recommend ? `${key}:${String(opts.recommend)}` : key) as never;

    const structured = makeEntry({
      options: [
        { label: "保留旧列双写", consequence: "零停机但多一次清理" },
        { label: "直接删列", consequence: "旧节点报错" },
      ],
      recommend: "保留旧列双写（最稳妥）",
    });
    const opts1 = deriveBlockerOptions(structured, tMock);
    expect(opts1).toHaveLength(2);
    expect(opts1[0]?.isRecommended).toBe(true);
    expect(opts1[1]?.isRecommended).toBe(false);

    const legacy = makeEntry({ options: undefined, recommend: undefined });
    const opts2 = deriveBlockerOptions(legacy, tMock);
    expect(opts2).toHaveLength(2);
    expect(opts2[0]?.isRecommended).toBe(true);
  });
});
