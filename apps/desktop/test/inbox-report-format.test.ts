import { describe, expect, it } from "vitest";
import {
  classifyReportStatusBucket,
  cleanReportDisplayName,
  extractMergedItemBodies,
  extractReportPreview,
  formatDurationMs,
  formatShortModel,
  groupInboxReportItems,
  humanizeReportNoticeText,
  localizeDurationText,
  parseInlineAgentRef,
  parseYieldData,
  resolveReportItemStatus,
  stripDeliveryEnvelope,
  unwrapStructuredReportBody,
} from "../src/lib/inbox-report-format.ts";
import { i18n } from "../src/i18n/index.ts";
import { formatFieldLabel } from "../src/lib/report-fields.ts";

describe("inbox-report-format", () => {
  it("cleanReportDisplayName strips status prefixes and duplicate role suffix", () => {
    expect(cleanReportDisplayName("Completed: echo-test (chore)", undefined, "chore")).toBe(
      "echo-test",
    );
    expect(cleanReportDisplayName("Failed: build-app (coder)", undefined, "coder")).toBe(
      "build-app",
    );
    expect(cleanReportDisplayName("Agent reviewer-1", undefined, "reviewer")).toBe("reviewer-1");
    expect(cleanReportDisplayName("Completed: echo-test (chore)", "echo-test", "chore")).toBe(
      "echo-test",
    );
  });

  it("stripDeliveryEnvelope strips Background Delivery header and metadata bullets", () => {
    const raw = `## Background Delivery

Review the following completed updates from your background agents or jobs and continue your work accordingly.

## Report: Completed: echo-test (chore)

- Kind: agent.result
- Source: agent_92e5ac0f
- Role: chore
- Status: idle
- Model: magpie/group/team-chore
- Duration: 6.4s
- Reference: \`agent://agent_92e5ac0f\`
- Follow-up: Use \`write agent://agent_92e5ac0f\` to continue or ask follow-up questions.

\`\`\`json
{
  "summary": "执行 echo MIRA_SUBAGENT_AUTO_OK, 输出为: MIRA_SUBAGENT_AUTO_OK"
}
\`\`\``;

    const res = stripDeliveryEnvelope(raw);
    expect(res.durationText).toBe("6.4s");
    expect(res.body).not.toContain("Background Delivery");
    expect(res.body).not.toContain("- Kind: agent.result");
    expect(res.body).toContain('"summary"');
  });

  it("unwrapStructuredReportBody extracts summary and secondary fields from fenced JSON", () => {
    const body = `\`\`\`json
{
  "summary": "执行 echo MIRA_SUBAGENT_AUTO_OK, 输出为: MIRA_SUBAGENT_AUTO_OK",
  "exitCode": 0,
  "files": ["a.ts", "b.ts"]
}
\`\`\``;
    const parsed = unwrapStructuredReportBody(body);
    expect(parsed.kind).toBe("structured");
    if (parsed.kind === "structured") {
      expect(parsed.primaryText).toBe(
        "执行 echo MIRA_SUBAGENT_AUTO_OK, 输出为: MIRA_SUBAGENT_AUTO_OK",
      );
      expect(parsed.fields).toEqual([
        { key: "exitCode", value: "0" },
        { key: "files", value: "a.ts, b.ts", items: ["a.ts", "b.ts"] },
      ]);
    }
  });

  it("parseYieldData humanizes object yield with summary and blocked_reason", () => {
    const parsed = parseYieldData({
      summary: "已原样执行 5 组核查命令并回报：无 open PR。",
      blocked_reason: "claim.sh status 无输出，需要主控判断。",
    });
    expect(parsed?.kind).toBe("structured");
    if (parsed?.kind === "structured") {
      expect(parsed.primaryText).toBe("已原样执行 5 组核查命令并回报：无 open PR。");
      expect(parsed.fields).toEqual([
        {
          key: "blocked_reason",
          value: "claim.sh status 无输出，需要主控判断。",
          tone: "warning",
        },
      ]);
    }
    const zh = i18n.getFixedT("zh-CN");
    const en = i18n.getFixedT("en");
    expect(formatFieldLabel("blocked_reason", zh)).toBe("阻塞原因");
    expect(formatFieldLabel("blockedReason", en)).toBe("Blocked reason");
    expect(formatFieldLabel("custom_check_name", en)).toBeUndefined();
  });

  it("extractReportPreview produces clean one-line summary instead of json fence", () => {
    const raw = `## Background Delivery

Review the following completed updates from your background agents or jobs and continue your work accordingly.

## Report: Completed: echo-test (chore)

- Kind: agent.result
- Duration: 6.4s

\`\`\`json
{
  "summary": "执行 echo MIRA_SUBAGENT_AUTO_OK, 输出为: MIRA_SUBAGENT_AUTO_OK"
}
\`\`\``;

    expect(extractReportPreview(undefined, raw)).toBe(
      "执行 echo MIRA_SUBAGENT_AUTO_OK, 输出为: MIRA_SUBAGENT_AUTO_OK",
    );
  });

  it("formatDurationMs and formatShortModel format compact metadata", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");
    expect(formatDurationMs(6400, tEn)).toBe("6.4s");
    expect(formatDurationMs(125000, tEn)).toBe("2m 5s");
    expect(formatDurationMs(1_406_000, tZh)).toBe("23 分 26 秒");
    expect(formatDurationMs(59_990, tZh)).toBe("1 分钟");
    expect(formatDurationMs(3_720_000, tZh)).toBe("1 小时 2 分");
    expect(localizeDurationText("23m26s", tZh)).toBe("23 分 26 秒");
    expect(localizeDurationText("6.4s", tZh)).toBe("6.4 秒");
    expect(localizeDurationText("soon", tZh)).toBe("soon");
    expect(formatDurationMs(undefined, tEn)).toBeUndefined();
    expect(formatShortModel("magpie/group/team-chore")).toBe("team-chore");
    expect(formatShortModel("gpt-5")).toBe("gpt-5");
  });

  it("parseInlineAgentRef recognizes agent://, history://, and bare agent_ ids", () => {
    expect(parseInlineAgentRef("agent://agent_92e5ac0f")).toBe("agent_92e5ac0f");
    expect(parseInlineAgentRef("history://agent_92e5ac0f")).toBe("agent_92e5ac0f");
    expect(parseInlineAgentRef("agent_92e5ac0f")).toBe("agent_92e5ac0f");
    expect(parseInlineAgentRef("write agent://agent_92e5ac0f")).toBeNull();
    expect(parseInlineAgentRef("src/agent_service.ts")).toBeNull();
    expect(parseInlineAgentRef("https://example.com")).toBeNull();
  });

  it("humanizeReportNoticeText maps Core restart recovery states", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");
    expect(humanizeReportNoticeText("Resuming after Core restart", tZh, "zh-CN")).toBe(
      "重启后已自动恢复，继续执行中",
    );
    expect(humanizeReportNoticeText("Resuming after Core restart", tEn, "en")).toBe(
      "Resumed after restart",
    );
    expect(
      humanizeReportNoticeText("Interrupted by Core restart (restoreOnRestart=false)", tZh, "zh-CN"),
    ).toBe("已被重启中断，未自动恢复");
    expect(
      humanizeReportNoticeText("Child session could not be restored after Core restart", tZh, "zh-CN"),
    ).toBe("重启后未能恢复，请先检查是否已有部分改动再重新派发");
    expect(
      humanizeReportNoticeText("Failed to restore after restart", tEn, "en"),
    ).toBe("Could not restore after restart; check for partial changes before re-dispatching");
    expect(
      humanizeReportNoticeText(
        "Child session could not be restored after Core restart (persisted session record is missing). Check whether any partial changes were left in the workspace, then run `mira agents redispatch agent_1` to start a fresh run with the original assignment.",
        tZh,
        "zh-CN",
      ),
    ).toBe("重启后未能恢复（会话记录缺失），请先检查是否已有部分改动再重新派发");
    expect(
      humanizeReportNoticeText(
        "Child session could not be restored after Core restart (persisted session record is missing). Check whether any partial changes were left in the workspace, then run `mira agents redispatch agent_1` to start a fresh run with the original assignment.",
        tEn,
        "en",
      ),
    ).toBe(
      "Could not restore after restart (session record missing); check for partial changes before re-dispatching",
    );
    expect(
      humanizeReportNoticeText(
        "执行失败：Child session could not be restored after Core restart (role and permission restrictions are missing from the recovered session; history remains readable). Check whether any partial changes were left in the workspace, then run `mira agents redispatch agent_1` to start a fresh run with the original assignment.",
        tZh,
        "zh-CN",
      ),
    ).toBe("重启后未能恢复（缺少角色与权限限制），请先检查是否已有部分改动再重新派发");
    expect(
      humanizeReportNoticeText(
        "Child session could not be restored after Core restart (role and permission restrictions are missing from the recovered session; history remains readable). Check whether any partial changes were left in the workspace, then run `mira agents redispatch agent_1` to start a fresh run with the original assignment.",
        tEn,
        "en",
      ),
    ).toBe(
      "Could not restore after restart (role and permission restrictions missing); check for partial changes before re-dispatching",
    );
    expect(humanizeReportNoticeText("Continuing task", tZh, "zh-CN")).toBe("Continuing task");
  });

  it("humanizeReportNoticeText formats watch notices cleanly in zh and en", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");
    expect(
      humanizeReportNoticeText(
        'Agent "2304严谨评审3" reached 4943282 tokens context usage (handoffNoticeAt=95000 tokens).',
        tZh,
        "zh-CN",
      ),
    ).toBe("上下文已达 494万 Token（提醒阈值 9.5万）");
    expect(
      humanizeReportNoticeText(
        'Agent "2304严谨评审3" reached 4943282 tokens context usage (handoffNoticeAt=95000 tokens).',
        tEn,
        "en",
      ),
    ).toBe("Context reached 4.94M tokens (reminder at 95K)");

    expect(
      humanizeReportNoticeText(
        'Agent "修复评审P1" has had no activity for 16m (stallMinutes=15m).',
        tZh,
        "zh-CN",
      ),
    ).toBe("已 16 分钟无活动（提醒阈值 15 分钟）");

    expect(
      humanizeReportNoticeText(
        'Blocked sleep polling (`sleep 30` >= 3s) in agent "2304差量门禁".',
        tZh,
        "zh-CN",
      ),
    ).toBe("已拦截轮询等待（sleep 30）");

    expect(
      humanizeReportNoticeText(
        'Repeated sleep polling (attempt #3, `sleep 30` >= 3s) in agent "B".',
        tZh,
        "zh-CN",
      ),
    ).toBe("已拦截轮询等待（sleep 30）");

    expect(
      humanizeReportNoticeText(
        "Yield reply length (2257 chars) exceeds replyMaxChars (900). Write full details to a file and return a concise summary + path.",
        tZh,
        "zh-CN",
      ),
    ).toBe("回复超长（2,257 字，上限 900）");

    expect(humanizeReportNoticeText("Turn was aborted/interrupted (Request aborted).", tZh, "zh-CN")).toBe(
      "执行已中止",
    );
  });

  it("extractReportPreview and unwrapStructuredReportBody skip informal delivery preamble", () => {
    const body =
      "_(Informal delivery — agent did not call `yield`)_\n\n已完成全部 P1 问题修复并通过单测。";
    expect(
      extractReportPreview(
        {
          id: "i1",
          kind: "agent.result",
          sourceId: "agent_1",
          title: "修复评审P1",
          body,
        },
        "",
        i18n.getFixedT("zh-CN"),
        undefined,
        "zh-CN",
      ),
    ).toBe("已完成全部 P1 问题修复并通过单测。");

    const parsed = unwrapStructuredReportBody(body);
    expect(parsed.kind).toBe("markdown");
    if (parsed.kind === "markdown") {
      expect(parsed.content).toBe("已完成全部 P1 问题修复并通过单测。");
    }
  });

  it("resolveReportItemStatus keeps system.notice as notice instead of inheriting expired", () => {
    const noticeItem = {
      id: "n1",
      kind: "system.notice",
      sourceId: "agent_1",
      agentId: "agent_1",
      title: "2304严谨评审3",
      body: 'Agent "2304严谨评审3" reached 4943282 tokens context usage (handoffNoticeAt=95000 tokens).',
    };
    const status = resolveReportItemStatus(noticeItem, "expired");
    expect(status).toBe("notice");
    expect(classifyReportStatusBucket(noticeItem, status)).toBe("notice");

    const doneItem = {
      id: "d1",
      kind: "agent.result",
      sourceId: "agent_1",
      agentId: "agent_1",
      title: "2304严谨评审3",
      status: "completed",
    };
    expect(resolveReportItemStatus(doneItem, "expired")).toBe("completed");
    expect(classifyReportStatusBucket(doneItem, "completed")).toBe("completed");
  });

  it("groupInboxReportItems groups by agentId and selects final delivery as primary", () => {
    const groups = groupInboxReportItems([
      {
        id: "1",
        kind: "system.notice",
        sourceId: "agent_a",
        agentId: "agent_a",
        title: "A",
        body: 'Agent "A" reached 100000 tokens context usage (handoffNoticeAt=95000 tokens).',
      },
      {
        id: "2",
        kind: "agent.result",
        sourceId: "agent_a",
        agentId: "agent_a",
        title: "A",
        status: "completed",
        body: "评审完成",
      },
      {
        id: "3",
        kind: "system.notice",
        sourceId: "agent_b",
        agentId: "agent_b",
        title: "B",
        body: 'Agent "B" has had no activity for 16m (stallMinutes=15m).',
      },
      {
        id: "4",
        kind: "system.notice",
        sourceId: "agent_b",
        agentId: "agent_b",
        title: "B",
        body: 'Blocked sleep polling (`sleep 30` >= 3s) in agent "B".',
      },
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]!.primary.id).toBe("2");
    expect(groups[0]!.secondaryItems.map((i) => i.id)).toEqual(["1"]);
    expect(groups[0]!.noticeCount).toBe(1);

    expect(groups[1]!.primary.id).toBe("4");
    expect(groups[1]!.secondaryItems.map((i) => i.id)).toEqual(["3"]);
    expect(groups[1]!.noticeCount).toBe(1);
  });

  it("extractMergedItemBodies extracts per-item bodies from legacy merged envelopes", () => {
    const mergedText = `## Background Delivery

Review the following updates.

## Incoming Reports (2)

### 1. 2304严谨评审3 (reviewer)

- Kind: system.notice
- Source: agent_1

Agent "2304严谨评审3" reached 4943282 tokens context usage (handoffNoticeAt=95000 tokens).

---

### 2. Completed: 2304严谨评审3 (reviewer)

- Kind: agent.result
- Source: agent_1
- Status: idle

_(Informal delivery — agent did not call \`yield\`)_

复审结论：全部检查项通过，无阻断问题。`;

    const bodies = extractMergedItemBodies(mergedText);
    expect(bodies.get(0)).toBe(
      'Agent "2304严谨评审3" reached 4943282 tokens context usage (handoffNoticeAt=95000 tokens).',
    );
    expect(bodies.get(1)).toContain("复审结论：全部检查项通过，无阻断问题。");
    expect(
      extractReportPreview(
        {
          id: "2",
          kind: "agent.result",
          sourceId: "agent_1",
          title: "2304严谨评审3",
          body: bodies.get(1),
        },
        "",
        i18n.getFixedT("zh-CN"),
        undefined,
        "zh-CN",
      ),
    ).toBe("复审结论：全部检查项通过，无阻断问题。");
  });
});
