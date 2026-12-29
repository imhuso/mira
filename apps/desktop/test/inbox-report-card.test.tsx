// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxReportCard } from "../src/components/stream/InboxReportCard.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import { extractReportPreview, unwrapStructuredReportBody } from "../src/lib/inbox-report-format.ts";
import { useAgentHubStore } from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import type { InboxDeliveryItemMeta, InboxNoticeView } from "../src/store/session/types.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

const CJK_RE = /\p{Script=Han}/u;
const JSON_RE = /[{}]|\\"|":/;
const AGENT = { id: "agent_1", name: "worker-1", role: "qa" };

function item(overrides: Partial<InboxDeliveryItemMeta>): InboxDeliveryItemMeta {
  return {
    id: "i1",
    kind: "agent.result",
    sourceId: "agent_1",
    agentId: "agent_1",
    name: "worker-1",
    title: "Completed: worker-1 (qa)",
    ...overrides,
  };
}

function noticeItem(
  notice: InboxNoticeView | undefined,
  overrides: Partial<InboxDeliveryItemMeta> = {},
) {
  return item({
    kind: "system.notice",
    title: "Watch alert: worker-1",
    body: "English body for the model.\n\nSuggestion: Wait for handoff via write agent://agent_1.",
    ...(notice ? { notice } : {}),
    ...overrides,
  });
}

function renderCard(items: readonly InboxDeliveryItemMeta[], text = "RAW ENVELOPE"): string {
  cleanup();
  render(
    <TooltipProvider>
      <InboxReportCard
        disclosureId="card"
        text={text}
        inboxMeta={{ mergedCount: items.length, items }}
      />
    </TooltipProvider>,
  );
  return screen.getByTestId("inbox-report-card").textContent ?? "";
}

const count = (text: string, part: string) => text.split(part).length - 1;

const NOTICES: readonly {
  readonly notice: InboxNoticeView;
  readonly zh: readonly string[];
  readonly en: readonly string[];
}[] = [
  {
    notice: {
      code: "contextHandoff",
      agents: [AGENT],
      params: { usageTokens: 120_000, thresholdTokens: 95_000 },
    },
    zh: ["上下文已达 12万 Token（提醒阈值 9.5万）"],
    en: ["Context reached 120K tokens (reminder at 95K)"],
  },
  {
    notice: {
      code: "contextHandoff",
      agents: [AGENT],
      params: {
        usageTokens: 144_000,
        usagePercent: 72,
        thresholdPercent: 70,
        contextWindow: 200_000,
      },
    },
    zh: ["上下文已用 72%（14.4万/20万 Token，提醒阈值 70%）"],
    en: ["Context is 72% full (144K of 200K tokens, reminder at 70%)"],
  },
  {
    notice: { code: "agentStalled", agents: [AGENT], params: { minutes: 16, limitMinutes: 15 } },
    zh: ["已 16 分钟无活动（提醒阈值 15 分钟）"],
    en: ["No activity for 16 min (limit 15 min)"],
  },
  {
    notice: {
      code: "agentWaitingExternal",
      agents: [AGENT],
      params: { minutes: 12, limitMinutes: 10 },
    },
    zh: ["等待审批或输入已 12 分钟（提醒阈值 10 分钟）"],
    en: ["Waiting for approval or input for 12 min (limit 10 min)"],
  },
  {
    notice: {
      code: "silenceWatch",
      agents: [],
      params: {
        level: "strict",
        deliveryTarget: "pr",
        missing: [
          { kind: "gate", roles: ["qa"] },
          { kind: "review", roles: ["reviewer"] },
        ],
      },
    },
    zh: ["PR 交付前核验结论未齐", "严格", "门禁核验（质量）、代码评审（代码评审）"],
    en: [
      "Verification incomplete before pull request delivery",
      "Strict",
      "Gate check (Quality), Code review (Code Reviewer)",
    ],
  },
  {
    notice: { code: "verifierTerminated", agents: [AGENT], params: { missingKind: "gate" } },
    zh: ["核验员已终止，仍缺少结论：门禁核验"],
    en: ["Verifier terminated, still missing: Gate check"],
  },
];

