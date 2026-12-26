import githubSvg from "@lobehub/icons-static-svg/icons/github.svg?raw";
import type {
  PluginAction,
  PluginBadge,
  PluginListItemStatusIcon,
  PluginTone,
} from "@mira/ui-api";
import {
  Activity,
  Bell,
  BookOpen,
  Bot,
  Bug,
  Check,
  CheckCircle2,
  CircleDot,
  CirclePause,
  CircleSlash,
  Disc,
  ExternalLink,
  FileText,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitCompare,
  GitMerge,
  GitPullRequest,
  Globe,
  Inbox,
  Layers,
  Link2,
  ListTodo,
  Mail,
  MessageCircle,
  MessageSquare,
  MessageSquarePlus,
  Moon,
  Play,
  Plus,
  Puzzle,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  Send,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Terminal,
} from "lucide-react";
import type { ComponentType } from "react";
import { cn } from "../../lib/cn.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const ICON_MAP: Record<
  string,
  ComponentType<{ className?: string; strokeWidth?: number }>
> = {
  activity: Activity,
  bell: Bell,
  "book-open": BookOpen,
  bot: Bot,
  bug: Bug,
  check: Check,
  "check-circle": CheckCircle2,
  "circle-dot": CircleDot,
  "circle-pause": CirclePause,
  "circle-slash": CircleSlash,
  "external-link": ExternalLink,
  "file-text": FileText,
  folder: FolderOpen,
  "git-branch": GitBranch,
  "git-commit": GitCommitHorizontal,
  "git-compare": GitCompare,
  "git-merge": GitMerge,
  "git-pull-request": GitPullRequest,
  globe: Globe,
  inbox: Inbox,
  layers: Layers,
  link: Link2,
  "list-todo": ListTodo,
  mail: Mail,
  "message-circle": MessageCircle,
  "message-square": MessageSquare,
  "message-square-plus": MessageSquarePlus,
  moon: Moon,
  play: Play,
  plus: Plus,
  puzzle: Puzzle,
  "refresh-cw": RefreshCw,
  rocket: Rocket,
  "rotate-ccw": RotateCcw,
  search: Search,
  send: Send,
  settings: Settings,
  sliders: SlidersHorizontal,
  sparkles: Sparkles,
  tag: Tag,
  terminal: Terminal,
};

const SCOPED_GITHUB_SVG = githubSvg.replace(
  /<svg\b([^>]*)>/i,
  '<svg$1 width="100%" height="100%" fill="currentColor">',
);

export function PluginAppIcon({
  name,
  className = "size-4",
}: {
  readonly name?: string;
  readonly className?: string;
}) {
  const key = name?.toLowerCase();
  if (key === "github") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center leading-none",
          className,
        )}
        dangerouslySetInnerHTML={{ __html: SCOPED_GITHUB_SVG }}
      />
    );
  }
  const Icon = (key ? ICON_MAP[key] : undefined) ?? Puzzle;
  return <Icon className={className} strokeWidth={1.55} />;
}

export function toneBadgeClass(tone: PluginTone = "default"): string {
  switch (tone) {
    case "brand":
      return "bg-[var(--brand-soft)] text-[var(--brand)]";
    case "success":
      return "bg-[color-mix(in_srgb,var(--success)_11%,transparent)] text-[var(--success)]";
    case "warning":
      return "bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)]";
    case "danger":
      return "bg-[color-mix(in_srgb,var(--danger)_11%,transparent)] text-[var(--danger)]";
    default:
      return "bg-[var(--surface)] text-[var(--fg-muted)]";
  }
}

export function toneDotClass(tone: PluginTone = "default"): string {
  switch (tone) {
    case "brand":
      return "bg-[var(--brand)]";
    case "success":
      return "bg-[var(--success)]";
    case "warning":
      return "bg-[var(--warning)]";
    case "danger":
      return "bg-[var(--danger)]";
    default:
      return "bg-[var(--fg-subtle)]/65";
  }
}

export function toneTextClass(tone: PluginTone = "default"): string {
  switch (tone) {
    case "brand":
      return "text-[var(--brand)]";
    case "success":
      return "text-[var(--success)]";
    case "warning":
      return "text-[var(--warning)]";
    case "danger":
      return "text-[var(--danger)]";
    default:
      return "text-[var(--fg-subtle)]";
  }
}

export function toneNoticeClass(tone: PluginTone = "default"): string {
  switch (tone) {
    case "brand":
      return "border-[color-mix(in_srgb,var(--brand)_30%,transparent)] bg-[color-mix(in_srgb,var(--brand)_7%,transparent)]";
    case "success":
      return "border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_7%,transparent)]";
    case "warning":
      return "border-[color-mix(in_srgb,var(--warning)_32%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)]";
    case "danger":
      return "border-[color-mix(in_srgb,var(--danger)_32%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)]";
    default:
      return "border-[var(--border)] bg-[var(--surface)]";
  }
}

