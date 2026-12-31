import type { ToolDisplayMetadata } from "@mira/tool-api";
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
  extractToolFileTarget,
} from "../src/lib/tool-display.ts";
import {
  humanizeIdentifier,
  resolveToolPresentation,
  splitReadableToolOutput,
} from "../src/lib/tool-presentation.ts";
import { resolveLocalizedText } from "../src/lib/localized-text.ts";
import type { ToolMetadataEntry } from "../src/store/tool-metadata-store.ts";

const ZH_STRINGS: Record<string, string> = {
  "stream.toolInterrupted": "已中断",
  "stream.boolYes": "是",
  "stream.boolNo": "否",
  "stream.toolVerb.read": "已读取",
  "stream.toolVerb.readRunning": "读取中",
  "stream.toolVerb.bash": "已执行命令",
  "stream.toolVerb.bashRunning": "执行命令中",
  "stream.toolVerb.mcp": "已调用",
  "stream.toolVerb.other": "已运行",
  "stream.toolVerb.wait": "已等待",
  "stream.toolVerb.waitRunning": "等待中",
};

const EN_STRINGS: Record<string, string> = {
  "stream.toolInterrupted": "Interrupted",
  "stream.boolYes": "Yes",
  "stream.boolNo": "No",
  "stream.toolVerb.read": "Analyzed",
  "stream.toolVerb.readRunning": "Reading",
  "stream.toolVerb.bash": "Ran command",
  "stream.toolVerb.bashRunning": "Running command",
  "stream.toolVerb.mcp": "Called",
  "stream.toolVerb.other": "Ran",
  "stream.toolVerb.wait": "Waited",
  "stream.toolVerb.waitRunning": "Waiting",
};

function makeT(dict: Record<string, string>): TFunction {
  return ((key: string) => dict[key] ?? key) as unknown as TFunction;
}

