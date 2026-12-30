import type { UiLanguage } from "@mira/ui-api";
import type { EngineNotice } from "./engine/types.ts";

export interface TaskFlowMessages {
  readonly blockedTitle: string;
  readonly failedTitle: string;
  readonly interruptedTitle: string;
  readonly cycleTitle: string;
  readonly rateLimitTitle: string;
  readonly defaultNotifyTitle: string;
  readonly ruleLabel: (name?: string) => string;
  readonly blockedBody: (label: string, reason: string) => string;
  readonly failedBody: (label: string, reason: string) => string;
  readonly failedAttemptsBody: (label: string, attempts?: number, command?: string) => string;
  readonly failedActionInvalidBody: (label: string, command?: string) => string;
  readonly interruptedBody: (label: string) => string;
  readonly cycleBody: (label: string) => string;
  readonly rateLimitBody: (label: string, maxRuns?: number, windowMinutes?: number) => string;
}

const CATALOGS: Record<UiLanguage, TaskFlowMessages> = {
  en: {
    blockedTitle: "Task flow rule blocked",
    failedTitle: "Task flow rule failed",
    interruptedTitle: "Task flow rule interrupted",
    cycleTitle: "Task flow cycle detected",
    rateLimitTitle: "Task flow rate limit reached",
    defaultNotifyTitle: "Task flow notification",
    ruleLabel: (name) => (name ? `Rule "${name}"` : "A task flow rule"),
    blockedBody: (label, reason) => `${label} is blocked: ${reason}`,
    failedBody: (label, reason) => `${label} failed: ${reason}`,
    failedAttemptsBody: (label, attempts, command) =>
      command
        ? `${label} failed after ${attempts ?? 3} attempts running "${command}".`
        : `${label} failed after ${attempts ?? 3} attempts.`,
    failedActionInvalidBody: (label, command) =>
      command
        ? `${label} was stopped because action "${command}" failed validation.`
        : `${label} was stopped because an action failed validation.`,
    interruptedBody: (label) =>
      `${label} was interrupted while running and its outcome is unknown. It will not re-run automatically; run it manually to continue.`,
    cycleBody: (label) => `${label} was stopped because a causal cycle was detected.`,
    rateLimitBody: (label, maxRuns, windowMinutes) =>
      `${label} was stopped after exceeding ${maxRuns ?? 10} runs in ${windowMinutes ?? 10} minutes.`,
  },
  zh: {
    blockedTitle: "任务流规则已受阻",
    failedTitle: "任务流规则执行失败",
    interruptedTitle: "任务流规则已中断",
    cycleTitle: "检测到任务流循环",
    rateLimitTitle: "任务流触发频率超限",
    defaultNotifyTitle: "任务流通知",
    ruleLabel: (name) => (name ? `规则「${name}」` : "一条任务流规则"),
    blockedBody: (label, reason) => `${label}已受阻：${reason}`,
    failedBody: (label, reason) => `${label}执行失败：${reason}`,
    failedAttemptsBody: (label, attempts, command) =>
      command
        ? `${label}执行「${command}」连续 ${attempts ?? 3} 次失败，已停止。`
        : `${label}连续 ${attempts ?? 3} 次失败，已停止。`,
    failedActionInvalidBody: (label, command) =>
      command
        ? `${label}因动作「${command}」未通过校验，已停止。`
        : `${label}因动作未通过校验，已停止。`,
    interruptedBody: (label) =>
      `${label}在执行时被中断，结果未知，不会自动重跑；如需继续请手动运行。`,
    cycleBody: (label) => `${label}因检测到循环触发，已停止。`,
    rateLimitBody: (label, maxRuns, windowMinutes) =>
      `${label}在 ${windowMinutes ?? 10} 分钟内触发超过 ${maxRuns ?? 10} 次，已停止。`,
  },
};

export function getMessages(lang: UiLanguage): TaskFlowMessages {
  return CATALOGS[lang] ?? CATALOGS.en;
}

export function formatEngineNotice(
  notice: EngineNotice,
  lang: UiLanguage,
): { readonly title: string; readonly message: string; readonly tone: "warning" | "danger" } {
  const msg = getMessages(lang);
  const label = msg.ruleLabel(notice.ruleName);

  if (notice.reasonCode === "interrupted" || notice.kind === "interrupted") {
    return {
      title: msg.interruptedTitle,
      message: msg.interruptedBody(label),
      tone: "warning",
    };
  }
  if (notice.reasonCode === "cycle" || notice.kind === "cycle") {
    return {
      title: msg.cycleTitle,
      message: msg.cycleBody(label),
      tone: "danger",
    };
  }
  if (notice.reasonCode === "rate_limited" || notice.kind === "rate_limited") {
    return {
      title: msg.rateLimitTitle,
      message: msg.rateLimitBody(
        label,
        notice.detail?.maxRuns,
        notice.detail?.windowMinutes,
      ),
      tone: "danger",
    };
  }
  if (notice.kind === "blocked") {
    return {
      title: msg.blockedTitle,
      message: msg.blockedBody(label, notice.reason),
      tone: "warning",
    };
  }
  if (notice.reasonCode === "attempts_exhausted") {
    return {
      title: msg.failedTitle,
      message: msg.failedAttemptsBody(
        label,
        notice.detail?.attempts,
        notice.detail?.command,
      ),
      tone: "danger",
    };
  }
  if (notice.reasonCode === "action_invalid") {
    return {
      title: msg.failedTitle,
      message: msg.failedActionInvalidBody(label, notice.detail?.command),
      tone: "danger",
    };
  }
  return {
    title: msg.failedTitle,
    message: msg.failedBody(label, notice.reason),
    tone: "danger",
  };
}
