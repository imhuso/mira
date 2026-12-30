import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { AutomationDetailView } from "../src/components/automations/AutomationDetailView.tsx";
import { AutomationSourceFields } from "../src/components/automations/AutomationSourceFields.tsx";
import { AutomationsPanel } from "../src/components/automations/AutomationsPanel.tsx";
import { CommandArgsForm } from "../src/components/automations/CommandArgsForm.tsx";
import { parseCommandArgFields } from "../src/components/automations/command-args.ts";
import { AutomationSettingsTab } from "../src/components/settings/AutomationSettingsTab.tsx";
import {
  buildAutomationSavePayload,
  buildTriggerFromForm,
  createFormStateFromTemplate,
} from "../src/components/automations/automation-form-state.ts";
import {
  AUTOMATION_TEMPLATES,
  describeActionBadge,
  describePluginOwner,
  extractDefaultSourceConfig,
  insertTokenAtSelection,
  parseSourceSchemaFields,
  resolveCommandArgOptionLabel,
  resolveCommandDisplayDescription,
  resolveCommandDisplayLabel,
  resolveSourceDisplayDescription,
  resolveSourceDisplayTitle,
} from "../src/components/automations/automation-helpers.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  type AutomationSourceView,
  type AutomationView,
  useAutomationsStore,
} from "../src/store/automations-store.ts";

const GITHUB_SOURCE: AutomationSourceView = {
  id: "github.issues.new",
  pluginId: "github-issues",
  title: "GitHub 新 Issue",
  description: "同步并筛选可开工的新 Issue",
  scope: "project",
  configSchema: {
    type: "object",
    properties: {
      labels: {
        type: "array",
        items: { type: "string" },
        default: ["mira:auto"],
      },
      excludeLabels: {
        type: "array",
        items: { type: "string" },
        default: [],
      },
      assignee: {
        type: "string",
      },
      authors: {
        type: "array",
        items: { type: "string" },
        default: [],
      },
    },
  },
};

