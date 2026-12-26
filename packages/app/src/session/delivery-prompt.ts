import type {
  SessionDeliveryState,
  SessionDeliveryStatus,
  UiLanguage,
} from "@mira/ui-api";

const STEPS: Readonly<Record<UiLanguage, Readonly<Record<SessionDeliveryState, string>>>> = {
  en: {
    none: "",
    uncommitted:
      "Files this session wrote are not committed yet. Commit them (and only them — other changes in the checkout belong to someone else), push the branch, and open a pull request if the project delivers via PR.",
    unpushed:
      "The branch has commits that are not on the remote yet. Push them and open a pull request if the project delivers via PR.",
    no_pr:
      "The branch is pushed but has no open or merged pull request. Open one that references the bound issue.",
    pr_open:
      "The pull request is still open. Check its review and CI status and drive it to merge if you are allowed to; otherwise report what is blocking it.",
    delivered: "",
    unknown:
      "The delivery status could not be determined. Check the repository and pull request state and report what is missing.",
  },
  zh: {
    none: "",
    uncommitted:
      "本会话写入的文件还没有提交。请只提交这些文件（工作区里的其他改动属于别人），推送分支；如果项目通过 PR 交付，再创建 PR。",
    unpushed: "分支上还有提交没有推送到远端。请推送；如果项目通过 PR 交付，再创建 PR。",
    no_pr: "分支已推送，但没有打开或已合并的 PR。请创建 PR，并关联本会话绑定的 Issue。",
    pr_open:
      "PR 还没有合并。请检查评审和 CI 状态，在允许的情况下推进合并；不能合并时说明卡在哪里。",
    delivered: "",
    unknown: "暂时无法确定交付情况。请检查仓库和 PR 状态，并说明还缺什么。",
  },
};

/** Message sent on the user's behalf to finish delivery; follows the interface language. */
export function buildDeliveryContinuePrompt(
  delivery: SessionDeliveryStatus,
  language: UiLanguage,
): string {
  const en = language === "en";
  const lines = [
    en ? "Delivery check: this task is not finished yet." : "交付检查：这个任务还没有完成交付。",
  ];
  if (delivery.branch) {
    lines.push(en ? `Branch: ${delivery.branch}` : `分支：${delivery.branch}`);
  }
  if (delivery.path) {
    lines.push(en ? `Path: ${delivery.path}` : `路径：${delivery.path}`);
  }
  if (delivery.pr) {
    lines.push(`PR: #${delivery.pr.number} (${delivery.pr.state})`);
  }
  if (delivery.unpushedCommits) {
    lines.push(
      en
        ? `Unpushed commits: ${delivery.unpushedCommits}`
        : `未推送的提交：${delivery.unpushedCommits} 个`,
    );
  }
  if (delivery.uncommittedFiles?.length) {
    const files = delivery.uncommittedFiles.join(", ");
    lines.push(
      en
        ? `Uncommitted files from this session: ${files}`
        : `本会话未提交的文件：${files}`,
    );
  }
  // `reason` is English-only Core text; the other states are fully covered by the facts above.
  const detail = delivery.error ?? delivery.reason;
  if (delivery.state === "unknown" && detail) {
    lines.push(en ? `Check result: ${detail}` : `检查结果：${detail}`);
  }
  const step = STEPS[language][delivery.state];
  if (step) lines.push(step);
  lines.push(
    en
      ? "Finish the remaining delivery steps, then report the outcome."
      : "请完成剩余的交付步骤，然后汇报结果。",
  );
  return lines.join("\n");
}
