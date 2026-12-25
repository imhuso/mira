import { FileText, Globe } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { ProviderIcon } from "../models/ProviderIcon.tsx";

/** Shows where an issue comes from: the GitHub mark, a globe for other sites, or a local file. */
export function IssueOriginIcon({
  issueId,
  url,
  providerLabel,
  className,
}: {
  /** Generic issue id (`provider:key`). */
  readonly issueId?: string;
  readonly url?: string;
  readonly providerLabel?: string;
  readonly className?: string;
}) {
  const github =
    issueId?.startsWith("github:") ||
    /github/i.test(providerLabel ?? "") ||
    /^https?:\/\/(?:www\.)?github\.com\//i.test(url ?? "");
  if (github) {
    return (
      <span data-issue-origin="github" className={cn("inline-flex shrink-0", className)}>
        <ProviderIcon brand="github" size={13} monochrome />
      </span>
    );
  }
  const Icon = url ? Globe : FileText;
  return (
    <Icon
      aria-hidden
      data-issue-origin={url ? "web" : "local"}
      className={cn("inline-block size-3 shrink-0 text-[var(--fg-subtle)]", className)}
      strokeWidth={1.5}
    />
  );
}
