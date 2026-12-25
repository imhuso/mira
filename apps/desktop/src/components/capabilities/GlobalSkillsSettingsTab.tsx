import { BookOpen, FolderInput, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CAPABILITIES_CHANGED_EVENT,
  fetchCapabilitySummary,
  importSkillFolderRpc,
  setSkillEnabledRpc,
  type SkillItem,
} from "../../lib/capabilities-client.ts";
import { pickDirectoryPath } from "../../lib/worktree-client.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { SkillCard, SkillDetailView } from "./SkillCard.tsx";
import { formatUserError } from "../../lib/humanize-error.ts";

type SkillFilter = "all" | "enabled" | "mira" | "compat";

/**
 * Global Settings -> Skills (`~/.mira/skills` + global compat & runtime skills):
 * Strictly manages global skills without mixing in active project skills or context files.
 */
export function GlobalSkillsSettingsTab() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");

  const [skills, setSkills] = useState<readonly SkillItem[]>([]);
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const reload = useCallback(async () => {
    if (!connected) return;
    try {
      const summary = await fetchCapabilitySummary(undefined);
      setSkills(summary.skills);
    } catch {
      // Ignore transient query failure.
    }
  }, [connected]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const handler = () => void reload();
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, handler);
    return () => window.removeEventListener(CAPABILITIES_CHANGED_EVENT, handler);
  }, [reload]);

  const handleImportFolder = async () => {
    setImportError(null);
    const picked = await pickDirectoryPath();
    if (!picked) return;
    setImporting(true);
    try {
      const imported = await importSkillFolderRpc({
        sourcePath: picked,
        scope: "global",
      });
      await reload();
      setSelectedName(imported.name);
    } catch (err) {
      setImportError(formatUserError(err, t));
    } finally {
      setImporting(false);
    }
  };

  const visibleSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (filter === "enabled" && !s.enabled) return false;
      if (filter === "mira" && s.source !== "global") return false;
      if (filter === "compat" && s.source === "global") return false;
      if (!q) return true;
      return [s.name, s.description, s.sourceLabel]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [skills, filter, query]);

  const selectedSkill = useMemo(
    () =>
      selectedName ? (skills.find((s) => s.name === selectedName) ?? null) : null,
    [skills, selectedName],
  );

  if (selectedSkill) {
    return (
      <SkillDetailView
        skill={selectedSkill}
        onBack={() => setSelectedName(null)}
        onToggle={(checked) =>
          void setSkillEnabledRpc({
            name: selectedSkill.name,
            enabled: checked,
            scope: "global",
          })
        }
      />
    );
  }

  const filterTabs: readonly {
    readonly id: SkillFilter;
    readonly label: string;
    readonly count: number;
  }[] = [
    {
      id: "all",
      label: t("settings.plugins.filters.all"),
      count: skills.length,
    },
    {
      id: "enabled",
      label: t("settings.plugins.filters.enabled"),
      count: skills.filter((s) => s.enabled).length,
    },
    {
      id: "mira",
      label: t("capabilities.skills.filterGlobalCustom"),
      count: skills.filter((s) => s.source === "global").length,
    },
    {
      id: "compat",
      label: t("capabilities.skills.filterCompat"),
      count: skills.filter((s) => s.source !== "global").length,
    },
  ];

  return (
    <div className="space-y-4">
      <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
        {t("capabilities.skills.globalSubtitle")}
      </p>

      {importError && (
        <div className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_25%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_5%,transparent)] px-3.5 py-2 text-[12px] text-[var(--danger)]">
          {importError}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="ui-search-box flex h-[30px] min-w-[200px] max-w-[300px] flex-1 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
          <Search
            className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Escape" &&
                query &&
                !e.nativeEvent.isComposing &&
                e.nativeEvent.keyCode !== 229
              ) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder={t("capabilities.skills.searchPlaceholder")}
            aria-label={t("capabilities.skills.searchPlaceholder")}
            className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
          />
          {query && (
            <IconButton
              small
              label={t("models.clearSearch")}
              onClick={() => setQuery("")}
            >
              <X className="size-3" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<SkillFilter>
            value={filter}
            onValueChange={setFilter}
            options={filterTabs.map((tab) => ({
              value: tab.id,
              label: tab.label,
              count: tab.count,
            }))}
          />

          <Button
            variant="secondary"
            size="sm"
            disabled={importing}
            onClick={() => void handleImportFolder()}
          >
            <FolderInput className="size-3.5" strokeWidth={1.5} />
            <span>{t("capabilities.skills.importFolder")}</span>
          </Button>
        </div>
      </div>

      {skills.length === 0 ? (
        <div className="flex flex-col items-center gap-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-12 text-center shadow-[var(--shadow-card)]">
          <BookOpen
            className="size-5 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <span className="text-[13px] text-[var(--fg-subtle)]">
            {t("capabilities.skills.empty")}
          </span>
        </div>
      ) : visibleSkills.length === 0 ? (
        <div className="py-12 text-center text-[13px] text-[var(--fg-subtle)]">
          {t("capabilities.skills.noMatch")}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
          {visibleSkills.map((skill) => (
            <SkillCard
              key={skill.name}
              skill={skill}
              contextMode="global"
              onSelect={() => setSelectedName(skill.name)}
              onToggle={(checked) =>
                void setSkillEnabledRpc({
                  name: skill.name,
                  enabled: checked,
                  scope: "global",
                })
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
