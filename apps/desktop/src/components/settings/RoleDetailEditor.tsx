import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import {
  ChevronDown,
  ChevronUp,
  FileCode2,
  Plus,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { SkillItem } from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import {
  getLocalizedRoleLabel,
  pickLocalizedRoleMapLabel,
} from "../../lib/role-display.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { parseRefString } from "../models/presets.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { UnifiedModelEffortControl } from "../UnifiedModelEffortControl.tsx";
import {
  type ConfigLayer,
  joinModelAndEffort,
  layerBadgeClass,
  splitModelAndEffort,
} from "./config-layer-utils.ts";
import {
  extractOutputSchemaFields,
  extractPrimaryModelSpec,
  resolveRoleVisualMeta,
  type TeamRoleItemView,
} from "./role-types.ts";
import { RoleSkillsPicker, RoleSpawnsPicker } from "./RoleTagPickers.tsx";
import { ModelFallbackChainEditor } from "./ModelFallbackChainEditor.tsx";
import type { ModelRoleRow } from "../DefaultModelsSettingsTab.tsx";

export interface SaveRolePayload {
  readonly name: string;
  readonly label?: string | Readonly<Record<string, string>> | null;
  readonly description: string;
  readonly body: string;
  readonly model: string | null;
  readonly thinkingLevel: ThinkingLevel | null;
  readonly readOnly: boolean;
  readonly spawns: readonly string[] | "*" | null;
  readonly autoloadSkills: readonly string[] | null;
}

export interface RoleDetailEditorProps {
  readonly mode: "global" | "project";
  readonly role: TeamRoleItemView | null;
  readonly allRoles: readonly TeamRoleItemView[];
  readonly availableSkills: readonly SkillItem[];
  readonly isNew: boolean;
  readonly saving: boolean;
  readonly onCancelNew: () => void;
  readonly onSave: (
    payload: SaveRolePayload,
    options?: { readonly silent?: boolean },
  ) => Promise<void>;
  readonly onDeleteOrReset: (roleName: string) => Promise<void>;
  readonly onToggleEnabled?: (enabled: boolean) => Promise<void>;
  /** Model roles (`model.role.list`) so a role bound to `@<modelRole>` can edit its backup chain. */
  readonly modelRoles?: readonly ModelRoleRow[];
  readonly onFallbacksChange?: (
    modelRoleKey: string,
    next: readonly string[],
  ) => Promise<void>;
}

function sourceToBadgeLayer(
  role: TeamRoleItemView,
  mode: "global" | "project",
): ConfigLayer {
  if (mode === "project") {
    if (role.source === "local-mira") return "local";
    if (role.source === "project-mira") return "project";
    if (role.source === "project-omp") return "compat";
    return "global";
  }
  switch (role.source) {
    case "user-mira":
    case "config-path":
      return "global";
    case "project-omp":
    case "user-omp":
      return "compat";
    default:
      return "default";
  }
}

function isOwnedInCurrentMode(
  role: TeamRoleItemView | null,
  mode: "global" | "project",
): boolean {
  if (!role) return false;
  if (mode === "global") {
    return role.source === "user-mira";
  }
  return role.source === "local-mira" || role.source === "project-mira";
}

function normalizeSpawnsState(
  spawns: readonly string[] | "*" | undefined,
): readonly string[] | "*" {
  if (!spawns) return [];
  if (spawns === "*") return "*";
  return spawns;
}

function resolveInitialRoleModel(
  role: TeamRoleItemView | null,
): ModelRef | null {
  if (!role) return null;
  const spec = extractPrimaryModelSpec(role.modelSpec);
  if (spec.startsWith("@")) {
    if (role.resolvedModel) return role.resolvedModel;
    if (role.resolvedModelRef) {
      const parsed = splitModelAndEffort(role.resolvedModelRef);
      return parsed.modelRef ? parseRefString(parsed.modelRef) : null;
    }
    return null;
  }
  const parsed = splitModelAndEffort(spec);
  if (parsed.modelRef) {
    return parseRefString(initialRoleRef(parsed.modelRef));
  }
  return role.resolvedModel ?? null;
}

const PROMPT_COLLAPSED_MAX_HEIGHT = 240;
const PROMPT_OVERFLOW_HYSTERESIS = 32;
const PROMPT_EDIT_COLLAPSED_MAX_HEIGHT = 320;

export function RoleDetailEditor({
  mode,
  role,
  allRoles,
  availableSkills,
  isNew,
  saving,
  onCancelNew,
  onSave,
  onDeleteOrReset,
  onToggleEnabled,
  modelRoles,
  onFallbacksChange,
}: RoleDetailEditorProps) {
  const { t, i18n } = useTranslation();
  // Compact: fixed-width fields go full width and the model control wraps under its label.
  const compact = useLayoutMode() === "compact";
  const descTextareaRef = useRef<HTMLTextAreaElement>(null);
  const promptTextareaRef = useRef<HTMLTextAreaElement>(null);
  const promptPreviewInnerRef = useRef<HTMLDivElement>(null);
  const wasNewRef = useRef(isNew);

  const [promptExpanded, setPromptExpanded] = useState(false);
  const [previewOverflowing, setPreviewOverflowing] = useState(false);
  const [editOverflowing, setEditOverflowing] = useState(false);

  const initialSpec = extractPrimaryModelSpec(role?.modelSpec);
  const initialParsed = splitModelAndEffort(
    initialSpec.startsWith("@") ? "" : initialSpec,
  );

  const initialDisplayLabel = useMemo(() => {
    if (!role) return "";
    if (role.labels) {
      return pickLocalizedRoleMapLabel(role.labels, i18n.language) ?? "";
    }
    return role.label && role.label.toLowerCase() !== role.name.toLowerCase()
      ? role.label
      : "";
  }, [role, i18n.language]);

  const [name, setName] = useState(role?.name ?? "");
  const [displayNameInput, setDisplayNameInput] = useState(initialDisplayLabel);
  const [description, setDescription] = useState(role?.description ?? "");
  const [directModel, setDirectModel] = useState<ModelRef | null>(() =>
    resolveInitialRoleModel(role),
  );
  const [legacyUnresolvedSpec, setLegacyUnresolvedSpec] = useState<
    string | null
  >(() =>
    initialSpec.startsWith("@") && !resolveInitialRoleModel(role)
      ? initialSpec
      : null,
  );
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | null>(
    () => role?.thinkingLevel ?? initialParsed.effort ?? null,
  );
  const [readOnly, setReadOnly] = useState(Boolean(role?.readOnly));
  const [spawns, setSpawns] = useState<readonly string[] | "*">(() =>
    normalizeSpawnsState(role?.spawns),
  );
  const [skills, setSkills] = useState<readonly string[]>(
    () => role?.autoloadSkills ?? [],
  );
  const [body, setBody] = useState(role?.body ?? "");
  const [bodyTab, setBodyTab] = useState<"preview" | "edit">(() =>
    isNew ? "edit" : "preview",
  );
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);

  const roleIdentityKey = isNew ? "__new__" : (role?.name ?? "");

  // Sync draft state when switching roles or when backend role refreshes cleanly
  useEffect(() => {
    const spec = extractPrimaryModelSpec(role?.modelSpec);
    const parsed = splitModelAndEffort(spec.startsWith("@") ? "" : spec);
    const resolvedModel = resolveInitialRoleModel(role);
    setName(role?.name ?? "");
    setDisplayNameInput(initialDisplayLabel);
    setDescription(role?.description ?? "");
    setDirectModel(resolvedModel);
    setLegacyUnresolvedSpec(
      spec.startsWith("@") && !resolvedModel ? spec : null,
    );
    setThinkingLevel(role?.thinkingLevel ?? parsed.effort ?? null);
    setReadOnly(Boolean(role?.readOnly));
    setSpawns(normalizeSpawnsState(role?.spawns));
    setSkills(role?.autoloadSkills ?? []);
    setBody(role?.body ?? "");
    setPromptExpanded(false);
    if (isNew) {
      setBodyTab("edit");
    } else if (wasNewRef.current) {
      setBodyTab("preview");
    }
    wasNewRef.current = isNew;
  }, [roleIdentityKey, role, isNew, initialDisplayLabel]);

  useLayoutEffect(() => {
    const el = descTextareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(38, el.scrollHeight + 2)}px`;
  }, [description, roleIdentityKey]);

  // Measure actual Markdown preview height so short prompts fit tightly and long prompts collapse
  useLayoutEffect(() => {
    if (bodyTab !== "preview") return;
    const el = promptPreviewInnerRef.current;
    if (!el) return;
    const measure = () => {
      setPreviewOverflowing(
        el.scrollHeight > PROMPT_COLLAPSED_MAX_HEIGHT + PROMPT_OVERFLOW_HYSTERESIS,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [body, bodyTab, roleIdentityKey]);

  // Auto-size edit textarea to actual content height with optional collapsed cap
  useLayoutEffect(() => {
    if (bodyTab !== "edit") return;
    const el = promptTextareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    const naturalHeight = Math.max(108, el.scrollHeight + 2);
    const overflows =
      naturalHeight > PROMPT_EDIT_COLLAPSED_MAX_HEIGHT + PROMPT_OVERFLOW_HYSTERESIS;
    setEditOverflowing(overflows);
    el.style.height = `${
      overflows && !promptExpanded
        ? PROMPT_EDIT_COLLAPSED_MAX_HEIGHT
        : naturalHeight
    }px`;
  }, [body, bodyTab, promptExpanded, roleIdentityKey]);

  const effectiveModelSpec = useMemo<string | null>(() => {
    if (directModel) {
      const base = directModel.provider
        ? `${directModel.provider}/${directModel.id}`
        : directModel.id;
      return joinModelAndEffort(base, undefined);
    }
    if (legacyUnresolvedSpec) {
      return legacyUnresolvedSpec;
    }
    return null;
  }, [directModel, legacyUnresolvedSpec]);

  const isTextDirty = useMemo(() => {
    if (isNew) return true;
    if (!role) return false;
    return (
      displayNameInput.trim() !== initialDisplayLabel.trim() ||
      description.trim() !== (role.description ?? "").trim() ||
      body.trim() !== (role.body ?? "").trim()
    );
  }, [isNew, role, displayNameInput, initialDisplayLabel, description, body]);

  const cleanName = name.trim();
  const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(cleanName);
  const canSaveText =
    !saving && validName && body.trim().length > 0 && (isNew || isTextDirty);

  const buildPayload = useCallback(
    (overrides?: Partial<SaveRolePayload>): SaveRolePayload => {
      const nextSpawns = overrides?.spawns !== undefined ? overrides.spawns : spawns;
      const normalizedSpawns =
        nextSpawns === "*"
          ? "*"
          : Array.isArray(nextSpawns) && nextSpawns.length > 0
            ? nextSpawns
            : null;
      const nextSkills =
        overrides?.autoloadSkills !== undefined
          ? overrides.autoloadSkills
          : skills;
      const normalizedSkills =
        Array.isArray(nextSkills) && nextSkills.length > 0 ? nextSkills : null;

      const labelChanged =
        isNew
          ? displayNameInput.trim().length > 0
          : displayNameInput.trim() !== initialDisplayLabel.trim();
      let nextLabel: string | Readonly<Record<string, string>> | null | undefined;
      if (overrides?.label !== undefined) {
        nextLabel = overrides.label;
      } else if (labelChanged) {
        const trimmed = displayNameInput.trim();
        if (!trimmed) {
          if (role?.labels && Object.keys(role.labels).length > 1) {
            const copy = { ...role.labels };
            delete copy[i18n.language];
            nextLabel = Object.keys(copy).length > 0 ? copy : null;
          } else {
            nextLabel = null;
          }
        } else if (role?.labels) {
          nextLabel = {
            ...role.labels,
            [i18n.language]: trimmed,
          };
        } else {
          nextLabel = trimmed;
        }
      }

      return {
        name: overrides?.name ?? cleanName,
        ...(nextLabel !== undefined ? { label: nextLabel } : {}),
        description: (overrides?.description ?? description).trim(),
        body: overrides?.body ?? body,
        model: overrides?.model !== undefined ? overrides.model : effectiveModelSpec,
        thinkingLevel:
          overrides?.thinkingLevel !== undefined
            ? overrides.thinkingLevel
            : thinkingLevel,
        readOnly: overrides?.readOnly ?? readOnly,
        spawns: normalizedSpawns,
        autoloadSkills: normalizedSkills,
      };
    },
    [
      spawns,
      skills,
      isNew,
      role?.labels,
      i18n.language,
      displayNameInput,
      initialDisplayLabel,
      cleanName,
      description,
      body,
      effectiveModelSpec,
      thinkingLevel,
      readOnly,
    ],
  );

  /**
   * Instant persistence for structured controls (model, effort, read-only, spawns, skills)
   * on existing roles — matching Mira's immediate-apply settings convention.
   */
  const applyStructuredChange = useCallback(
    (overrides: Partial<SaveRolePayload>) => {
      if (isNew || !role) return;
      void onSave(buildPayload(overrides), { silent: true });
    },
    [isNew, role, onSave, buildPayload],
  );

  const handleSaveText = useCallback(async () => {
    if (!canSaveText) return;
    await onSave(buildPayload());
  }, [canSaveText, onSave, buildPayload]);

  const handleDiscardText = useCallback(() => {
    if (!role) return;
    setDisplayNameInput(initialDisplayLabel);
    setDescription(role.description ?? "");
    setBody(role.body ?? "");
  }, [role, initialDisplayLabel]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (canSaveText) {
          e.preventDefault();
          void handleSaveText();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canSaveText, handleSaveText]);

  const handlePromptKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${body.slice(0, start)}  ${body.slice(end)}`;
      setBody(next);
      requestAnimationFrame(() => {
        el.selectionStart = start + 2;
        el.selectionEnd = start + 2;
      });
    }
  };

  // Backup chains live on model roles; a team role bound to `@<modelRole>` edits that chain.
  const fallbackRoleKey = useMemo(() => {
    if (isNew || !role) return null;
    const spec = extractPrimaryModelSpec(role.modelSpec);
    return spec.startsWith("@") && spec.length > 1 ? (spec.slice(1).split(":")[0] ?? null) : null;
  }, [isNew, role]);
  const fallbackRow = useMemo(
    () => (fallbackRoleKey ? modelRoles?.find((r) => r.name === fallbackRoleKey) : undefined),
    [fallbackRoleKey, modelRoles],
  );

  const modelBindingSubtext = useMemo(() => {
    if (directModel) {
      return directModel.provider
        ? `${directModel.provider}/${directModel.id}`
        : directModel.id;
    }
    if (legacyUnresolvedSpec) {
      return legacyUnresolvedSpec;
    }
    return t("settings.rolesView.fieldModelBindingHintShort");
  }, [directModel, legacyUnresolvedSpec, t]);

  const outputFields = useMemo(
    () => extractOutputSchemaFields(role?.outputSchema),
    [role?.outputSchema],
  );

  if (!isNew && !role) {
    return null;
  }

  const ownedInCurrentScope = isOwnedInCurrentMode(role, mode);
  const hasFallback = Boolean(role?.hasLowerFallback);
  const visual = resolveRoleVisualMeta(isNew ? cleanName || "new" : role!.name);
  const RoleIcon = isNew ? Plus : visual.icon;

  const badgeLabel = !role
    ? ""
    : mode === "project"
      ? ownedInCurrentScope
        ? t("projectSettings.overrideBadge")
        : t("projectSettings.inheritedBadge")
      : role.source === "user-mira" && role.lowerSource === "builtin"
        ? t("settings.rolesView.builtinCustomizedBadge")
        : role.source === "user-mira"
          ? t("settings.rolesView.customBadge")
          : t(`settings.teamView.roleSources.${role.source}`);

  const displayLabel = !isNew && role ? getLocalizedRoleLabel(role, t) : "";
  const hasLocalizedLabel = Boolean(!isNew && role && displayLabel !== role.name);

  const shortenedPath = role?.filePath
    ? role.filePath.replace(/^\/(?:Users|home)\/[^/]+/, "~")
    : null;

  const promptLineCount = body ? body.split(/\r?\n/).length : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 pb-4">
      {/* Studio Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            aria-hidden="true"
            style={{
              color: isNew ? "var(--brand)" : visual.toneVar,
              backgroundColor: isNew
                ? "var(--brand-soft)"
                : `color-mix(in srgb, ${visual.toneVar} 10%, transparent)`,
              borderColor: isNew
                ? "color-mix(in srgb, var(--brand) 22%, transparent)"
                : `color-mix(in srgb, ${visual.toneVar} 18%, transparent)`,
            }}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border"
          >
            <RoleIcon className="size-4" strokeWidth={1.5} />
          </span>

          {isNew ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <Input
                mono
                size="sm"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="role-id (e.g. frontend-reviewer)"
                aria-label={t("settings.rolesView.fieldName")}
                className={compact ? "w-full" : "w-[210px]"}
              />
              <Input
                size="sm"
                value={displayNameInput}
                onChange={(e) => setDisplayNameInput(e.target.value)}
                placeholder={t("settings.rolesView.fieldDisplayName")}
                aria-label={t("settings.rolesView.fieldDisplayName")}
                className={compact ? "w-full" : "w-[180px]"}
              />
            </div>
          ) : (
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3
                  className={cn(
                    "truncate text-[14.5px] font-medium tracking-[-0.012em] text-[var(--fg)]",
                    !hasLocalizedLabel && "font-mono",
                  )}
                >
                  {displayLabel}
                </h3>
                {hasLocalizedLabel && (
                  <span className="font-mono text-[11.5px] text-[var(--fg-subtle)]">
                    {role!.name}
                  </span>
                )}
                <span
                  className={cn(
                    "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                    layerBadgeClass(sourceToBadgeLayer(role!, mode)),
                  )}
                >
                  {badgeLabel}
                </span>
              </div>

              {shortenedPath ? (
                <div className="mt-0.5 flex items-center gap-1 text-[11px] text-[var(--fg-subtle)]">
                  <FileCode2 className="size-3 shrink-0" strokeWidth={1.5} />
                  {role?.filePath ? (
                    <OpenInControl
                      targetPath={role.filePath}
                      targetKind="file"
                      variant="inline-path"
                      displayLabel={shortenedPath}
                      align="start"
                    />
                  ) : (
                    <span className="truncate font-mono">{shortenedPath}</span>
                  )}
                </div>
              ) : (
                <p className="mt-0.5 text-[11px] text-[var(--fg-subtle)]">
                  {mode === "project"
                    ? t("settings.rolesView.inheritedShortHint")
                    : t("settings.rolesView.builtinShortHint")}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Right Header Actions */}
        <div className="flex shrink-0 items-center gap-2">
          {isNew ? (
            <>
              <Button variant="ghost" size="sm" onClick={onCancelNew}>
                <span>{t("common.cancel")}</span>
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canSaveText}
                onClick={() => void handleSaveText()}
              >
                <Save className="size-3.5" strokeWidth={1.5} />
                <span>{t("settings.rolesView.saveRole")}</span>
              </Button>
            </>
          ) : (
            <>
              {isTextDirty && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={handleDiscardText}
                  >
                    <span>{t("settings.rolesView.discardEdits")}</span>
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!canSaveText}
                    onClick={() => void handleSaveText()}
                  >
                    <Save className="size-3.5" strokeWidth={1.5} />
                    <span>{t("settings.rolesView.saveChanges")}</span>
                  </Button>
                </>
              )}

              {ownedInCurrentScope && role && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => setConfirmRemoveOpen(true)}
                  className="text-[var(--fg-muted)] hover:text-[var(--danger)]"
                >
                  {hasFallback ? (
                    <RotateCcw className="size-3.5" strokeWidth={1.5} />
                  ) : (
                    <Trash2 className="size-3.5" strokeWidth={1.5} />
                  )}
                  <span>
                    {hasFallback
                      ? mode === "project"
                        ? t("projectSettings.resetToGlobal")
                        : t("settings.rolesView.restoreDefaultRole")
                      : t("settings.rolesView.deleteRole")}
                  </span>
                </Button>
              )}

              {role && onToggleEnabled && (
                <Switch
                  aria-label={displayLabel}
                  checked={!role.disabled}
                  onCheckedChange={(checked) => void onToggleEnabled(checked)}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* Display Name & Auto-Sizing Summary */}
      <div className="space-y-2">
        {!isNew && (
          <Input
            size="sm"
            value={displayNameInput}
            onChange={(e) => setDisplayNameInput(e.target.value)}
            placeholder={t("settings.rolesView.fieldDisplayNamePlaceholder")}
            aria-label={t("settings.rolesView.fieldDisplayName")}
            className="w-full"
          />
        )}
        <textarea
          ref={descTextareaRef}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={1}
          placeholder={t("settings.rolesView.fieldDescriptionPlaceholder")}
          aria-label={t("settings.rolesView.fieldDescription")}
          className="ui-input block min-h-[38px] w-full resize-none overflow-hidden rounded-[8px] px-3 py-2 leading-[1.55]"
        />
      </div>

      {/* Compact Capabilities & Boundaries Card */}
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        {/* Row 1: Unified Model + Thinking Effort */}
        <div
          className={cn(
            "flex items-center justify-between gap-3 px-3.5 py-2.5",
            compact && "flex-wrap",
          )}
        >
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.rolesView.fieldModelBinding")}
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
              {modelBindingSubtext}
            </div>
          </div>

          <UnifiedModelEffortControl
            size="sm"
            fullWidth={compact}
            modelWidthClass={
              compact
                ? undefined
                : mode === "project"
                  ? "w-[168px] shrink-0"
                  : "w-[196px] shrink-0"
            }
            placeholder={t("settings.rolesView.bindingInherit")}
            allowFallbackLevels
            value={directModel}
            effortValue={thinkingLevel}
            onModelChange={(ref, pickedEffort) => {
              setLegacyUnresolvedSpec(null);
              setDirectModel(ref);
              if (!ref) {
                setThinkingLevel(null);
                applyStructuredChange({ model: null, thinkingLevel: null });
                return;
              }
              const base = ref.provider
                ? `${ref.provider}/${ref.id}`
                : ref.id;
              const nextEffort = pickedEffort ?? thinkingLevel;
              if (pickedEffort) {
                setThinkingLevel(pickedEffort);
              }
              applyStructuredChange({
                model: joinModelAndEffort(base, undefined),
                thinkingLevel: nextEffort,
              });
            }}
            onEffortChange={(nextEffort) => {
              setThinkingLevel(nextEffort);
              applyStructuredChange({ thinkingLevel: nextEffort });
            }}
          />
        </div>

        {fallbackRoleKey && fallbackRow && onFallbacksChange && (
          <div className="px-3.5 pb-2.5">
            <ModelFallbackChainEditor
              items={fallbackRow.fallbacks ?? []}
              hasPrimary={Boolean(fallbackRow.model)}
              onChange={(next) => onFallbacksChange(fallbackRoleKey, next)}
            />
          </div>
        )}

        {/* Row 2: Read-only Access */}
        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.rolesView.fieldReadOnly")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.rolesView.fieldReadOnlyHint")}
            </div>
          </div>
          <Switch
            size="sm"
            checked={readOnly}
            onCheckedChange={(checked) => {
              setReadOnly(checked);
              applyStructuredChange({ readOnly: checked });
            }}
          />
        </div>

        {/* Row 3: Allowed Sub-Roles (Interactive Pill Picker) */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.rolesView.fieldSpawnsShort")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.rolesView.fieldSpawnsHint")}
            </div>
          </div>
          <RoleSpawnsPicker
            currentRoleName={cleanName}
            allRoles={allRoles}
            value={spawns}
            disabled={saving}
            onChange={(next) => {
              setSpawns(next);
              applyStructuredChange({ spawns: next });
            }}
          />
        </div>

        {/* Row 4: Autoloaded Skills (Interactive Pill Picker) */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.rolesView.fieldSkillsShort")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
              {t("settings.rolesView.fieldSkillsHint")}
            </div>
          </div>
          <RoleSkillsPicker
            availableSkills={availableSkills}
            value={skills}
            disabled={saving}
            onChange={(next) => {
              setSkills(next);
              applyStructuredChange({ autoloadSkills: next });
            }}
          />
        </div>

        {/* Row 5 (Conditional): Structured Output Contract */}
        {outputFields.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("settings.rolesView.fieldOutputContract")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.rolesView.fieldOutputContractHint")}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {outputFields.map((f) => {
                const chip = (
                  <span
                    key={f.name}
                    className="inline-flex h-5.5 items-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 font-mono text-[11px] text-[var(--fg-muted)]"
                  >
                    {f.name}
                    {f.optional && (
                      <span className="ml-0.5 text-[var(--fg-subtle)]">?</span>
                    )}
                  </span>
                );
                return f.description ? (
                  <Tooltip key={f.name} content={f.description}>
                    {chip}
                  </Tooltip>
                ) : (
                  chip
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* System Prompt Studio (Natural Content Height + Max-Height Collapsible Cap) */}
      <div className="shrink-0 overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2">
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("settings.rolesView.promptSectionTitle")}
            </span>
            <span className="text-[11px] tabular-nums text-[var(--fg-subtle)]">
              {t("settings.rolesView.promptStats", {
                lines: promptLineCount,
                chars: body.length,
              })}
            </span>
            {!isNew && isTextDirty && (
              <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium text-[var(--brand)]">
                {t("settings.rolesView.unsavedBadge")}
              </span>
            )}
            {!isNew && role?.source === "builtin" && (
              <span className="text-[11px] text-[var(--fg-subtle)]">
                {t("settings.rolesView.builtinPromptHint")}
              </span>
            )}
          </div>

          <SegmentedControl<"preview" | "edit">
            value={bodyTab}
            onValueChange={(next) => {
              setBodyTab(next);
              if (next === "edit") {
                requestAnimationFrame(() => promptTextareaRef.current?.focus());
              }
            }}
            options={[
              { value: "preview", label: t("settings.rolesView.tabPreview") },
              { value: "edit", label: t("settings.rolesView.tabEdit") },
            ]}
          />
        </div>

        {bodyTab === "edit" ? (
          <div>
            <textarea
              ref={promptTextareaRef}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={handlePromptKeyDown}
              rows={4}
              placeholder={t("settings.rolesView.promptPlaceholder")}
              className={cn(
                "block w-full resize-none bg-[var(--control-bg)] px-4 py-3 font-mono text-[12.5px] leading-[1.65] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none",
                editOverflowing && !promptExpanded
                  ? "overflow-y-auto"
                  : "overflow-hidden",
              )}
            />
            {editOverflowing && (
              <button
                type="button"
                onClick={() => setPromptExpanded((v) => !v)}
                className="flex h-8 w-full cursor-pointer items-center justify-center gap-1 border-t border-[var(--border)] bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                {promptExpanded ? (
                  <>
                    <span>{t("settings.rolesView.collapsePrompt")}</span>
                    <ChevronUp className="size-3.5" strokeWidth={1.5} />
                  </>
                ) : (
                  <>
                    <span>
                      {t("settings.rolesView.expandPrompt", {
                        lines: promptLineCount,
                      })}
                    </span>
                    <ChevronDown className="size-3.5" strokeWidth={1.5} />
                  </>
                )}
              </button>
            )}
          </div>
        ) : (
          <div>
            <div
              onDoubleClick={() => {
                setBodyTab("edit");
                requestAnimationFrame(() => promptTextareaRef.current?.focus());
              }}
              style={
                previewOverflowing && !promptExpanded
                  ? { maxHeight: `${PROMPT_COLLAPSED_MAX_HEIGHT}px` }
                  : undefined
              }
              className={cn(
                "relative",
                previewOverflowing && !promptExpanded && "overflow-hidden",
              )}
            >
              <div ref={promptPreviewInnerRef} className="px-4 py-3">
                {body.trim() ? (
                  <MarkdownContent content={body} />
                ) : (
                  <span className="text-[12.5px] text-[var(--fg-subtle)]">
                    —
                  </span>
                )}
              </div>

              {previewOverflowing && !promptExpanded && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-[var(--surface-raised)] via-[var(--surface-raised)]/85 to-transparent"
                />
              )}
            </div>

            {previewOverflowing && (
              <button
                type="button"
                onClick={() => setPromptExpanded((v) => !v)}
                className="flex h-8 w-full cursor-pointer items-center justify-center gap-1 border-t border-[var(--border)] bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                {promptExpanded ? (
                  <>
                    <span>{t("settings.rolesView.collapsePrompt")}</span>
                    <ChevronUp className="size-3.5" strokeWidth={1.5} />
                  </>
                ) : (
                  <>
                    <span>
                      {t("settings.rolesView.expandPrompt", {
                        lines: promptLineCount,
                      })}
                    </span>
                    <ChevronDown className="size-3.5" strokeWidth={1.5} />
                  </>
                )}
              </button>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmRemoveOpen}
        title={
          hasFallback
            ? mode === "project"
              ? t("projectSettings.resetToGlobal")
              : t("settings.rolesView.restoreDefaultRole")
            : t("settings.rolesView.deleteRole")
        }
        description={
          hasFallback
            ? t("settings.rolesView.confirmResetRoleDesc", {
                name: displayLabel || role?.name || "",
              })
            : t("settings.rolesView.confirmDeleteRoleDesc", {
                name: displayLabel || role?.name || "",
              })
        }
        confirmLabel={
          hasFallback
            ? mode === "project"
              ? t("projectSettings.resetToGlobal")
              : t("settings.rolesView.restoreDefaultRole")
            : t("settings.rolesView.deleteRole")
        }
        cancelLabel={t("common.cancel")}
        busy={saving}
        onCancel={() => setConfirmRemoveOpen(false)}
        onConfirm={() => {
          setConfirmRemoveOpen(false);
          if (role) {
            void onDeleteOrReset(role.name);
          }
        }}
      />
    </div>
  );
}

function initialRoleRef(raw: string): string {
  return raw.trim();
}