export function ItemStatusGlyph({
  statusIcon,
  statusTone,
  statusPulse,
  className = "size-3.5",
}: {
  readonly statusIcon?: PluginListItemStatusIcon;
  readonly statusTone?: PluginTone;
  readonly statusPulse?: boolean;
  readonly className?: string;
}) {
  if (statusIcon === "open") {
    return (
      <CircleDot
        aria-hidden="true"
        className={cn(
          "shrink-0",
          toneTextClass(statusTone ?? "success"),
          className,
        )}
        strokeWidth={1.65}
      />
    );
  }
  if (statusIcon === "in_progress") {
    return (
      <Disc
        aria-hidden="true"
        className={cn(
          "shrink-0",
          toneTextClass(statusTone ?? "brand"),
          statusPulse && "status-breathe",
          className,
        )}
        strokeWidth={1.7}
      />
    );
  }
  if (statusIcon === "done") {
    return (
      <CheckCircle2
        aria-hidden="true"
        className={cn(
          "shrink-0",
          toneTextClass(statusTone ?? "success"),
          className,
        )}
        strokeWidth={1.65}
      />
    );
  }
  if (statusIcon === "paused") {
    return (
      <CirclePause
        aria-hidden="true"
        className={cn(
          "shrink-0",
          toneTextClass(statusTone ?? "warning"),
          className,
        )}
        strokeWidth={1.65}
      />
    );
  }
  if (statusIcon === "closed") {
    return (
      <CircleSlash
        aria-hidden="true"
        className={cn(
          "shrink-0",
          toneTextClass(statusTone ?? "default"),
          className,
        )}
        strokeWidth={1.65}
      />
    );
  }
  if (statusTone) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-[6px] shrink-0 rounded-full",
          toneDotClass(statusTone),
          statusPulse && "status-breathe",
        )}
      />
    );
  }
  return null;
}

export function StatusPill({
  label,
  statusIcon,
  statusTone = "default",
  statusPulse,
}: {
  readonly label: string;
  readonly statusIcon?: PluginListItemStatusIcon;
  readonly statusTone?: PluginTone;
  readonly statusPulse?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
        toneBadgeClass(statusTone),
      )}
    >
      <ItemStatusGlyph
        statusIcon={statusIcon}
        statusTone={statusTone}
        statusPulse={statusPulse}
        className="size-3"
      />
      <span>{label}</span>
    </span>
  );
}

export function BadgePill({ badge }: { readonly badge: PluginBadge }) {
  return (
    <span
      className={cn(
        "block h-[18px] max-w-[140px] shrink-0 truncate rounded-[5px] px-1.5 text-[10.5px] font-medium leading-[18px]",
        toneBadgeClass(badge.tone),
      )}
    >
      {badge.label}
    </span>
  );
}

export function ActionButton({
  action,
  busy,
  onTrigger,
}: {
  readonly action: PluginAction;
  readonly busy: boolean;
  readonly onTrigger: (action: PluginAction) => void;
}) {
  if (action.iconOnly && action.icon) {
    return (
      <IconButton
        small
        label={action.tooltip ?? action.label}
        disabled={action.disabled || busy}
        onClick={(e) => {
          e.stopPropagation();
          onTrigger(action);
        }}
      >
        <PluginAppIcon
          name={action.icon}
          className={cn(
            "size-3.5 shrink-0",
            busy && action.icon === "refresh-cw" && "status-arc-spin",
          )}
        />
      </IconButton>
    );
  }

  const variant =
    action.variant === "primary"
      ? "primary"
      : action.variant === "danger"
        ? "danger"
        : action.variant === "ghost"
          ? "ghost"
          : "secondary";

  const btn = (
    <Button
      size="sm"
      variant={variant}
      disabled={action.disabled || busy}
      onClick={(e) => {
        e.stopPropagation();
        onTrigger(action);
      }}
      className="h-7 shrink-0 gap-1.5 whitespace-nowrap px-2.5 text-[12px]"
    >
      {action.icon && (
        <PluginAppIcon
          name={action.icon}
          className={cn(
            "size-3.5 shrink-0",
            busy && action.icon === "refresh-cw" && "status-arc-spin",
          )}
        />
      )}
      <span>{action.label}</span>
    </Button>
  );

  if (action.tooltip) {
    return (
      <Tooltip content={action.tooltip} side="top">
        {btn}
      </Tooltip>
    );
  }
  return btn;
}
