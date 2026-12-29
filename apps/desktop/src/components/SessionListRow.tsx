/** The session row shared by the thread switchers. */
import { Folder, MessageSquare, Users } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import type { SessionSummary } from "../store/session-store.ts";
import { StatusDot } from "./ui/status-dot.tsx";

export function folderLabel(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

/** The second line: a search hit, or else the recap, on a single line. */
export function sessionSnippet(session: SessionSummary, recapPrefix: string): string | undefined {
  if (session.searchSnippet) return session.searchSnippet.replace(/\n+/g, " ");
  const recap = session.recap?.text;
  return recap ? `${recapPrefix}${recap.replace(/\n+/g, " · ")}` : undefined;
}

export interface SessionListRowProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly title: string;
  readonly selected: boolean;
  readonly active: boolean;
  readonly teamMode: boolean;
  readonly status?: "running" | "error";
  readonly archived?: boolean;
  readonly projectName: string;
  /** Shown before the project name. */
  readonly meta?: ReactNode;
  readonly subtitle?: string;
  /** Replaces the subtitle with an ID when there is none. */
  readonly idLine?: string;
}

export function SessionListRow({
  title,
  selected,
  active,
  teamMode,
  status,
  archived,
  projectName,
  meta,
  subtitle,
  idLine,
  ...props
}: SessionListRowProps) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      {...props}
      className={cn(
        "flex w-full cursor-pointer flex-col gap-0.5 rounded-[8px] px-2.5 py-2 text-left transition-colors duration-[100ms]",
        selected ? "bg-[var(--selected)]" : "hover:bg-[var(--hover)]",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquare
            className="size-[13.5px] shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          {teamMode && (
            <span className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_10%,transparent)] px-1 text-[var(--tone-agent)]">
              <Users className="size-3 shrink-0" strokeWidth={1.5} />
            </span>
          )}
          <span className="truncate text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
            {title}
          </span>
          {status && <StatusDot tone={status} />}
          {archived && (
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-subtle)]">
              {t("sessionSwitcher.archived")}
            </span>
          )}
        </div>
        <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--fg-subtle)]">
          {meta}
          <span className="inline-flex items-center gap-1">
            <Folder className="size-3" strokeWidth={1.5} />
            <span className="max-w-[140px] truncate">{projectName}</span>
          </span>
          {active && <span className="ml-0.5 size-1.5 rounded-full bg-[var(--brand)]" />}
        </span>
      </div>
      {subtitle ? (
        <p className="truncate pl-[22px] text-[12px] text-[var(--fg-muted)]">{subtitle}</p>
      ) : idLine ? (
        <p className="truncate pl-[22px] font-mono text-[11.5px] text-[var(--fg-muted)]">
          {idLine}
        </p>
      ) : null}
    </button>
  );
}
