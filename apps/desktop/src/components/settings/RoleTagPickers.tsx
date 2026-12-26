import { Check, Plus, Search, Sparkles, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SkillItem } from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import type { TeamRoleItemView } from "./role-types.ts";

export interface RoleSpawnsPickerProps {
  readonly currentRoleName: string;
  readonly allRoles: readonly TeamRoleItemView[];
  /** `"*"`, array of role names, or `[]` when spawning is disallowed. */
  readonly value: readonly string[] | "*";
  readonly disabled?: boolean;
  readonly onChange: (next: readonly string[] | "*") => void;
}

export function RoleSpawnsPicker({
  currentRoleName,
  allRoles,
  value,
  disabled = false,
  onChange,
}: RoleSpawnsPickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const isWildcard = value === "*";
  const selectedList = isWildcard ? [] : value;
  const selectedSet = useMemo(() => new Set(selectedList), [selectedList]);

  const roleByName = useMemo(() => {
    const map: Record<string, TeamRoleItemView> = {};
    for (const r of allRoles) {
      map[r.name] = r;
    }
    return map;
  }, [allRoles]);

  const candidateRoles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allRoles
      .filter((r) => r.name !== currentRoleName)
      .filter((r) =>
        q
          ? `${r.name} ${getLocalizedRoleLabel(r, t)} ${r.description}`
              .toLowerCase()
              .includes(q)
          : true,
      );
  }, [allRoles, currentRoleName, search, t]);

  const toggleRole = (roleName: string) => {
    if (isWildcard) {
      onChange([roleName]);
      return;
    }
    if (selectedSet.has(roleName)) {
      onChange(selectedList.filter((n) => n !== roleName));
    } else {
      onChange([...selectedList, roleName]);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {isWildcard ? (
        <span className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-[color-mix(in_srgb,var(--brand)_22%,transparent)] bg-[var(--brand-soft)] px-2 font-mono text-[11.5px] font-medium text-[var(--brand)]">
          <span>* ({t("settings.rolesView.spawnsAll")})</span>
          {!disabled && (
            <button
              type="button"
              aria-label={t("common.remove")}
              onClick={() => onChange([])}
              className="ml-0.5 cursor-pointer rounded-sm opacity-75 hover:opacity-100"
            >
              <X className="size-3" strokeWidth={1.75} />
            </button>
          )}
        </span>
      ) : selectedList.length === 0 ? (
        <span className="text-[12px] text-[var(--fg-subtle)]">
          {t("settings.rolesView.spawnsNone")}
        </span>
      ) : (
        selectedList.map((name) => {
          const label = getLocalizedRoleLabel(roleByName[name] ?? name, t);
          const isLocalized = label !== name;
          const tag = (
            <span
              key={name}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] text-[var(--fg)]",
                !isLocalized && "font-mono",
              )}
            >
              <span>{label}</span>
              {!disabled && (
                <button
                  type="button"
                  aria-label={`${t("common.remove")} ${label}`}
                  onClick={() =>
                    onChange(selectedList.filter((item) => item !== name))
                  }
                  className="cursor-pointer rounded-sm text-[var(--fg-subtle)] hover:text-[var(--fg)]"
                >
                  <X className="size-3" strokeWidth={1.75} />
                </button>
              )}
            </span>
          );
          return isLocalized ? (
            <Tooltip key={name} content={name}>
              {tag}
            </Tooltip>
          ) : (
            tag
          );
        })
      )}

      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setSearch("");
        }}
      >
        <PopoverTrigger
          type="button"
          disabled={disabled}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[11.5px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--surface)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-45"
        >
          <Plus className="size-3" strokeWidth={1.5} />
          <span>{t("settings.rolesView.pickSpawns")}</span>
        </PopoverTrigger>

        <PopoverContent
          align="end"
          sideOffset={6}
          className="w-[248px] rounded-[12px] p-1.5"
        >
          <div className="ui-search-box mb-1.5 flex h-7 items-center gap-1.5 rounded-[6.5px] px-2">
            <Search
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("settings.rolesView.searchRolesShort")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
            />
          </div>

          {!search.trim() && (
            <div className="mb-1 border-b border-[var(--border)] pb-1">
              <button
                type="button"
                onClick={() => onChange(isWildcard ? [] : "*")}
                className={cn(
                  "flex h-7 w-full cursor-pointer items-center justify-between rounded-[6.5px] px-2 text-left text-[12px] transition-colors duration-[120ms]",
                  isWildcard
                    ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                    : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                )}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles
                    className="size-3.5 text-[var(--brand)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("settings.rolesView.spawnsAllowAll")}</span>
                </span>
                {isWildcard && (
                  <Check
                    className="size-3.5 text-[var(--brand)]"
                    strokeWidth={2}
                  />
                )}
              </button>
            </div>
          )}

          <div className="max-h-[208px] space-y-0.5 overflow-y-auto">
            {candidateRoles.map((r) => {
              const checked = !isWildcard && selectedSet.has(r.name);
              const label = getLocalizedRoleLabel(r, t);
              const isLocalized = label !== r.name;
              return (
                <button
                  key={r.name}
                  type="button"
                  onClick={() => toggleRole(r.name)}
                  className={cn(
                    "flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-[6.5px] px-2 text-left text-[12px] transition-colors duration-[120ms]",
                    checked
                      ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className={cn("truncate text-[12px]", !isLocalized && "font-mono")}>
                      {label}
                    </span>
                    {isLocalized && (
                      <span className="shrink-0 font-mono text-[10.5px] text-[var(--fg-subtle)]">
                        {r.name}
                      </span>
                    )}
                  </span>
                  {checked && (
                    <Check
                      className="size-3.5 shrink-0 text-[var(--brand)]"
                      strokeWidth={2}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export interface RoleSkillsPickerProps {
  readonly availableSkills: readonly SkillItem[];
  readonly value: readonly string[];
  readonly disabled?: boolean;
  readonly onChange: (next: readonly string[]) => void;
}

export function RoleSkillsPicker({
  availableSkills,
  value,
  disabled = false,
  onChange,
}: RoleSkillsPickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const selectedSet = useMemo(() => new Set(value), [value]);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return availableSkills;
    return availableSkills.filter((s) =>
      `${s.name} ${s.description}`.toLowerCase().includes(q),
    );
  }, [availableSkills, search]);

  const cleanDraft = search.trim().replace(/^\/+/, "");
  const canAddCustom =
    cleanDraft.length > 0 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(cleanDraft) &&
    !selectedSet.has(cleanDraft) &&
    !availableSkills.some((s) => s.name === cleanDraft);

  const toggleSkill = (name: string) => {
    if (selectedSet.has(name)) {
      onChange(value.filter((s) => s !== name));
    } else {
      onChange([...value, name]);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {value.length === 0 ? (
        <span className="text-[12px] text-[var(--fg-subtle)]">
          {t("settings.rolesView.skillsNone")}
        </span>
      ) : (
        value.map((skillName) => (
          <span
            key={skillName}
            className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 font-mono text-[11.5px] text-[var(--fg)]"
          >
            <span>{skillName}</span>
            {!disabled && (
              <button
                type="button"
                aria-label={`${t("common.remove")} ${skillName}`}
                onClick={() =>
                  onChange(value.filter((item) => item !== skillName))
                }
                className="cursor-pointer rounded-sm text-[var(--fg-subtle)] hover:text-[var(--fg)]"
              >
                <X className="size-3" strokeWidth={1.75} />
              </button>
            )}
          </span>
        ))
      )}

      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setSearch("");
        }}
      >
        <PopoverTrigger
          type="button"
          disabled={disabled}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[11.5px] font-medium text-[var(--fg-muted)] shadow-[var(--shadow-control)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--surface)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-45"
        >
          <Plus className="size-3" strokeWidth={1.5} />
          <span>{t("settings.rolesView.pickSkills")}</span>
        </PopoverTrigger>

        <PopoverContent
          align="end"
          sideOffset={6}
          className="w-[264px] rounded-[12px] p-1.5"
        >
          <div className="ui-search-box mb-1.5 flex h-7 items-center gap-1.5 rounded-[6.5px] px-2">
            <Search
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && canAddCustom) {
                  e.preventDefault();
                  onChange([...value, cleanDraft]);
                  setSearch("");
                }
              }}
              placeholder={t("settings.rolesView.searchSkillsShort")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
            />
          </div>

          <div className="max-h-[220px] space-y-0.5 overflow-y-auto">
            {filteredSkills.length === 0 && !canAddCustom && (
              <div className="px-2 py-4 text-center text-[12px] text-[var(--fg-subtle)]">
                {t("settings.rolesView.noMatchingSkills")}
              </div>
            )}

            {filteredSkills.map((skill) => {
              const checked = selectedSet.has(skill.name);
              return (
                <button
                  key={skill.name}
                  type="button"
                  onClick={() => toggleSkill(skill.name)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6.5px] px-2 py-1.5 text-left transition-colors duration-[120ms]",
                    checked
                      ? "bg-[var(--selected)] text-[var(--fg)]"
                      : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-[12px] font-medium">
                      {skill.name}
                    </div>
                    {skill.description && (
                      <div className="truncate text-[10.5px] text-[var(--fg-subtle)]">
                        {skill.description}
                      </div>
                    )}
                  </div>
                  {checked && (
                    <Check
                      className="size-3.5 shrink-0 text-[var(--brand)]"
                      strokeWidth={2}
                    />
                  )}
                </button>
              );
            })}

            {canAddCustom && (
              <button
                type="button"
                onClick={() => {
                  onChange([...value, cleanDraft]);
                  setSearch("");
                }}
                className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-[6.5px] px-2 text-left text-[12px] font-medium text-[var(--brand)] hover:bg-[var(--hover)]"
              >
                <Plus className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate font-mono">{cleanDraft}</span>
              </button>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
