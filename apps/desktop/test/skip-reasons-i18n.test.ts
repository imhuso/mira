import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
  describeSkipReason,
} from "../src/components/automations/automation-helpers.ts";
import {
  formatExcludedDetail,
  skipReasonText,
} from "../src/components/autopilot/autopilot-helpers.ts";
import en from "../src/locales/en/translation.json";
import zhCN from "../src/locales/zh-CN/translation.json";

function lookup(dict: Record<string, unknown>, key: string): string | undefined {
  let cur: unknown = dict;
  for (const part of key.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "string" ? cur : undefined;
}

function makeT(dict: Record<string, unknown>): TFunction {
  return ((key: string, opts?: Record<string, unknown>) => {
    const raw = lookup(dict, key) ?? (typeof opts?.defaultValue === "string" ? opts.defaultValue : key);
    return raw.replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
      opts && name in opts ? String(opts[name]) : "",
    );
  }) as unknown as TFunction;
}

describe("skip reason localization", () => {
  const tZh = makeT(zhCN as unknown as Record<string, unknown>);
  const tEn = makeT(en as unknown as Record<string, unknown>);

  it("formats blocked_by_dependencies with blocker numbers and separates claim_expired from claim_conflict", () => {
    const zhBlocked = skipReasonText("blocked_by_dependencies", tZh, [
      { id: "github:12" },
      { id: "owner/repo#34", title: "Base" },
    ]);
    expect(zhBlocked).toContain("#12");
    expect(zhBlocked).toContain("#34");
    expect(zhBlocked).not.toContain("blocked_by_dependencies");

    const enBlocked = skipReasonText("blocked_by_dependencies", tEn, [{ id: "12" }]);
    expect(enBlocked).toContain("#12");
    expect(enBlocked).not.toContain("blocked_by_dependencies");

    const zhExpired = skipReasonText("claim_expired", tZh);
    expect(zhExpired).toContain("认领已过期");
    expect(zhExpired).not.toBe(skipReasonText("claim_conflict", tZh));
    expect(zhExpired).not.toContain("claim_expired");

    const enExpired = skipReasonText("claim_expired", tEn);
    expect(enExpired).toContain("expired");
    expect(enExpired).not.toBe(skipReasonText("claim_conflict", tEn));

    const zhBindFailed = skipReasonText("claim_bind_failed", tZh);
    expect(zhBindFailed).toContain("绑定");
    expect(zhBindFailed).not.toContain("claim_bind_failed");
  });

  it("formats automation skip reasons including blockers in both zh-CN and en", () => {
    expect(
      describeSkipReason("blocked_by_dependencies", tZh, [{ id: "9" }, { id: "15" }]),
    ).toBe("前置依赖未完成（#9, #15）");
    expect(
      describeSkipReason("blocked_by_dependencies", tEn, [{ id: "9" }, { id: "15" }]),
    ).toBe("Waiting on open dependencies (#9, #15)");
    expect(describeSkipReason("claim_expired", tZh)).toBe("认领已过期，需要手动接管");
    expect(describeSkipReason("claim_bind_failed", tEn)).toBe("Could not bind claim to session");
    expect(skipReasonText("blocking_label", tZh)).toBe("带有暂缓处理的标签");
    expect(skipReasonText("blocking_label", tEn)).toBe("Has a hold label");
    expect(describeSkipReason("blocking_label", tZh)).toBe("带有暂缓处理的标签");
    expect(describeSkipReason("blocking_label", tEn)).toBe("Has a hold label");
  });

  it("localizes excluded claim_expired holder/expiry and blocked_dependency blockers in zh-CN and en without leaking Chinese backend messages", () => {
    const expiredWithHolder = {
      reason: "claim_expired",
      message: "认领已过期，需要手动接管（持有者：alice，过期时间：2026-12-24T08:00:00.000Z）",
      detail: {
        expired: true,
        holder: "alice",
        sessionId: "sess-alice",
        expiresAt: "2026-12-24T08:00:00.000Z",
      },
    };
    const zhExpired = formatExcludedDetail(expiredWithHolder, tZh, "zh-CN");
    expect(zhExpired).toContain("持有者：alice");
    expect(zhExpired).toContain("过期时间：");
    expect(zhExpired).not.toContain("认领已过期，需要手动接管");

    const enExpired = formatExcludedDetail(expiredWithHolder, tEn, "en-US");
    expect(enExpired).toContain("Holder: alice");
    expect(enExpired).toContain("Expired:");
    // No Chinese characters leaked into English UI
    expect(enExpired).not.toMatch(/[\u4e00-\u9fff]/);

    // Missing holder & sessionId falls back to localized Unknown / 未知
    const expiredMissingHolder = {
      reason: "claim_expired",
      message: "认领已过期，需要手动接管（持有者：未知持有者）",
      detail: { expired: true },
    };
    expect(formatExcludedDetail(expiredMissingHolder, tZh)).toBe("持有者：未知");
    expect(formatExcludedDetail(expiredMissingHolder, tEn)).toBe("Holder: Unknown");

    // Falls back to sessionId when holder is absent
    const expiredSessionOnly = {
      reason: "claim_expired",
      message: "raw message",
      detail: { expired: true, sessionId: "sess-bob" },
    };
    expect(formatExcludedDetail(expiredSessionOnly, tZh)).toBe("持有者：sess-bob");
    expect(formatExcludedDetail(expiredSessionOnly, tEn)).toBe("Holder: sess-bob");

    // blocked_dependency uses structured detail.blockers in both locales
    const blockedItem = {
      reason: "blocked_dependency",
      message: "存在未关闭的前置依赖：#9 Base",
      detail: { blockers: [{ id: "9", title: "Base" }, { id: "github:14" }] },
    };
    expect(formatExcludedDetail(blockedItem, tZh)).toBe("等待前置需求：#9, #14");
    const enBlocked = formatExcludedDetail(blockedItem, tEn);
    expect(enBlocked).toBe("Waiting on: #9, #14");
    expect(enBlocked).not.toMatch(/[\u4e00-\u9fff]/);

    // Other reasons keep original message
    expect(
      formatExcludedDetail(
        { reason: "path_overlap", message: "touches src/a.ts" },
        tEn,
      ),
    ).toBe("touches src/a.ts");
  });
});