describe("InboxReportCard", () => {
  beforeEach(() => {
    Object.assign(useSettingsStore.getInitialState(), { compactStream: false });
    useAgentHubStore.setState({
      agentById: {},
      roleLabels: { qa: { name: "qa", labels: { en: "Quality", "zh-CN": "质量" } } },
    });
  });

  afterEach(async () => {
    cleanup();
    useAgentHubStore.setState({ agentById: {}, roleLabels: {} });
    useSessionStore.setState({ modelEntries: [] });
    await i18n.changeLanguage("zh-CN");
  });

  for (const lang of ["zh-CN", "en"] as const) {
    const isZh = lang === "zh-CN";

    describe(lang, () => {
      beforeEach(async () => {
        await i18n.changeLanguage(lang);
      });

      it("renders every notice code from its params, in all positions", () => {
        for (const entry of NOTICES) {
          const expected = isZh ? entry.zh : entry.en;
          const silence = entry.notice.code === "silenceWatch";
          const sub = noticeItem(
            entry.notice,
            silence ? { sourceId: "silence:x", agentId: undefined, name: undefined } : {},
          );
          const other = item({ id: "i2", body: "42" });
          const layouts = [
            [sub],
            [sub, { ...other, sourceId: "agent_2", agentId: "agent_2" }],
            ...(silence ? [] : [[sub, other]]),
          ];
          for (const items of layouts) {
            const text = renderCard(items);
            for (const part of expected) expect(text).toContain(part);
            expect(text).not.toMatch(/Suggestion|Lead hint|English body|Watch alert/);
            if (!isZh) expect(text).not.toMatch(CJK_RE);
          }
        }
      });

      it("states the silence-watch content once", () => {
        const { notice } = NOTICES.find((n) => n.notice.code === "silenceWatch")!;
        const text = renderCard([noticeItem(notice, { agentId: undefined, name: undefined })]);
        const title = isZh ? "PR 交付前核验结论未齐" : "Verification incomplete before pull";
        expect(count(text, title)).toBe(1);
        expect(count(text, isZh ? "严格" : "Strict")).toBe(1);
      });

      it("falls back to generic rendering for unknown codes and unusable params", () => {
        const text = renderCard([
          noticeItem({ code: "somethingNew", agents: [], params: { a: 1 } }),
        ]);
        expect(text).toContain("English body for the model.");
        expect(text).not.toContain("Suggestion");
        expect(text).not.toContain("somethingNew");
        for (const params of [undefined, {}, { minutes: "x" }]) {
          expect(renderCard([noticeItem({ code: "agentStalled", agents: [], params })])).toContain(
            "English body",
          );
        }
      });

      it("shows a truncated payload as prose with one footer line", () => {
        const selectSession = vi.fn();
        useSessionStore.setState({ selectSession });
        const body = JSON.stringify({
          summary: "All parts work.",
          changed_files: ["src/a.ts", "src/b.ts"],
          findings: [{ severity: "high", problem: "Leaks a handle", internal_code: "zz9" }],
          strange_field: "hidden",
          truncated: true,
          fullResult: "agent://agent_1",
          originalChars: 12_345,
          omittedItems: { changed_files: 98 },
        });
        const text = renderCard([
          item({
            body: `\`\`\`json\n${body}\n\`\`\`\n\n_(Truncated to 4000 chars. Read full output via \`read agent://agent_1\`.)_`,
            truncated: true,
            originalChars: 5000,
            childSessionId: "child_1",
          }),
        ]);
        expect(text).toContain("All parts work.");
        expect(text).toContain(
          isZh ? "内容较长已截断（原文 12,345 字）" : "truncated (original: 12,345 characters)",
        );
        expect(text).toContain(isZh ? "另有 98 条未显示" : "98 more entries not shown");
        expect(text).toContain(isZh ? "核查发现" : "Findings");
        expect(text).toContain(isZh ? "高" : "High");
        expect(text).toContain("Leaks a handle");
        expect(text).not.toMatch(/zz9|hidden|agent:\/\/|omitted|fullResult|Read full output/);
        expect(text).not.toMatch(JSON_RE);
        fireEvent.click(screen.getByText(isZh ? "查看完整结果" : "View full result"));
        expect(selectSession).toHaveBeenCalledWith("child_1");
      });

      it("recovers sliced legacy JSON without showing it", () => {
        const full = JSON.stringify({
          summary: 'Fixed the "retry" path',
          findings: [{ problem: "First problem" }, { problem: "Second problem" }],
        });
        for (let end = 1; end < full.length; end++) {
          const sliced = full.slice(0, end);
          for (const body of [
            sliced,
            `\`\`\`json\n${sliced}\n\n_(Truncated to 200 chars.)_`,
            JSON.stringify({ summary: sliced, truncated: true, originalChars: 900 }),
          ]) {
            const parsed = unwrapStructuredReportBody(body);
            expect(parsed.kind, body).toBe("structured");
            if (parsed.kind === "structured") {
              expect(parsed.primaryText ?? "", body).not.toMatch(/[{}]|summary/);
            }
          }
        }
        const text = renderCard([item({ body: full.slice(0, -20), truncated: true })]);
        expect(text).toContain('Fixed the "retry" path');
        expect(text).not.toMatch(/[{}]/);
        expect(renderCard([item({ body: '{"zzz": [1, 2', truncated: true })])).toContain(
          isZh ? "未附带文字摘要" : "No text summary provided",
        );
      });

      it("degrades old silence-watch and verifier records", () => {
        const silence = JSON.stringify(
          {
            title: "沉默看护：严谨度结论未齐",
            message: "沉默看护提醒：当前会话全员已空闲",
            level: "strict",
            missing: [{ kind: "gate", roles: ["qa"], command: "派发 qa", reason: "缺少门禁结论" }],
          },
          null,
          2,
        );
        for (const body of [silence, silence.slice(0, 60), undefined]) {
          const text = renderCard([
            noticeItem(undefined, {
              sourceId: "silence:abc",
              agentId: undefined,
              name: undefined,
              title: "沉默看护：严谨度结论未齐",
              body,
            }),
          ]);
          expect(text).toContain(isZh ? "核验结论未齐" : "Verification incomplete");
          expect(text).not.toMatch(/沉默看护|派发/);
          if (!isZh) expect(text).not.toMatch(CJK_RE);
        }
      });

      it("localizes durations, including those taken from old envelopes", () => {
        const envelope =
          "## Report: Completed: worker-1\n\n- Kind: agent.result\n- Duration: 23m26s\n\nAll good";
        const text = renderCard([item({ body: undefined })], envelope);
        expect(text).toContain(isZh ? "23 分 26 秒" : "23m 26s");
        expect(text).not.toContain("23m26s");
      });
    });
  }

  it("keeps raw data reachable on single cards, merged rows and secondary notices", async () => {
    await i18n.changeLanguage("en");
    const notice = noticeItem(NOTICES[0]!.notice, { id: "n1" });
    const toggleAll = () => {
      for (const button of screen.getAllByText("Raw")) fireEvent.click(button);
      return screen.getByTestId("inbox-report-card").textContent ?? "";
    };

    renderCard([notice], "RAW ENVELOPE");
    const single = toggleAll();
    expect(single).toContain("RAW ENVELOPE");
    expect(single).toContain("Suggestion: Wait for handoff");

    renderCard([notice, item({ id: "r1", body: '{"summary":"Done","odd_key":"kept"}' })]);
    const card = within(screen.getByTestId("inbox-report-card"));
    expect(card.getAllByText("Raw")).toHaveLength(2);
    const merged = toggleAll();
    expect(merged).toContain('"odd_key":"kept"');
    expect(merged).toContain("Suggestion: Wait for handoff");
  });

  it("does not repeat the role label as the model name", async () => {
    await i18n.changeLanguage("zh-CN");
    useSessionStore.setState({
      modelEntries: [
        { ref: "magpie/group/team-qa", id: "group/team-qa", provider: "magpie", name: "质量" },
      ] as never,
    });
    const report = item({ role: "qa", model: "magpie/group/team-qa", body: "Done" });
    expect(count(renderCard([report]), "质量")).toBe(1);
    expect(renderCard([{ ...report, model: "openai/gpt-5" }])).toContain("gpt-5");
  });

  it("does not repeat a title or message equal to the heading or body", () => {
    const parsed = unwrapStructuredReportBody(
      JSON.stringify({ title: "Same", summary: "Text", message: "Text", notes: "Kept" }),
      "Same",
    );
    expect(parsed.kind === "structured" && parsed.fields.map((f) => f.key)).toEqual(["notes"]);
  });

  it("leaves prose with braces or brackets alone", () => {
    for (const body of ["{placeholder} is replaced", "[docs](a.md) updated", "[x] done"]) {
      expect(unwrapStructuredReportBody(body)).toEqual({ kind: "markdown", content: body });
    }
    expect(extractReportPreview(item({ body: '{"exitCode":0,"passed":true}' }), "", true)).toBe(
      "退出码：0 · 通过：是",
    );
  });
});