function buildSampleAutomation(overrides: Partial<AutomationView> = {}): AutomationView {
  return {
    id: "auto_1",
    name: "GitHub 新 Issue 自动开工",
    scope: { kind: "project", projectId: "proj_demo", cwd: "/tmp/demo" },
    enabled: false,
    trigger: { kind: "interval", everySeconds: 600 },
    source: {
      id: "github.issues.new",
      config: { labels: ["mira:auto"], authors: ["OWNER"] },
    },
    action: {
      kind: "command",
      command: "github.start",
      args: { number: "{{item.data.number}}" },
    },
    policy: {
      overlap: "skip",
      catchUp: "once",
      jitterSeconds: 0,
      maxItemsPerRun: 1,
      maxActiveSessions: 2,
      runTimeoutMinutes: 180,
      maxConsecutiveFailures: 3,
      baseline: "skip-existing",
      notify: { on: ["failed"] },
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    state: {
      consecutiveFailures: 0,
      baselineDone: true,
    },
    sourcePluginId: "github-issues",
    actionPluginId: "core",
    activeSessions: 2,
    maxActiveSessions: 3,
    ...overrides,
  };
}

describe("Automations panel, helpers, and workbench UX", () => {
  afterEach(() => {
    const clean = {
      automations: [],
      sources: [],
      runsByAutomation: {},
      runningIds: [],
      pausedAll: false,
    };
    Object.assign(useAutomationsStore.getInitialState(), clean);
    useAutomationsStore.setState(clean);
  });

  it("parses JSON Schema source fields and extracts defaults", () => {
    const fields = parseSourceSchemaFields(GITHUB_SOURCE.configSchema);
    expect(fields?.map((f) => `${f.key}:${f.kind}`)).toEqual([
      "labels:string-array",
      "excludeLabels:string-array",
      "assignee:string",
      "authors:string-array",
    ]);

    const defaults = extractDefaultSourceConfig(GITHUB_SOURCE.configSchema);
    expect(defaults).toEqual({
      labels: ["mira:auto"],
      excludeLabels: [],
      authors: [],
    });
  });

  it("inserts template variables cleanly at cursor position with smart spacing", () => {
    const res1 = insertTokenAtSelection("Summarize", "{{today}}", 9, 9);
    expect(res1.nextText).toBe("Summarize {{today}}");

    const res2 = insertTokenAtSelection("Hello world", "{{item.key}}", 5, 6);
    expect(res2.nextText).toBe("Hello {{item.key}} world");
  });

  it("resolves friendly source and action labels instead of raw technical IDs", async () => {
    await i18n.changeLanguage("zh-CN");
    const t = i18n.t.bind(i18n);
    const plugins = [
      {
        id: "github-issues",
        name: "GitHub Issues",
        locales: { "zh-CN": { name: "GitHub Issues 看板" } },
      },
    ];
    expect(resolveSourceDisplayTitle("github.issues.new", [GITHUB_SOURCE], t)).toBe(
      "GitHub 新 Issue",
    );
    expect(resolveSourceDisplayTitle("github.issues.triage", [], t)).toBe("GitHub 待复核 Issue");
    expect(describePluginOwner("github-issues", plugins, t)).toBe("GitHub Issues 看板");
    expect(describePluginOwner("core", plugins, t)).toBe("内置");
    expect(describePluginOwner("custom-third-party", plugins, t)).toBe("custom-third-party");
    expect(describeActionBadge({ kind: "command", command: "github.start", args: {} }, t)).toBe(
      t("automations.action.githubStart"),
    );
    expect(describeActionBadge({ kind: "command", command: "github.triage", args: {} }, t)).toBe(
      "自动复核",
    );

    await i18n.changeLanguage("en");
    expect(resolveSourceDisplayTitle("github.issues.new", [GITHUB_SOURCE], t)).toBe(
      "New GitHub Issues",
    );
    expect(resolveSourceDisplayTitle("github.issues.triage", [], t)).toBe("GitHub Triage Issues");
    expect(resolveSourceDisplayDescription(GITHUB_SOURCE, t)).toContain("Syncs repository issues");
    expect(describePluginOwner("github-issues", plugins, t)).toBe("GitHub Issues");
    expect(describeActionBadge({ kind: "command", command: "github.triage", args: {} }, t)).toBe(
      "Auto-Triage",
    );
  });

  it("renders onboarding template cards in empty state and hides inline template wall when items exist", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationsPanel, {
          mode: "project",
          projectPath: "/tmp/demo",
          projectName: "demo",
          onJumpToSession: () => {},
        }),
      ),
    );
    expect(emptyHtml).toMatch(/Start from a template|从模板快速创建/);

    const populated = {
      sources: [GITHUB_SOURCE],
      automations: [buildSampleAutomation()],
    };
    Object.assign(useAutomationsStore.getInitialState(), populated);
    useAutomationsStore.setState(populated);

    const populatedHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationsPanel, {
          mode: "project",
          projectPath: "/tmp/demo",
          projectName: "demo",
          onJumpToSession: () => {},
        }),
      ),
    );
    // Friendly source badge shown instead of raw "github.issues.new"
    expect(populatedHtml).toMatch(/New GitHub Issues|GitHub 新 Issue/);
    expect(populatedHtml).not.toContain(">github.issues.new<");
    // Disabled state clearly surfaced on muted row
    expect(populatedHtml).toMatch(/Disabled|已停用/);
    // Inline 4-card template wall is NOT rendered above the list
    expect(populatedHtml).not.toMatch(/Every Monday at 10:00|每周一 10:00 检查过期依赖/);
  });

  it("tells a hosting pause apart from a manual pause on the list row", async () => {
    await i18n.changeLanguage("en");
    const renderRow = (pausedReason: "autopilot" | "manual") => {
      const state = {
        sources: [GITHUB_SOURCE],
        automations: [
          buildSampleAutomation({
            state: { consecutiveFailures: 0, baselineDone: true, pausedReason },
          }),
        ],
      };
      Object.assign(useAutomationsStore.getInitialState(), state);
      useAutomationsStore.setState(state);
      const html = renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(AutomationsPanel, {
            mode: "project",
            projectPath: "/tmp/demo",
            projectName: "demo",
            onJumpToSession: () => {},
          }),
        ),
      );
      return html.match(/<li [^>]*data-flip-id="auto_1".*?<\/li>/s)?.[0] ?? "";
    };
    const hostingHint = i18n.t("automations.pausedAutopilotHint");
    const disabledLabel = i18n.t("automations.disabledLabel");

    const hosted = renderRow("autopilot");
    expect(hosted).toContain(hostingHint);
    expect(hosted).not.toContain(disabledLabel);

    const manual = renderRow("manual");
    expect(manual).toContain(disabledLabel);
    expect(manual).not.toContain(hostingHint);
  });

  it("renders structured source fields and detail workbench tabs", () => {
    const sourceHtml = renderToStaticMarkup(
      createElement(AutomationSourceFields, {
        source: GITHUB_SOURCE,
        configJson: JSON.stringify({
          labels: ["mira:auto"],
          authors: ["OWNER", "MEMBER"],
        }),
        onChangeConfigJson: () => {},
      }),
    );
    expect(sourceHtml).toContain("mira:auto");
    expect(sourceHtml).toMatch(/Owner|仓库所有者/);

    const detailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationDetailView, {
          editing: buildSampleAutomation({ enabled: true }),
          initialTemplate: AUTOMATION_TEMPLATES[0]!,
          duplicateFrom: null,
          lockedScope: { kind: "project", cwd: "/tmp/demo" },
          sources: [GITHUB_SOURCE],
          runs: [],
          isRunningNow: false,
          onBack: () => {},
          onSaved: () => {},
          onRunNow: () => {},
          onCancelRun: () => {},
          onRefreshRuns: () => {},
          onResetSeen: async () => 0,
          onRequestDelete: () => {},
          onJumpToSession: () => {},
        }),
      ),
    );
    expect(detailHtml).toMatch(/Configuration|规则配置/);
    expect(detailHtml).toMatch(/Run History|运行历史/);
  });

  it("keeps github-auto-start deliveryTarget structured in form state and defaults to pr", () => {
    const ghTpl = AUTOMATION_TEMPLATES.find((tpl) => tpl.id === "github-auto-start")!;
    const t = i18n.t.bind(i18n);
    const form = createFormStateFromTemplate(ghTpl, t);
    expect(form.commandName).toBe("github.start");
    expect(form.commandRawMode).toBe(false);
    expect(form.commandArgs.deliveryTarget).toBe("pr");

    const built = buildAutomationSavePayload(
      { ...form, commandArgs: { ...form.commandArgs, deliveryTarget: "auto" } },
      buildTriggerFromForm(form),
      { kind: "project", cwd: "/tmp/demo" },
      null,
      t,
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.action).toEqual({
        kind: "command",
        command: "github.start",
        args: {
          number: "{{item.data.number}}",
          deliveryTarget: "auto",
        },
      });
    }
  });

  it("renders enabled automations ahead of disabled automations with FLIP data attributes", () => {
    const disabledEarly = buildSampleAutomation({
      id: "auto_disabled_early",
      name: "Disabled Early Task",
      enabled: false,
      createdAt: 1_700_000_000_000,
    });
    const enabledLate = buildSampleAutomation({
      id: "auto_enabled_late",
      name: "Enabled Late Task",
      enabled: true,
      createdAt: 1_700_000_050_000,
    });

    const state = {
      sources: [GITHUB_SOURCE],
      automations: [disabledEarly, enabledLate],
    };
    Object.assign(useAutomationsStore.getInitialState(), state);
    useAutomationsStore.setState(state);

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationsPanel, {
          mode: "project",
          projectPath: "/tmp/demo",
          projectName: "demo",
          onJumpToSession: () => {},
        }),
      ),
    );

    const enabledIdx = html.indexOf('data-flip-id="auto_enabled_late"');
    const disabledIdx = html.indexOf('data-flip-id="auto_disabled_early"');
    expect(enabledIdx).toBeGreaterThan(-1);
    expect(disabledIdx).toBeGreaterThan(enabledIdx);
    expect(html).toContain('data-flip-state="on"');
    expect(html).toContain('data-flip-state="off"');
  });

  it("renders weighted usage wording, breakdown toggle, and cache weight inputs in AutomationSettingsTab", () => {
    const state = {
      budget: {
        day: "2026-12-06",
        weights: { cacheRead: 0.1, cacheWrite: 1.25 },
        global: {
          used: 1234,
          breakdown: {
            inputTokens: 500,
            outputTokens: 300,
            cacheReadTokens: 1000,
            cacheWriteTokens: 200,
          },
        },
        automations: [],
      },
    };
    Object.assign(useAutomationsStore.getInitialState(), state);
    useAutomationsStore.setState(state);

    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AutomationSettingsTab)),
    );

    expect(html).toMatch(/Weighted usage \(cache-adjusted\)|计费用量（已折算缓存）/);
    expect(html).toMatch(/Show raw token breakdown|展开原始分项明细/);
    expect(html).toContain('placeholder="0.1"');
    expect(html).toContain('placeholder="1.25"');
  });

  it("renders humanized failure reason directly on failed automation list rows and detail banner", async () => {
    await i18n.changeLanguage("zh-CN");
    const rawError =
      '单次指定主控模型（"magpie/group/deepseek-v4.1-flash"）默认关闭（session.leadModelOverride.enabled=false）。';
    const failedAuto = buildSampleAutomation({
      id: "auto_failed_display",
      name: "反馈 Issue 自动复核",
      enabled: true,
      lastRun: {
        id: "run_fail_1",
        automationId: "auto_failed_display",
        trigger: "schedule",
        status: "error",
        startedAt: 1_700_000_000_000,
        finishedAt: 1_700_000_008_000,
        items: [],
        sessionIds: [],
        error: rawError,
      },
    });
    const state = {
      automations: [failedAuto],
      sources: [GITHUB_SOURCE],
      runsByAutomation: { [failedAuto.id]: [failedAuto.lastRun!] },
      runningIds: [],
      pausedAll: false,
    };
    Object.assign(useAutomationsStore.getInitialState(), state);
    useAutomationsStore.setState(state);

    const listHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationsPanel, {
          mode: "project",
          projectPath: "/tmp/demo",
          projectName: "demo",
          onJumpToSession: () => {},
        }),
      ),
    );

    expect(listHtml).toContain("上次失败");
    expect(listHtml).toContain("该模型不在主控候选列表中");
    expect(listHtml).not.toContain("session.leadModelOverride");

    const detailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationDetailView, {
          editing: failedAuto,
          initialTemplate: null,
          duplicateFrom: null,
          initialTab: "config",
          lockedScope: { kind: "project", cwd: "/tmp/demo" },
          sources: [GITHUB_SOURCE],
          runs: [failedAuto.lastRun!],
          isRunningNow: false,
          onBack: () => {},
          onSaved: () => {},
          onRunNow: () => {},
          onCancelRun: () => {},
          onRefreshRuns: () => {},
          onResetSeen: async () => 0,
          onJumpToSession: () => {},
          onRequestDelete: () => {},
        }),
      ),
    );

    expect(detailHtml).toContain("该模型不在主控候选列表中");
    expect(detailHtml).toContain("详细信息");
    expect(detailHtml).toContain("session.leadModelOverride.enabled=false");
  });

  it("localizes command labels, descriptions, arg fields, and enum options in zh-CN and en", async () => {
    const t = i18n.t.bind(i18n);
    const triageFields = parseCommandArgFields({
      type: "object",
      required: ["number"],
      properties: {
        number: { type: "integer", description: "GitHub issue number" },
        teamMode: { type: "boolean", description: "Enable or disable Team Mode" },
        shape: {
          type: "string",
          enum: ["solo", "delegate", "boost"],
          description: "Optional explicit team shape",
        },
        askStart: { type: "boolean", description: "Whether to ask the user" },
      },
    })!;

    await i18n.changeLanguage("zh-CN");
    expect(resolveCommandDisplayLabel("github.triage", t)).toBe("GitHub Issue 复核");
    expect(resolveCommandDisplayDescription("github.triage", "English fallback", t)).toContain(
      "复核会话",
    );
    expect(resolveCommandArgOptionLabel("shape", "boost", t)).toBe("深度协作");

    const zhFormHtml = renderToStaticMarkup(
      createElement(CommandArgsForm, {
        commandId: "github.triage",
        fields: triageFields,
        args: { number: "{{item.data.number}}", shape: "boost" },
        onChange: () => {},
      }),
    );
    expect(zhFormHtml).toContain("Issue 编号");
    expect(zhFormHtml).toContain("团队协作模式");
    expect(zhFormHtml).toContain("协作形态");
    expect(zhFormHtml).toContain("深度协作");
    expect(zhFormHtml).toContain("复核后询问开工");
    expect(zhFormHtml).not.toContain("Enable or disable Team Mode");
    expect(zhFormHtml).not.toContain("Whether to ask the user");

    const severitySource: AutomationSourceView = {
      id: "sample.findings",
      pluginId: "sample",
      title: "示例来源",
      description: "中文描述",
      scope: "global",
      configSchema: {
        type: "object",
        properties: {
          minSeverity: {
            type: "string",
            enum: ["low", "medium", "high"],
            default: "low",
          },
        },
      },
    };
    const zhSourceHtml = renderToStaticMarkup(
      createElement(AutomationSourceFields, {
        source: severitySource,
        configJson: JSON.stringify({ minSeverity: "medium" }),
        onChangeConfigJson: () => {},
      }),
    );
    expect(zhSourceHtml).toContain("最低严重度");
    expect(zhSourceHtml).toContain(">低<");
    expect(zhSourceHtml).toContain(">中<");
    expect(zhSourceHtml).toContain(">高<");

    await i18n.changeLanguage("en");
    const enSourceHtml = renderToStaticMarkup(
      createElement(AutomationSourceFields, {
        source: severitySource,
        configJson: JSON.stringify({ minSeverity: "medium" }),
        onChangeConfigJson: () => {},
      }),
    );
    expect(enSourceHtml).toContain("Minimum severity");
    expect(enSourceHtml).toContain(">Low<");
    expect(enSourceHtml).toContain(">Medium<");
    expect(enSourceHtml).toContain(">High<");
  });
});
