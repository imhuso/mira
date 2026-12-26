import type { SlashCommandEntry } from "@mira/ui-api";
import { BookOpen, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { requestOpenSkill } from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import type { ComposerInlineToken } from "../composer/composer-tokens.ts";
import { Tooltip } from "../ui/tooltip.tsx";

const USER_SLASH_TOKEN_BASE =
  "mx-0.5 inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-[7px] border px-2 align-[-3.5px] text-[12.5px] font-medium leading-none tracking-[-0.01em] select-none shadow-[0_1px_1.5px_rgba(0,0,0,0.04)]";

export function resolveSlashEntryDescription(
  entry: SlashCommandEntry | undefined,
  t: (key: string) => string,
): string | undefined {
  if (!entry) return undefined;
  const raw = entry.descriptionKey ? t(entry.descriptionKey) : entry.description;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function UserSlashToken({
  token,
  entry,
}: {
  readonly token: ComposerInlineToken;
  readonly entry?: SlashCommandEntry;
}) {
  const { t } = useTranslation();
  const isSkill = token.kind === "skill";
  const description = resolveSlashEntryDescription(entry, t);
  const argumentHint = entry?.argumentHint?.trim();
  const kindLabel = isSkill
    ? t("composer.slashTokenKind.skill")
    : t("composer.slashTokenKind.command");

  const className = cn(
    USER_SLASH_TOKEN_BASE,
    isSkill
      ? "border-[color-mix(in_srgb,var(--brand)_26%,var(--border))] bg-[color-mix(in_srgb,var(--bg-elevated)_76%,var(--brand)_14%)] text-[var(--brand)]"
      : "border-[color-mix(in_srgb,var(--tone-search)_26%,var(--border))] bg-[color-mix(in_srgb,var(--bg-elevated)_76%,var(--tone-search)_14%)] text-[var(--tone-search)]",
  );

  const icon = isSkill ? (
    <BookOpen className="size-3 shrink-0 opacity-90" strokeWidth={1.65} />
  ) : (
    <Terminal className="size-3 shrink-0 opacity-90" strokeWidth={1.65} />
  );

  const content = (
    <>
      {icon}
      <span className="max-w-[240px] truncate">{token.label}</span>
    </>
  );

  const tooltipContent = (
    <div className="min-w-[160px] max-w-[280px] text-left">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex shrink-0 items-center",
              isSkill ? "text-[var(--brand)]" : "text-[var(--tone-search)]",
            )}
          >
            {icon}
          </span>
          <span className="truncate text-[12px] font-medium text-[var(--fg)]">
            {token.label}
          </span>
          {argumentHint && (
            <span className="truncate text-[11px] font-normal text-[var(--fg-subtle)]">
              {argumentHint}
            </span>
          )}
        </span>
        <span className="shrink-0 rounded-[4px] bg-[var(--bg-muted)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
          {kindLabel}
        </span>
      </div>
      {description && (
        <p className="mt-1.5 line-clamp-4 whitespace-normal break-words text-[11.5px] leading-[1.45] text-[var(--fg-muted)]">
          {description}
        </p>
      )}
      {isSkill && token.skillName && (
        <div className="mt-1.5 border-t border-[var(--border)] pt-1 text-[11px] text-[var(--fg-subtle)]">
          {t("composer.openSkillInInspector")}
        </div>
      )}
    </div>
  );

  if (isSkill && token.skillName) {
    const skillName = token.skillName;
    return (
      <Tooltip
        rich
        side="top"
        contentClassName="max-w-[300px]"
        content={tooltipContent}
      >
        <button
          type="button"
          data-slash-token="skill"
          aria-label={description ? `${token.label}: ${description}` : token.label}
          onClick={(event) => {
            event.stopPropagation();
            requestOpenSkill(skillName);
          }}
          className={cn(
            className,
            "cursor-pointer transition-colors duration-[120ms] hover:border-[color-mix(in_srgb,var(--brand)_44%,var(--border))] hover:bg-[color-mix(in_srgb,var(--bg-elevated)_68%,var(--brand)_20%)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
          )}
        >
          {content}
        </button>
      </Tooltip>
    );
  }

  return (
    <Tooltip
      rich
      side="top"
      touchPopover
      contentClassName="max-w-[300px]"
      content={tooltipContent}
    >
      <span
        className={cn(
          className,
          "cursor-default transition-colors duration-[120ms] hover:border-[color-mix(in_srgb,var(--tone-search)_42%,var(--border))]",
        )}
        data-slash-token={isSkill ? "skill" : "command"}
      >
        {content}
      </span>
    </Tooltip>
  );
}