describe("tool-presentation", () => {
  it("resolves localized text with exact match, language prefix, and English fallback", () => {
    expect(resolveLocalizedText("Plain", "zh-CN")).toBe("Plain");
    expect(resolveLocalizedText({ "zh-CN": "认领", en: "Claim" }, "zh-CN")).toBe("认领");
    expect(resolveLocalizedText({ "zh-CN": "认领", en: "Claim" }, "zh")).toBe("认领");
    expect(resolveLocalizedText({ "zh-CN": "认领", en: "Claim" }, "en-US")).toBe("Claim");
    expect(resolveLocalizedText({ "zh-CN": "认领", en: "Claim" }, "ja")).toBe("Claim");
  });

  it("humanizes snake_case, camelCase, and kebab-case identifiers while preserving acronyms", () => {
    expect(humanizeIdentifier("create_issue")).toBe("Create Issue");
    expect(humanizeIdentifier("issueNumber")).toBe("Issue Number");
    expect(humanizeIdentifier("github_pr_url")).toBe("GitHub PR URL");
    expect(humanizeIdentifier("mcp-server-id")).toBe("MCP Server ID");
  });

  it("renders issue_claim in zh-CN and en with non-technical verb, title, summary, and args", () => {
    const input = {
      action: "handover",
      issueNumber: 901,
      branch: "e2e/claim-901-v2",
      force: true,
    };

    const zh = resolveToolPresentation("issue_claim", input, {
      locale: "zh-CN",
      t: makeT(ZH_STRINGS),
    });
    expect(zh.verb).toBe("已交接");
    expect(zh.title).toBe("Issue 认领");
    expect(zh.summary).toBe("#901 · e2e/claim-901-v2");
    expect(zh.args).toEqual([
      { key: "action", label: "操作", value: "交接认领", rawValue: "handover", monospace: false },
      { key: "issueNumber", label: "Issue", value: "#901", rawValue: "901", monospace: true },
      { key: "branch", label: "分支", value: "e2e/claim-901-v2", rawValue: "e2e/claim-901-v2", monospace: true },
      { key: "force", label: "强制执行", value: "是", rawValue: "true", monospace: false },
    ]);

    const zhRunning = resolveToolPresentation("issue_claim", input, {
      locale: "zh-CN",
      t: makeT(ZH_STRINGS),
      running: true,
    });
    expect(zhRunning.verb).toBe("交接中");

    const en = resolveToolPresentation("issue_claim", input, {
      locale: "en",
      t: makeT(EN_STRINGS),
    });
    expect(en.verb).toBe("Handed over");
    expect(en.title).toBe("Issue Claim");
    expect(en.summary).toBe("#901 · e2e/claim-901-v2");
    expect(en.args[0]?.label).toBe("Action");
    expect(en.args[0]?.value).toBe("Handover claim");
    expect(en.args[3]?.value).toBe("Yes");
  });

  it("prefers dynamic plugin display metadata from tools.list over fallback", () => {
    const dynamicDisplay: ToolDisplayMetadata = {
      title: { "zh-CN": "自定义工单", en: "Custom Ticket" },
      verb: { "zh-CN": "已同步", en: "Synced" },
      summaryArgs: ["ticketId"],
      args: {
        ticketId: { label: { "zh-CN": "工单号", en: "Ticket" }, prefix: "T-" },
        internalToken: { label: "Token", hidden: true },
      },
    };
    const registry: Record<string, ToolMetadataEntry> = {
      custom_ticket_sync: {
        name: "custom_ticket_sync",
        display: dynamicDisplay,
      },
    };

    const res = resolveToolPresentation(
      "custom_ticket_sync",
      { ticketId: "42", internalToken: "secret" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS), registry },
    );
    expect(res.verb).toBe("已同步");
    expect(res.title).toBe("自定义工单");
    expect(res.summary).toBe("T-42");
    expect(res.args).toHaveLength(1);
    expect(res.args[0]).toMatchObject({ label: "工单号", value: "T-42" });
  });

  it("humanizes unknown MCP tools and maps common argument keys", () => {
    const res = resolveToolPresentation(
      "mcp__linear__create_issue",
      { title: "Fix login", branch: "feat/login", limit: 10 },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(res.verb).toBe("已调用");
    expect(res.serverName).toBe("Linear");
    expect(res.title).toBe("Create Issue");
    expect(res.args.map((a) => a.label)).toEqual(["标题", "分支", "数量上限"]);
  });

  it("splits readable lead summary + trailing JSON output cleanly", () => {
    const sample =
      '已原子接手 #901 认领锁 (会话 01020304)\n{\n  "ok": true,\n  "claim": {\n    "issueNumber": 901\n  }\n}';
    const split = splitReadableToolOutput(sample);
    expect(split).not.toBeNull();
    expect(split?.summary).toBe("已原子接手 #901 认领锁 (会话 01020304)");
    expect(split?.rawJson).toContain('"issueNumber": 901');

    // Pure JSON should not be split
    expect(splitReadableToolOutput('{"ok": true}')).toBeNull();
    // Plain text without JSON should not be split
    expect(splitReadableToolOutput("line 1\nline 2")).toBeNull();
  });

  it("formats todo(list) and report_outcome(state=done) cleanly in zh-CN", () => {
    const todoRes = resolveToolPresentation(
      "todo",
      { action: "list" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(todoRes.verb).toBe("已查看");
    expect(todoRes.title).toBe("任务清单");
    expect(todoRes.args[0]).toMatchObject({ label: "操作", value: "查看清单" });

    const outcomeRes = resolveToolPresentation(
      "report_outcome",
      { state: "done", summary: "全部完成" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(outcomeRes.verb).toBe("已汇报");
    expect(outcomeRes.title).toBe("汇报结果");
    expect(outcomeRes.args[0]).toMatchObject({ label: "状态", value: "已完成" });
  });

  it("assigns semantic icons and directory verb for directory reads and virtual resources", () => {
    const dirRes = resolveToolPresentation(
      "read",
      { path: "demo-store" },
      {
        locale: "zh-CN",
        t: makeT(ZH_STRINGS),
        output: {
          content: [{ type: "text", text: "demo-store\n  - src/" }],
          details: { isDirectory: true },
        },
      },
    );
    expect(dirRes.verb).toBe("已查看");
    expect(dirRes.title).toBe("查看目录");
    expect(dirRes.icon).toBe("folder");

    const issueRes = resolveToolPresentation(
      "read",
      { path: "issue://2547" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(issueRes.verb).toBe("已查看");
    expect(issueRes.icon).toBe("issue");
    expect(issueRes.summary).toBe("#2547");

    const prRes = resolveToolPresentation(
      "read",
      { path: "pr://196" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(prRes.icon).toBe("pr");
    expect(prRes.summary).toBe("#196");

    const gitRes = resolveToolPresentation(
      "read",
      { path: "git://status" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(gitRes.icon).toBe("git");

    const todoRes = resolveToolPresentation(
      "todo",
      { action: "list" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(todoRes.icon).toBe("todo");
  });

  it("identifies SKILL.md files and skill:// URIs with skill icon, verb, name, and description", () => {
    const skillPath = "/Users/me/.mira/skills/deploy-helper/SKILL.md";
    const skillOutput = {
      content: [
        {
          type: "text",
          text: [
            "1|---",
            "2|name: deploy-helper",
            "3|description: Manage local services and status",
            "4|---",
            "5|# Deploy Helper",
          ].join("\n"),
        },
      ],
    };

    const fileTarget = extractToolFileTarget("read", { path: skillPath }, undefined, skillOutput);
    expect(fileTarget?.semanticKind).toBe("skill");
    expect(fileTarget?.semanticLabel).toBe("deploy-helper");
    expect(fileTarget?.semanticDescription).toBe("Manage local services and status");

    const zhRead = resolveToolPresentation(
      "read",
      { path: skillPath },
      { locale: "zh-CN", t: makeT(ZH_STRINGS), output: skillOutput },
    );
    expect(zhRead.verb).toBe("已读取技能");
    expect(zhRead.title).toBe("技能");
    expect(zhRead.icon).toBe("skill");
    expect(zhRead.summary).toBe("deploy-helper");

    const enRunning = resolveToolPresentation(
      "read",
      { path: ".claude/skills/release-check/SKILL.md" },
      { locale: "en", t: makeT(EN_STRINGS), running: true },
    );
    expect(enRunning.verb).toBe("Reading skill");
    expect(enRunning.title).toBe("Skill");
    expect(enRunning.icon).toBe("skill");
    expect(enRunning.summary).toBe("release-check");

    const virtualSkill = resolveToolPresentation(
      "read",
      { path: "skill://deploy-helper" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(virtualSkill.verb).toBe("已读取技能");
    expect(virtualSkill.icon).toBe("skill");
    expect(virtualSkill.summary).toBe("deploy-helper");
  });

  it("identifies custom command markdown files and clarifies bash command verbs", () => {
    const cmdTarget = extractToolFileTarget(
      "read",
      { path: "/Users/me/.mira/commands/git/commit.md" },
    );
    expect(cmdTarget?.semanticKind).toBe("command");
    expect(cmdTarget?.semanticLabel).toBe("/git:commit");

    const zhCmd = resolveToolPresentation(
      "read",
      { path: ".claude/commands/review.md" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(zhCmd.verb).toBe("已读取命令");
    expect(zhCmd.title).toBe("命令");
    expect(zhCmd.icon).toBe("command");
    expect(zhCmd.summary).toBe("/review");

    const zhBash = resolveToolPresentation(
      "bash",
      { command: "demo-ctl status" },
      { locale: "zh-CN", t: makeT(ZH_STRINGS) },
    );
    expect(zhBash.verb).toBe("已执行命令");
    expect(zhBash.summary).toBe("demo-ctl status");

    const enBash = resolveToolPresentation(
      "bash",
      { command: "demo-ctl status" },
      { locale: "en", t: makeT(EN_STRINGS), running: true },
    );
    expect(enBash.verb).toBe("Running command");
  });

  it("localizes classified tool aliases instead of falling back to raw tool keys", () => {
    const cases: readonly [string, string, string][] = [
      ["run_command", "终端命令", "Terminal"],
      ["apply_patch", "编辑文件", "Edit File"],
      ["write_to_file", "写入文件", "Write File"],
      ["replace_file_content", "编辑文件", "Edit File"],
      ["multi_replace_file_content", "编辑文件", "Edit File"],
      ["delete_file", "删除文件", "Delete File"],
      ["grep_search", "代码检索", "Search Code"],
      ["find_by_name", "查找文件", "Find Files"],
      ["list_dir", "查看目录", "List Directory"],
      ["search_web", "网页搜索", "Web Search"],
      ["webfetch", "访问网页", "Fetch Web"],
      ["read_url_content", "访问网页", "Fetch Web"],
      ["invoke_subagent", "子代理", "Subagent"],
    ];

    for (const [toolName, expectedZh, expectedEn] of cases) {
      const zh = resolveToolPresentation(toolName, {}, { locale: "zh-CN", t: makeT(ZH_STRINGS) });
      const en = resolveToolPresentation(toolName, {}, { locale: "en", t: makeT(EN_STRINGS) });
      expect(zh.title).toBe(expectedZh);
      expect(en.title).toBe(expectedEn);
      expect(zh.title).not.toBe(toolName);
      expect(en.title).not.toBe(toolName);
    }
  });
});
