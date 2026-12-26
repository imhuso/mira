import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import {
  TeamPlanStreamCard,
  extractTeamPlanFallbackManifest,
  isTeamPlanWriteTool,
} from "../src/components/stream/TeamPlanStreamCard.tsx";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import { useAgentHubStore } from "../src/store/agent-hub-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

// These cases cover expanded card content, so render in detailed mode.
Object.assign(useSettingsStore.getInitialState(), { compactStream: false });

function setHubState(patch: Partial<ReturnType<typeof useAgentHubStore.getState>>): void {
  Object.assign(useAgentHubStore.getInitialState(), patch);
  useAgentHubStore.setState(patch);
}

function setSessionState(patch: Partial<ReturnType<typeof useSessionStore.getState>>): void {
  Object.assign(useSessionStore.getInitialState(), patch);
  useSessionStore.setState(patch);
}

afterEach(() => {
  setHubState({
    agents: [],
    alerts: [],
    planBySession: {},
    timelineBySession: {},
  });
  setSessionState({
    activeSessionId: null,
    sessions: [],
  });
});

describe("TeamPlanStreamCard & ToolGroup team://plan integration", () => {
  it("detects write('team://plan', ...) tools and parses fallback manifest", () => {
    expect(
      isTeamPlanWriteTool({
        name: "write",
        input: { path: "team://plan", content: '{"goal":{"title":"统一日志级别"},"threads":[]}' },
      }),
    ).toBe(true);
    expect(
      isTeamPlanWriteTool({
        name: "write",
        input: { path: "src/index.ts", content: "export {};" },
      }),
    ).toBe(false);

    const parsed = extractTeamPlanFallbackManifest(
      {
        path: "team://plan",
        content: JSON.stringify({
          goal: { title: "统一错误日志级别" },
          threads: [
            { id: "mall-log", title: "商城服务降级日志", tasks: ["编码-商城日志"] },
            { id: "auth-log", title: "鉴权服务拒绝日志", tasks: ["编码-鉴权日志"] },
          ],
        }),
      },
      "sess_1",
    );
    expect(parsed?.goal.title).toBe("统一错误日志级别");
    expect(parsed?.threads).toHaveLength(2);
  });

  it("renders live outcome threads in ToolGroup without raw JSON diff dump", async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");

    setSessionState({
      activeSessionId: "sess_team_1",
      sessions: [
        {
          id: "sess_team_1",
          runtimeId: "pi",
          cwd: "/repo",
          status: "running",
          createdAt: 1,
          lastActiveAt: 2,
          permissionMode: "auto",
        },
      ],
    });

    setHubState({
      planBySession: {
        sess_team_1: {
          version: 1,
          sessionId: "sess_team_1",
          goal: { title: "并发推进商城与鉴权日志分级" },
          threads: [
            { id: "mall-log", title: "商城服务日志分级", tasks: ["编码-商城日志"] },
            { id: "auth-log", title: "鉴权服务日志分级", tasks: ["编码-鉴权日志"] },
          ],
          updatedAt: 10,
        },
      },
      agents: [
        {
          id: "agent_1",
          name: "编码-商城日志",
          parentSessionId: "sess_team_1",
          threadId: "mall-log",
          role: "coder",
          status: "idle",
          assignment: "fix mall log",
          yieldData: { summary: "done" },
          requestCount: 12,
          tokens: 1000,
          cost: 0.01,
          linesAdded: 10,
          linesRemoved: 4,
          continuationCount: 0,
          startedAt: 1,
          lastActivityAt: 2,
          depth: 1,
        },
        {
          id: "agent_2",
          name: "编码-鉴权日志",
          parentSessionId: "sess_team_1",
          threadId: "auth-log",
          role: "coder",
          status: "running",
          assignment: "fix auth log",
          requestCount: 5,
          tokens: 500,
          cost: 0.005,
          linesAdded: 0,
          linesRemoved: 0,
          continuationCount: 0,
          startedAt: 1,
          lastActivityAt: 2,
          depth: 1,
        },
      ],
    });

    const toolInput = {
      path: "team://plan",
      content: JSON.stringify({
        goal: { title: "并发推进商城与鉴权日志分级" },
        threads: [
          { id: "mall-log", title: "商城服务日志分级", tasks: ["编码-商城日志"] },
          { id: "auth-log", title: "鉴权服务日志分级", tasks: ["编码-鉴权日志"] },
        ],
      }),
    };

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ToolGroup
          groupId="tg_plan"
          tools={[
            {
              id: "tc_plan_1",
              name: "write",
              status: "done",
              input: toolInput,
              output: { ok: true },
            },
          ]}
        />
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="team-plan-stream-card"');
    expect(html).toContain("并发推进商城与鉴权日志分级");
    expect(html).toContain("商城服务日志分级");
    expect(html).toContain("鉴权服务日志分级");
    expect(html).toContain("1/2 完成");
    expect(html).toContain("查看看板");
    // Must not render raw JSON manifest dump as an inline code edit card
    expect(html).not.toContain("&quot;threads&quot;:");
  });

  it("falls back to write tool JSON input before planBySession store hydrates", async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TeamPlanStreamCard disclosureId="plan"
          toolInput={{
            path: "team://plan",
            content: JSON.stringify({
              goal: { title: "双模块垂直切片改造" },
              threads: [{ id: "slice-a", title: "模块 A 改造", tasks: ["编码-A"] }],
            }),
          }}
        />
      </I18nextProvider>,
    );

    expect(html).toContain("双模块垂直切片改造");
    expect(html).toContain("模块 A 改造");
    expect(html).toContain("0/1 完成");
    expect(html).toContain("主线");
    expect(html).toContain("时间线");
  });

  it("renders SegmentedControl tabs in both zh-CN and en, with fixed-height timeline rows and distinct badges", async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");

    setSessionState({
      activeSessionId: "sess_timeline_1",
      sessions: [
        {
          id: "sess_timeline_1",
          runtimeId: "pi",
          cwd: "/repo",
          status: "running",
          createdAt: 1,
          lastActiveAt: 2,
          permissionMode: "auto",
        },
      ],
    });

    setHubState({
      planBySession: {
        sess_timeline_1: {
          version: 1,
          sessionId: "sess_timeline_1",
          goal: { title: "商城订单与鉴权契约联调" },
          threads: [
            { id: "order-api", title: "订单接口改造", tasks: ["coder-order"] },
          ],
          contracts: [
            {
              id: "order-schema",
              title: "订单响应契约",
              body: "export interface OrderDTO { id: string; }",
              owners: ["coder-order"],
              version: 2,
              updatedAt: 1_700_000_001_000,
            },
          ],
          updatedAt: 1_700_000_005_000,
        },
      },
      agents: [
        {
          id: "agent_order",
          name: "coder-order",
          parentSessionId: "sess_timeline_1",
          childSessionId: "sess_child_order",
          threadId: "order-api",
          role: "coder",
          status: "running",
          assignment: "implement order DTO",
          requestCount: 4,
          tokens: 400,
          cost: 0.004,
          linesAdded: 24,
          linesRemoved: 3,
          continuationCount: 1,
          startedAt: 1_700_000_000_000,
          lastActivityAt: 1_700_000_004_000,
          depth: 1,
        },
      ],
      timelineBySession: {
        sess_timeline_1: [
          {
            at: 1_700_000_001_000,
            kind: "contract",
            from: "coder-order",
            summary: "订单响应契约 · v2",
            ref: "order-schema",
          },
          {
            at: 1_700_000_002_000,
            kind: "fix",
            from: "reviewer-order",
            to: "coder-order",
            summary: "补充空指针判空与错误码映射",
            ref: "agent_order",
          },
          {
            at: 1_700_000_003_000,
            kind: "escalate",
            from: "reviewer-order",
            to: "主控",
            summary: "契约字段变更涉及跨模块决策",
            ref: "agent_order",
          },
        ],
      },
    });

    const zhHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TeamPlanStreamCard disclosureId="plan"
          initialTab="timeline"
          onOpenSession={() => {}}
        />
      </I18nextProvider>,
    );

    // Header stays fixed h-8 (32px) & 390x844 compact-friendly
    expect(zhHtml).toContain("flex h-8 items-center justify-between");
    expect(zhHtml).toContain("min-w-0 flex-1 truncate");
    expect(zhHtml).toContain("text-[11px] tabular-nums text-[var(--fg-subtle)]");
    expect(zhHtml).toContain("主线");
    expect(zhHtml).toContain("时间线");

    // Fixed-height scrollable timeline container (zero layout jump, zero Box-in-Box nested cards)
    expect(zhHtml).toContain('data-testid="team-plan-timeline"');
    expect(zhHtml).toContain("h-[220px] divide-y divide-[var(--border)] overflow-y-auto overscroll-contain");
    expect(zhHtml).not.toContain("rounded-lg border");

    // Distinct badges for contract (契约), fix (直返), and escalate (上交)
    expect(zhHtml).toContain('data-timeline-kind="contract"');
    expect(zhHtml).toContain("契约");
    expect(zhHtml).toContain('data-timeline-kind="fix"');
    expect(zhHtml).toContain("直返");
    expect(zhHtml).toContain("var(--warning)");
    expect(zhHtml).toContain("reviewer-order → coder-order");
    expect(zhHtml).toContain('data-timeline-kind="escalate"');
    expect(zhHtml).toContain("上交");
    expect(zhHtml).toContain("var(--danger)");

    // Switch to English and verify bilingual labels
    await ensureLanguageLoaded("en");
    await i18n.changeLanguage("en");

    const enHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TeamPlanStreamCard disclosureId="plan" initialTab="timeline" />
      </I18nextProvider>,
    );

    expect(enHtml).toContain("Threads");
    expect(enHtml).toContain("Timeline");
    expect(enHtml).toContain("Contract");
    expect(enHtml).toContain("Direct fix");
    expect(enHtml).toContain("Escalated");

    await i18n.changeLanguage("zh-CN");
  });

  it("synthesizes fallback timeline from sessionAgents and contracts before timelineBySession hydrates, and renders contracts-only plans", async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");

    setSessionState({
      activeSessionId: "sess_fallback_tl",
      sessions: [
        {
          id: "sess_fallback_tl",
          runtimeId: "pi",
          cwd: "/repo",
          status: "running",
          createdAt: 1,
          lastActiveAt: 2,
          permissionMode: "auto",
        },
      ],
    });

    setHubState({
      planBySession: {
        sess_fallback_tl: {
          version: 1,
          sessionId: "sess_fallback_tl",
          goal: { title: "共享契约先行对齐" },
          threads: [],
          contracts: [
            {
              id: "auth-token",
              title: "鉴权令牌结构",
              body: "type Token = string;",
              owners: ["architect"],
              version: 1,
              updatedAt: 1_700_000_010_000,
            },
          ],
          updatedAt: 1_700_000_010_000,
        },
      },
      agents: [
        {
          id: "ag_1",
          name: "coder-auth",
          parentSessionId: "sess_fallback_tl",
          role: "coder",
          status: "idle",
          assignment: "对齐鉴权中间件令牌解析",
          yieldData: { summary: "已完成令牌解析与单测" },
          requestCount: 3,
          tokens: 300,
          cost: 0.003,
          linesAdded: 15,
          linesRemoved: 2,
          continuationCount: 0,
          startedAt: 1_700_000_011_000,
          endedAt: 1_700_000_015_000,
          lastActivityAt: 1_700_000_015_000,
          depth: 1,
        },
      ],
    });

    // Note: threads is empty, so card renders because contracts/timelineEvents > 0 and defaults to timeline tab
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TeamPlanStreamCard disclosureId="plan" />
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="team-plan-stream-card"');
    expect(html).toContain('data-testid="team-plan-timeline"');
    expect(html).toContain("契约");
    expect(html).toContain("鉴权令牌结构 · v1");
    expect(html).toContain("派活");
    expect(html).toContain("交付");
    expect(html).toContain("已完成令牌解析与单测");
  });
});
