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

export interface IssueDependencyReasonLocale {
  readonly missingWorkspace: string;
  readonly missingTargetIssue: string;
  readonly cancelled: string;
  readonly targetLoadFailed: string;
  readonly targetAlreadyDone: string;
  readonly targetAlreadyStarted: string;
  readonly cycleDetected: (path: string) => string;
  readonly verifyFailed: string;
  readonly notPlanned: (label: string) => string;
  readonly prClosedUnmerged: (label: string) => string;
  readonly multipleBlocked: (count: number, firstLabel: string) => string;
  readonly waitingFor: (count: number) => string;
  readonly allDone: (count: number) => string;
  readonly missingWorkspaceCwd: string;
  readonly serviceUnavailable: (service: string) => string;
  readonly missingIssueId: string;
  readonly alreadyHasWaitingRule: (key: string) => string;
  readonly startWhenReadyRuleName: (key: string, title: string) => string;
  readonly scheduledStartWhenReady: (key: string) => string;
}

export const ISSUE_DEPENDENCY_REASON_LOCALES: Readonly<
  Record<UiLanguage, IssueDependencyReasonLocale>
> = {
  zh: {
    missingWorkspace: "未选择项目目录。",
    missingTargetIssue: "未指定目标需求。",
    cancelled: "已取消依赖检查。",
    targetLoadFailed: "暂时无法读取目标需求。",
    targetAlreadyDone: "该需求已完成。",
    targetAlreadyStarted: "该需求已开工。",
    cycleDetected: (path) => `检测到循环依赖（${path}）。`,
    verifyFailed: "暂时无法核实依赖状态。",
    notPlanned: (label) => `${label} 已按不计划处理关闭。`,
    prClosedUnmerged: (label) => `${label} 的关联 PR 未合并即已关闭。`,
    multipleBlocked: (count, firstLabel) =>
      `有 ${count} 个依赖受阻（例如 ${firstLabel}）。`,
    waitingFor: (count) => `等待 ${count} 个依赖完成。`,
    allDone: (count) =>
      count > 0 ? `全部 ${count} 个依赖已完成。` : "没有未完成的依赖。",
    missingWorkspaceCwd: "缺少项目目录（cwd）",
    serviceUnavailable: (service) => `服务「${service}」不可用`,
    missingIssueId: "缺少需求编号",
    alreadyHasWaitingRule: (key) => `需求 #${key} 已有生效中的等待规则`,
    startWhenReadyRuleName: (key, title) => `开始处理 #${key} ${title}`,
    scheduledStartWhenReady: (key) => `已安排 #${key} 在依赖完成后自动开工`,
  },
  en: {
    missingWorkspace: "No project directory is selected.",
    missingTargetIssue: "No target issue was specified.",
    cancelled: "Dependency check was cancelled.",
    targetLoadFailed: "Could not load the target issue right now.",
    targetAlreadyDone: "This issue is already completed.",
    targetAlreadyStarted: "Work on this issue has already started.",
    cycleDetected: (path) => `Circular dependency detected (${path}).`,
    verifyFailed: "Could not verify dependencies right now.",
    notPlanned: (label) => `${label} was closed as not planned.`,
    prClosedUnmerged: (label) =>
      `${label} has a pull request closed without merging.`,
    multipleBlocked: (count, firstLabel) =>
      `${count} dependencies are blocked (starting with ${firstLabel}).`,
    waitingFor: (count) =>
      count === 1
        ? "Waiting for 1 dependency to complete."
        : `Waiting for ${count} dependencies to complete.`,
    allDone: (count) =>
      count === 0
        ? "No unfinished dependencies."
        : count === 1
          ? "Dependency is completed."
          : `All ${count} dependencies are completed.`,
    missingWorkspaceCwd: "Missing workspace directory (cwd)",
    serviceUnavailable: (service) => `Service "${service}" is not available`,
    missingIssueId: "Missing issue id",
    alreadyHasWaitingRule: (key) => `Issue #${key} already has an active waiting rule`,
    startWhenReadyRuleName: (key, title) => `Start #${key} ${title}`,
    scheduledStartWhenReady: (key) => `Scheduled #${key} to start when its dependencies are done`,
  },
};
