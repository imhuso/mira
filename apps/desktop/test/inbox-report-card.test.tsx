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

/** Rule, plain line (zh, en) and the line with numbers where the rule has one. */
const WATCH_RULES: readonly (readonly [string, string, string, string?, string?])[] = [
  [
    "hardCap",
    "请求次数已达上限",
    "Request limit reached",
    "请求次数已达上限（已用 82 次，上限 80 次）",
    "Request limit reached: 82 made, limit 80",
  ],
  [
    "repeatLimit",
    "重复执行同一命令次数过多",
    "Same command repeated too often",
    "同一命令重复执行 82 次（上限 80 次）",
    "Same command repeated 82 times, limit 80",
  ],
  ["sleepPoll", "用 sleep 轮询等待", "Waiting by polling with sleep"],
  ["scriptGuard", "用脚本修改源代码", "Source code edited through a script"],
  ["memberCommands", "执行项目禁止的命令", "Command forbidden by the project"],
  ["memberDelivery", "交付内容缺少必填字段", "Delivery is missing required fields"],
  ["memberWritePaths", "写入项目限制的路径", "Write to a path restricted by the project"],
  ["replyMaxChars", "回复超出长度上限", "Reply longer than the limit"],
  ["handoffNoticeAt", "上下文占用已达提醒阈值", "Context usage reached the reminder threshold"],
  ["stall", "长时间无活动", "No activity for a long time"],
  ["externalWait", "等待审批或输入时间过长", "Waiting a long time for approval or input"],
  ["futureRule", "触发了看护规则", "Watch rule triggered"],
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

      it("shows a localized generic line for unknown codes and unusable params", () => {
        const generic = isZh ? "收到一条系统提醒" : "System notice received";
        for (const notice of [
          { code: "somethingNew", agents: [], params: { a: 1 } },
          { code: "agentStalled", agents: [] },
          { code: "agentStalled", agents: [], params: { minutes: "x" } },
        ]) {
          const text = renderCard([noticeItem(notice)]);
          expect(text).toContain("worker-1");
          expect(text).toContain(generic);
          expect(text).not.toMatch(/English body|Suggestion|somethingNew|Watch alert/);
        }
      });

      it("renders each watch rule with and without enforcement, numbers and a notice", () => {
        const numbers = { count: 82, limit: 80 };
        const blocked = isZh ? "，已拦截" : " (blocked)";
        const reminder = isZh ? "，仅提醒" : " (reminder only)";
        for (const [rule, zh, en, zhCounted, enCounted] of WATCH_RULES) {
          const plain = isZh ? zh : en;
          const counted = (isZh ? zhCounted : enCounted) ?? plain;
          const sourceId = `watch:agent_1:${rule}`;
          const cases: readonly [Record<string, unknown> | undefined, string][] = [
            [{ rule, enforced: true }, plain + blocked],
            [{ rule, enforced: false }, plain + reminder],
            [{ rule, enforced: true, ...numbers }, counted + blocked],
            [{ rule, enforced: false, ...numbers }, counted + reminder],
            [undefined, plain],
          ];
          for (const [params, line] of cases) {
            const notice = params && { code: "watchAlert", agents: [AGENT], params };
            const sub = noticeItem(notice, { sourceId });
            const lang = isZh ? "zh-CN" : "en";
            expect(extractReportPreview(sub, "", i18n.getFixedT(lang), undefined, lang)).toBe(line);
            for (const items of [[sub], [sub, item({ id: "i2", body: "42" })]]) {
              const text = renderCard(items);
              expect(text).toContain("worker-1");
              expect(text).toContain(line);
              expect(text).not.toMatch(/English body|Suggestion|Watch alert/);
              if (!isZh) expect(text).not.toMatch(CJK_RE);
            }
          }
        }
      });

      it("names the teammate of an old watch record from its title", () => {
        const text = renderCard([
          noticeItem(undefined, {
            sourceId: "watch:agent_1:scriptGuard",
            name: undefined,
            title: "Watch alert (scriptGuard): worker-9",
          }),
        ]);
        expect(text).toContain("worker-9");
        expect(text).not.toContain("Watch alert");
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
        const duration = isZh ? "23 分 26 秒" : "23m 26s";
        expect(count(text, duration)).toBe(1);
        expect(text).not.toContain("23m26s");

        const timed = item({ body: "All good", durationMs: 1_406_000 });
        expect(count(renderCard([timed]), duration)).toBe(1);
        const other = item({ id: "i2", sourceId: "agent_2", agentId: "agent_2", body: "42" });
        expect(count(renderCard([timed, other]), duration)).toBe(1);
      });

      it("words counts by number and marks further notices of a notice row", () => {
        const notices = ["n1", "n2", "n3"].map((id) => noticeItem(NOTICES[0]!.notice, { id }));
        const report = item({ id: "r1", body: "42" });
        const one = renderCard([notices[0]!, report]);
        expect(one).toContain(isZh ? "1 条提醒" : "1 notice");
        expect(one).not.toMatch(/1 notices|more notice|另有/);
        expect(renderCard([notices[0]!, notices[1]!, report])).toContain(
          isZh ? "2 条提醒" : "2 notices",
        );
        expect(renderCard(notices.slice(0, 2))).toContain(isZh ? "另有 1 条提醒" : "1 more notice");
        expect(renderCard(notices)).toContain(isZh ? "另有 2 条提醒" : "2 more notices");

        const rowStatus = (items: readonly InboxDeliveryItemMeta[], word: string) => {
          renderCard(items);
          const row = screen.getByRole("button", { name: "worker-1" }).closest(".group\\/row");
          return within(row as HTMLElement).queryByText(word);
        };
        const noticeWord = isZh ? "提醒" : "Notice";
        const other = item({ id: "r2", sourceId: "agent_2", agentId: "agent_2", name: "worker-2" });
        expect(rowStatus(notices.slice(0, 2), noticeWord)).toBeNull();
        expect(rowStatus([notices[0]!, other], noticeWord)).not.toBeNull();
        const stalled = { ...notices[1]!, stalled: true };
        expect(rowStatus([notices[0]!, stalled], isZh ? "已停滞" : "Stalled")).not.toBeNull();
        expect(
          rowStatus([notices[0]!, { ...report, status: "completed" }], isZh ? "已完成" : "Completed"),
        ).not.toBeNull();

        const t = i18n.getFixedT(lang);
        const words = (key: string) =>
          [1, 2].map((n) => t(`stream.inboxReport.${key}`, { count: n }));
        expect(["mergedTitle", "memberCount", "totalItemsBadge", "summaryError"].map(words)).toEqual(
          isZh
            ? [
                ["收到 1 条回报", "收到 2 条回报"],
                ["1 位成员", "2 位成员"],
                ["共 1 条", "共 2 条"],
                ["异常", "异常"],
              ]
            : [
                ["1 report received", "2 reports received"],
                ["1 member", "2 members"],
                ["1 item", "2 items"],
                ["issue", "issues"],
              ],
        );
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

  const COMMAND = "cd /repo && bash ensure.sh 480";
  const jobItem = (overrides: Partial<InboxDeliveryItemMeta>): InboxDeliveryItemMeta => ({
    id: "j1",
    kind: "job.finished",
    sourceId: "bg_1",
    name: "ensure-svc",
    title: "ensure-svc finished (done, exit 0)",
    status: "done",
    body: `Command: \`${COMMAND}\`\n\nstarting\n\u001b[32mall *ready*\u001b[0m\n`,
    ...overrides,
  });

  it("shows a background command as a result, with the command folded", async () => {
    await i18n.changeLanguage("zh-CN");
    for (const job of [undefined, { command: COMMAND, exitCode: 0 }]) {
      const text = renderCard([jobItem(job ? { job } : {})]);
      expect(text).toContain("命令已执行完成");
      expect(text).toContain("all *ready*");
      expect(text).not.toContain("Command:");
      expect(text).not.toContain("[32m");
      expect(text).not.toContain(COMMAND);
      fireEvent.click(screen.getByText("执行的命令"));
      expect(screen.getByText(COMMAND)).toBeTruthy();
    }
  });

  it("explains failed, silent and unnamed background commands", async () => {
    await i18n.changeLanguage("en");
    const failed = renderCard([
      jobItem({
        name: "bg_1",
        status: "error",
        title: "bg_1 finished (error, exit 2)",
        body: "Command: `false`\n\n(no output)",
      }),
    ]);
    expect(failed).toContain("Background command");
    expect(failed).toContain("The command failed (exit code 2)");
    expect(failed).toContain("No output");
    expect(failed).not.toContain("bg_1");
  });

  it("groups a keyword match with the end of the same command and never calls it running", async () => {
    await i18n.changeLanguage("zh-CN");
    const matched = jobItem({ id: "j0", kind: "job.notify", status: "running" });
    const text = renderCard([matched, jobItem({})]);
    expect(text).not.toContain("运行中");
    expect(text).not.toContain("进行中");
    expect(text).not.toContain("位成员");
    expect(count(text, "ensure-svc")).toBe(1);
    expect(renderCard([matched])).toContain("命令输出了正在等待的内容");
  });

  it("does not show the rest of a cut command as output", async () => {
    await i18n.changeLanguage("en");
    const text = renderCard([
      jobItem({ body: "Command: `cd /repo && ba\n\n_(Truncated to 300 chars.)_", truncated: true }),
    ]);
    expect(text).toContain("No output");
    expect(text).not.toContain("cd /repo");
  });

  it("localizes autopilot events sent to the secretary", async () => {
    await i18n.changeLanguage("zh-CN");
    const text = renderCard([
      item({
        kind: "schedule.result",
        sourceId: "autopilot:9",
        agentId: undefined,
        name: undefined,
        title: "Autopilot: ask_pending",
        body: "[Autopilot] kind=ask_pending issueId=github:a/b#1 seq=9 (use autopilot_status or autopilot_batches for details)",
      }),
    ]);
    expect(text).toContain("有问题等待回答");
    expect(text).toContain("github:a/b#1");
    expect(text).not.toContain("ask_pending");
  });

  it("localizes event notices and messages written for the lead", async () => {
    await i18n.changeLanguage("zh-CN");
    const event = (code: string, params: Record<string, unknown>) =>
      renderCard([noticeItem({ code, agents: [], params }, { sourceId: "event", name: undefined })]);
    expect(event("browserReady", { reason: "sign in" })).toContain("浏览器操作已完成，可以继续");
    expect(
      event("issueUpdated", { issueId: "#7", contentChanged: true, commentAuthors: ["ann", "bob"] }),
    ).toMatch(/Issue #7 有更新.*标题或描述已修改.*ann、bob/);
    const proposal = renderCard([
      item({
        kind: "secretary.update",
        agentId: undefined,
        name: undefined,
        status: "accepted",
        body: "- Decision: **accepted**",
        notice: { code: "proposalAccepted", agents: [], params: { proposal: "P", summary: "S" } },
      }),
    ]);
    expect(proposal).toContain("你已确认提案");
    expect(proposal).toContain("已确认");
    expect(proposal).not.toContain("Decision");

    const message = (body: string) => renderCard([item({ kind: "agent.message", body })]);
    expect(
      message('Subagent "a" (qa) requests approval for "bash". Decide as lead (approve or deny).'),
    ).toContain("请求批准操作：bash");
    const question = message(
      "Which one?\n\nReply via `write agent://agent_1` to answer and unblock this agent.",
    );
    expect(question).toContain("Which one?");
    expect(question).not.toContain("Reply via");
    const peer = message('[Intended for peer "bob" (agent_2)]\n\nPlease check');
    expect(peer).toContain("原本发给 bob");
    expect(peer).not.toContain("Intended");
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
    expect(renderCard([{ ...report, model: "openai/gpt-5" }])).toContain("GPT-5");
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
    expect(
      extractReportPreview(
        item({ body: '{"exitCode":0,"passed":true}' }),
        "",
        i18n.getFixedT("zh-CN"),
        undefined,
        "zh-CN",
      ),
    ).toBe(
      "退出码：0 · 通过：是",
    );
  });
});
