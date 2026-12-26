import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchSkillDetailRpc,
  type SkillDetailItem,
  type SkillItem,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { useSubViewEscape } from "../../lib/use-subview-escape.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { Switch } from "../ui/switch.tsx";

export function isProjectOwnedSkill(
  skill: SkillItem,
  projectPath?: string,
): boolean {
  if (skill.source === "project" || skill.source === "local") return true;
  if (!projectPath) return false;
  const cleanProj = projectPath.replace(/\/+$/, "");
  return Boolean(cleanProj && skill.filePath.startsWith(`${cleanProj}/`));
}

export interface SkillCardProps {
  readonly skill: SkillItem;
  readonly contextMode: "global" | "project";
  readonly projectPath?: string;
  readonly onSelect: () => void;
  readonly onToggle: (enabled: boolean) => void;
}

export function SkillCard({
  skill,
  contextMode,
  projectPath,
  onSelect,
  onToggle,
}: SkillCardProps) {
  const { t } = useTranslation();
  const projectOwned = isProjectOwnedSkill(skill, projectPath);
  const overriddenOffHere =
    contextMode === "project" &&
    !projectOwned &&
    !skill.enabled &&
    (skill.disabledBy === "local" || skill.disabledBy === "project");

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "group flex cursor-pointer flex-col justify-between rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-3.5 text-left shadow-[var(--shadow-card)] transition-[border-color,opacity] duration-[140ms] hover:border-[var(--border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
        !skill.enabled && "opacity-75 hover:opacity-100",
      )}
    >
      <div>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13px] font-medium leading-4.5 tracking-[-0.008em] text-[var(--fg)]">
                {skill.name}
              </span>
              <span
                className={cn(
                  "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                  projectOwned && contextMode === "project"
                    ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                    : "bg-[var(--surface)] text-[var(--fg-muted)]",
                )}
              >
                {skill.sourceLabel}
              </span>
              {overriddenOffHere && (
                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                  {t("capabilities.badges.disabledInProject")}
                </span>
              )}
            </div>
          </div>

          <div
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className="shrink-0"
          >
            <Switch
              checked={skill.enabled}
              aria-label={t("capabilities.skills.toggle", { name: skill.name })}
              onCheckedChange={onToggle}
            />
          </div>
        </div>

        <p className="mt-2 line-clamp-2 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {skill.description || t("capabilities.skills.noDescription")}
        </p>
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
        <span className="font-mono text-[11px] text-[var(--fg-subtle)]">
          /{skill.name}
        </span>

        <span className="inline-flex h-6.5 items-center gap-0.5 rounded-[6px] px-1.5 text-[11px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] group-hover:text-[var(--fg)]">
          <span>SKILL.md</span>
          <ChevronRight
            className="size-3 opacity-65 transition-transform duration-[140ms] group-hover:translate-x-0.5 group-hover:opacity-100"
            strokeWidth={1.5}
          />
        </span>
      </div>
    </div>
  );
}

export function SkillDetailView({
  skill,
  cwd,
  onBack,
  onToggle,
}: {
  readonly skill: SkillItem;
  readonly cwd?: string;
  readonly onBack: () => void;
  readonly onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<SkillDetailItem | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void fetchSkillDetailRpc({
      name: skill.name,
      ...(cwd ? { cwd } : {}),
    })
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [skill.name, cwd]);

  const markdownBody = detail?.content?.trim() ?? "";

  useSubViewEscape(onBack);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="ui-row -ml-2 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="size-4" strokeWidth={1.5} />
          <span>{t("capabilities.skills.backToList")}</span>
        </button>

        {skill.filePath && (
          <OpenInControl
            targetPath={skill.filePath}
            targetKind="file"
            variant="split"
          />
        )}
      </div>

      <div className="border-b border-[var(--border)] pb-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[15px] font-medium leading-6 tracking-[-0.012em] text-[var(--fg)]">
                {skill.name}
              </h3>
              <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                {skill.sourceLabel}
              </span>
              <span className="font-mono text-[11.5px] text-[var(--fg-subtle)]">
                /{skill.name}
              </span>
            </div>
            <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
              {skill.description || t("capabilities.skills.noDescription")}
            </p>
            <div className="mt-1.5 truncate font-mono text-[11.5px] text-[var(--fg-subtle)]">
              {skill.filePath.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
            </div>
          </div>

          <div className="shrink-0 pt-1">
            <Switch
              checked={skill.enabled}
              aria-label={t("capabilities.skills.toggle", { name: skill.name })}
              onCheckedChange={onToggle}
            />
          </div>
        </div>
      </div>

      <div className="pt-1 pb-4">
        {loading ? (
          <div className="py-10 text-center text-[13px] text-[var(--fg-subtle)]">
            {t("branchChip.loading")}
          </div>
        ) : markdownBody ? (
          <MarkdownContent content={markdownBody} />
        ) : (
          <div className="flex flex-col items-center gap-2 py-10 text-center text-[13px] text-[var(--fg-subtle)]">
            <BookOpen className="size-5 opacity-70" strokeWidth={1.5} />
            <span>{t("capabilities.skills.emptyDoc")}</span>
          </div>
        )}
      </div>
    </div>
  );
}
