import type { UiLanguage } from "@mira/ui-api";

export interface IssueBoardPromptLocale {
  readonly emptyBody: string;
  readonly additionalRequirementsHeading: string;
  readonly listSeparator: string;
  readonly workOnIssueHeading: (key: string, title: string) => string;
  readonly sourceLine: (providerLabel: string, id: string) => string;
  readonly projectDirLine: (cwd: string) => string;
  readonly labelsPrefix: string;
  readonly parentIssuePrefix: string;
  readonly dependsOnPrefix: string;
  readonly issueBodyHeading: string;
  readonly recentCommentsHeading: string;
  readonly howToWorkLines: (key: string) => readonly string[];
  readonly triageHeading: (key: string, title: string) => string;
  readonly linkLine: (url: string) => string;
  readonly triageScopeLines: (marker: string) => readonly string[];
}

export const ISSUE_BOARD_PROMPT_LOCALES: Readonly<
  Record<UiLanguage, IssueBoardPromptLocale>
> = {
  zh: {
    emptyBody: "（需求正文为空，请根据标题理解需求。）",
    additionalRequirementsHeading: "## 补充要求",
    listSeparator: "、",
    workOnIssueHeading: (key, title) => `请处理需求 #${key}：${title}`,
    sourceLine: (providerLabel, id) => `来源：${providerLabel}（编号 ${id}）`,
    projectDirLine: (cwd) => `项目目录：${cwd}`,
    labelsPrefix: "标签：",
    parentIssuePrefix: "上级需求：",
    dependsOnPrefix: "依赖需求：",
    issueBodyHeading: "## 需求正文",
    recentCommentsHeading: "## 最近评论",
    howToWorkLines: (key) => [
      "## 工作方式",
      "",
      "- 先了解项目约定和相关代码，再开始实现；不要改动与需求无关的内容。",
      "- 完成后运行相关检查与测试，确认结果。",
      `- 在需求下追加评论说明做了什么、如何验证；然后用需求命令更新状态（例如 #${key}）。`,
      "- 如果仓库配置了远端，提交并推送你的改动；没有远端就保留提交即可。",
    ],
    triageHeading: (key, title) => `请对需求 #${key} 做分诊评估：${title}`,
    linkLine: (url) => `链接：${url}`,
    triageScopeLines: (marker) => [
      "## 分诊范围",
      "",
      "- 阅读需求正文和已有评论，确认需求目标、验收标准、依赖关系和风险。",
      "- 不要修改源码，不要创建 worktree；只在需要时补充需求描述或追加分诊评论。",
      `- 分诊结论需包含标记 ${marker}，必要时更新标签、依赖或状态。`,
    ],
  },
  en: {
    emptyBody: "(The issue body is empty; work from the title.)",
    additionalRequirementsHeading: "## Additional requirements",
    listSeparator: ", ",
    workOnIssueHeading: (key, title) => `Please work on issue #${key}: ${title}`,
    sourceLine: (providerLabel, id) => `Source: ${providerLabel} (ID ${id})`,
    projectDirLine: (cwd) => `Project directory: ${cwd}`,
    labelsPrefix: "Labels: ",
    parentIssuePrefix: "Parent issue: ",
    dependsOnPrefix: "Depends on: ",
    issueBodyHeading: "## Issue body",
    recentCommentsHeading: "## Recent comments",
    howToWorkLines: (key) => [
      "## How to work",
      "",
      "- Learn the project conventions and related code before implementing; do not change anything unrelated to the issue.",
      "- Run the relevant checks and tests when done and confirm the results.",
      `- Add a comment to the issue explaining what you did and how you verified it, then update its status with the issue command (e.g. #${key}).`,
      "- If the repository has a remote, commit and push your changes; otherwise just keep the commit.",
    ],
    triageHeading: (key, title) => `Please triage issue #${key}: ${title}`,
    linkLine: (url) => `Link: ${url}`,
    triageScopeLines: (marker) => [
      "## Triage scope",
      "",
      "- Read the issue body and existing comments; confirm the goal, acceptance criteria, dependencies, and risks.",
      "- Do not modify source code or create a worktree; only extend the issue description or add a triage comment when needed.",
      `- The triage conclusion must contain the marker ${marker}; update labels, dependencies, or status if necessary.`,
    ],
  },
};
