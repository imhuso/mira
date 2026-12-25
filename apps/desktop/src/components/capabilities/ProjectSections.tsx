import { formatUserError } from "../../lib/humanize-error.ts";
import {
  BookText,
  FileText,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Maximize2,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  addRuleDirRpc,
  CAPABILITIES_CHANGED_EVENT,
  fetchWorkspaceContextFilesRpc,
  fetchWorkspaceRulesRpc,
  removeRuleDirRpc,
  type ContextFileItem,
  type RulesSummaryView,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { isTauriEnvironment } from "../../lib/core-client.ts";
import {
  FALLBACK_DEFAULT_WORKTREE_DIR,
  fetchProjectWorktreeConfig,
  pickDirectoryPath,
  sanitizeProjectSlug,
  updateProjectDefaultUseWorktree,
  updateProjectWorktreeDir,
  type GitWorktreeConfigView,
} from "../../lib/worktree-client.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { layerBadgeClass, type ConfigLayer } from "../settings/config-layer-utils.ts";
import { OpenInControl } from "../OpenInControl.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { PathPicker } from "../ui/path-picker.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { MarkdownPreviewDialog } from "./MarkdownPreviewDialog.tsx";

const INSTRUCTION_PREVIEW_MAX_LINES = 8;
const INSTRUCTION_PREVIEW_MAX_CHARS = 480;

interface ContextExplainEntry {
  readonly key: string;
  readonly value: unknown;
  readonly source: ConfigLayer;
  readonly layers: readonly { readonly layer: ConfigLayer; readonly defined: boolean }[];
}

function buildInstructionPreview(raw: string): {
  readonly preview: string;
  readonly truncated: boolean;
  readonly totalLines: number;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { preview: "", truncated: false, totalLines: 0 };
  }
  const lines = trimmed.split(/\r?\n/);
  const totalLines = lines.length;
  let sliced = lines.slice(0, INSTRUCTION_PREVIEW_MAX_LINES).join("\n");
  let truncated = totalLines > INSTRUCTION_PREVIEW_MAX_LINES;
  if (sliced.length > INSTRUCTION_PREVIEW_MAX_CHARS) {
    sliced = sliced.slice(0, INSTRUCTION_PREVIEW_MAX_CHARS).trimEnd();
    truncated = true;
  }
  return {
    preview: truncated ? `${sliced}\n…` : sliced,
    truncated,
    totalLines,
  };
}

export function ProjectInstructionsSection({
  projectPath,
}: {
  readonly projectPath: string;
}) {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const [files, setFiles] = useState<readonly ContextFileItem[]>([]);
  const [rules, setRules] = useState<RulesSummaryView>({ dirs: [], files: [] });
  const [ctxEntries, setCtxEntries] = useState<
    Record<string, ContextExplainEntry>
  >({});
  const [loading, setLoading] = useState(true);
  const [dirInput, setDirInput] = useState("");
  const [savingRule, setSavingRule] = useState(false);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [viewingFile, setViewingFile] = useState<ContextFileItem | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [ctxList, rulesRes, sectionRes] = await Promise.all([
        fetchWorkspaceContextFilesRpc(projectPath).catch(() => []),
        fetchWorkspaceRulesRpc(projectPath).catch(() => ({
          dirs: [],
          files: [],
        })),
        getCoreClient()
          .query<
            { namespace: string; cwd: string },
            { entries: readonly ContextExplainEntry[] }
          >({
            name: "config.section",
            params: { namespace: "context", cwd: projectPath },
          })
          .catch(() => null),
      ]);
      setFiles(ctxList);
      setRules(rulesRes);
      if (sectionRes?.entries) {
        const map: Record<string, ContextExplainEntry> = {};
        for (const e of sectionRes.entries) {
          map[e.key] = e;
        }
        setCtxEntries(map);
      }
    } finally {
      setLoading(false);
    }
  }, [projectPath]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const handler = () => void loadAll();
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, handler);
    if (!connected) {
      return () =>
        window.removeEventListener(CAPABILITIES_CHANGED_EVENT, handler);
    }
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void loadAll();
      }
    });
    return () => {
      window.removeEventListener(CAPABILITIES_CHANGED_EVENT, handler);
      unsub();
    };
  }, [connected, loadAll]);

  const handleOverrideContextKey = async (
    key:
      | "context.global.enabled"
      | "context.compat.claudeGlobal"
      | "context.compat.claudeProject",
    checked: boolean,
  ) => {
    if (!connected) return;
    await getCoreClient().dispatch({
      name: "config.set",
      payload: {
        key,
        value: checked,
        scope: "local",
        cwd: projectPath,
      },
    });
    await loadAll();
  };

  const handleResetContextKey = async (
    key:
      | "context.global.enabled"
      | "context.compat.claudeGlobal"
      | "context.compat.claudeProject",
  ) => {
    if (!connected) return;
    await getCoreClient().dispatch({
      name: "config.unset",
      payload: {
        key,
        scope: "local",
        cwd: projectPath,
      },
    });
    await loadAll();
  };

  const handleAddRuleDir = async (rawDir: string) => {
    const trimmed = rawDir.trim();
    if (!trimmed) return;
    setSavingRule(true);
    setRuleError(null);
    try {
      const updated = await addRuleDirRpc({
        dir: trimmed,
        cwd: projectPath,
        scope: "local",
      });
      setRules(updated);
      setDirInput("");
    } catch (err: unknown) {
      setRuleError(formatUserError(err, t));
    } finally {
      setSavingRule(false);
    }
  };

  const handlePickRuleDir = async () => {
    const picked = await pickDirectoryPath("projectSettings.rules.pickDirTitle");
    if (picked) {
      await handleAddRuleDir(picked);
    }
  };

  const handleRemoveRuleDir = async (dir: string, source: string) => {
    setSavingRule(true);
    setRuleError(null);
    try {
      const updated = await removeRuleDirRpc({
        dir,
        cwd: projectPath,
        scope: source === "project" ? "project" : "local",
      });
      setRules(updated);
    } catch (err: unknown) {
      setRuleError(formatUserError(err, t));
    } finally {
      setSavingRule(false);
    }
  };

  const toggleRows: readonly {
    readonly key:
      | "context.global.enabled"
      | "context.compat.claudeGlobal"
      | "context.compat.claudeProject";
    readonly label: string;
  }[] = [
    {
      key: "context.global.enabled",
      label: t("capabilities.skills.contextGlobalToggle"),
    },
    {
      key: "context.compat.claudeGlobal",
      label: t("capabilities.skills.contextClaudeGlobalToggle"),
    },
    {
      key: "context.compat.claudeProject",
      label: t("capabilities.skills.contextClaudeProjectToggle"),
    },
  ];

  const dirEntries =
    rules.entries ??
    rules.dirs.map((d) => ({ dir: d, source: "local" as const }));

  return (
    <div className="space-y-6">
      <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
        {t("projectSettings.instructions.inheritanceBanner")}
      </p>

      {/* 1. Inherited & Overridable Context Toggles */}
      <section className="space-y-2.5">
        <h4 className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
          {t("projectSettings.instructions.togglesTitle")}
        </h4>
        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          {toggleRows.map((row) => {
            const entry = ctxEntries[row.key];
            const checked = entry ? entry.value !== false : true;
            const definedLocal = Boolean(
              entry?.layers.some((l) => l.layer === "local" && l.defined),
            );
            const isProjectOverridden =
              definedLocal || entry?.source === "project";
            return (
              <div
                key={row.key}
                className="flex items-center justify-between gap-4 px-4 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-[12.5px] text-[var(--fg)]">
                    {row.label}
                  </span>
                  {isProjectOverridden && (
                    <span
                      className={cn(
                        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                        layerBadgeClass("local"),
                      )}
                    >
                      {t("projectSettings.overrideBadge")}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <div className="flex w-7 justify-center">
                    <IconButton
                      label={t("projectSettings.resetToGlobal")}
                      disabled={!definedLocal || !connected}
                      onClick={() => void handleResetContextKey(row.key)}
                      className={cn(
                        "size-6 transition-opacity duration-[120ms]",
                        definedLocal
                          ? "opacity-100"
                          : "pointer-events-none opacity-0",
                      )}
                    >
                      <RotateCcw className="size-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                  <Switch
                    aria-label={row.label}
                    checked={checked}
                    disabled={!connected}
                    onCheckedChange={(next) =>
                      void handleOverrideContextKey(row.key, next)
                    }
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. Active Instructions Chain (Global Inherited + Project Files) */}
      <section className="space-y-3">
        <div>
          <h4 className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
            {t("projectSettings.instructions.autoTitle")}
          </h4>
          <p className="mt-1 text-[12px] leading-[18px] text-[var(--fg-muted)]">
            {t("projectSettings.instructions.subtitle")}
          </p>
        </div>

        {loading ? (
          <div className="py-6 text-center text-[12.5px] text-[var(--fg-subtle)]">
            {t("branchChip.loading")}
          </div>
        ) : files.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-8 text-center shadow-[var(--shadow-card)]">
            <FileText
              className="size-5 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <div className="text-[13px] font-medium text-[var(--fg)]">
              {t("projectSettings.instructions.emptyTitle")}
            </div>
            <div className="max-w-[420px] text-[12px] text-[var(--fg-muted)]">
              {t("projectSettings.instructions.emptyDesc")}
            </div>
          </div>
        ) : (
          files.map((cf) => {
            const { preview, truncated, totalLines } = buildInstructionPreview(
              cf.content ?? "",
            );
            const isGlobalFile =
              cf.layer === "global" ||
              cf.layer === "compat-global" ||
              cf.source === "global";
            return (
              <div
                key={cf.path}
                className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
              >
                <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-4 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileText
                      className="size-4 shrink-0 text-[var(--tone-mcp)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate font-mono text-[12.5px] font-medium text-[var(--fg)]">
                      {cf.path.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
                    </span>
                    <span
                      className={cn(
                        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                        layerBadgeClass(isGlobalFile ? "global" : "local"),
                      )}
                    >
                      {isGlobalFile
                        ? t("projectSettings.inheritedBadge")
                        : t("projectSettings.projectFileBadge")}
                    </span>
                    {totalLines > 0 && (
                      <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                        {t("projectSettings.instructions.lineCount", {
                          count: totalLines,
                        })}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {truncated && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setViewingFile(cf)}
                      >
                        <Maximize2 className="size-3" strokeWidth={1.5} />
                        <span>{t("projectSettings.instructions.viewFull")}</span>
                      </Button>
                    )}
                    {cf.path && (
                      <OpenInControl
                        targetPath={cf.path}
                        targetKind="file"
                        variant="compact"
                      />
                    )}
                  </div>
                </div>
                <div className="px-4 py-3">
                  {preview ? (
                    <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.6] text-[var(--fg-muted)]">
                      {preview}
                    </pre>
                  ) : (
                    <span className="text-[12.5px] text-[var(--fg-subtle)]">
                      —
                    </span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* 3. Manual Reference Rules Directories (Global Inherited + Project) */}
      <section className="space-y-3 border-t border-[var(--border)] pt-5">
        <div>
          <div className="flex items-center gap-2">
            <BookText
              className="size-4 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <h4 className="text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
              {t("projectSettings.rules.title")}
            </h4>
          </div>
          <p className="mt-1 text-[12px] leading-[18px] text-[var(--fg-muted)]">
            {t("projectSettings.rules.subtitle")}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Input
            mono
            value={dirInput}
            onChange={(e) => setDirInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddRuleDir(dirInput);
              }
            }}
            disabled={savingRule}
            placeholder={t("projectSettings.rules.inputPlaceholder")}
            className="min-w-0 flex-1"
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={savingRule || !dirInput.trim()}
            onClick={() => void handleAddRuleDir(dirInput)}
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>{t("projectSettings.rules.addDir")}</span>
          </Button>
          {isTauriEnvironment() && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={savingRule}
              onClick={() => void handlePickRuleDir()}
            >
              <FolderPlus className="size-3.5" strokeWidth={1.5} />
              <span>{t("projectSettings.rules.chooseFolder")}</span>
            </Button>
          )}
        </div>

        {ruleError && (
          <p role="alert" className="text-[12px] text-[var(--danger)]">
            {ruleError}
          </p>
        )}

        {dirEntries.length === 0 ? (
          <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-5 text-center text-[12.5px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
            {t("projectSettings.rules.emptyDirs")}
          </div>
        ) : (
          <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
            {dirEntries.map(({ dir, source }) => {
              const count = rules.files.filter((f) => f.dir === dir).length;
              const isInheritedGlobal = source === "global";
              return (
                <div
                  key={`${source}:${dir}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FolderOpen
                      className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate font-mono text-[12.5px] font-medium text-[var(--fg)]">
                      {dir}
                    </span>
                    <span
                      className={cn(
                        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium leading-none",
                        layerBadgeClass(isInheritedGlobal ? "global" : "local"),
                      )}
                    >
                      {isInheritedGlobal
                        ? t("projectSettings.inheritedBadge")
                        : t("projectSettings.overrideBadge")}
                    </span>
                    <span className="shrink-0 text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
                      {t("projectSettings.rules.fileCount", { count })}
                    </span>
                  </div>
                  <div className="flex w-7 justify-center">
                    <IconButton
                      small
                      label={t("projectSettings.rules.removeDir", { dir })}
                      disabled={savingRule || isInheritedGlobal}
                      onClick={() => void handleRemoveRuleDir(dir, source)}
                      className={cn(
                        "transition-opacity duration-[120ms]",
                        isInheritedGlobal
                          ? "pointer-events-none opacity-0"
                          : "opacity-100",
                      )}
                    >
                      <X strokeWidth={1.5} />
                    </IconButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {rules.files.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {rules.files.slice(0, 16).map((rf) => (
              <Tooltip key={rf.filePath} content={rf.relativePath}>
                <span className="inline-flex h-6 max-w-[260px] items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 font-mono text-[11px] text-[var(--fg-muted)]">
                  <BookText
                    className="size-3 shrink-0 text-[var(--brand)]"
                    strokeWidth={1.5}
                  />
                  <span className="truncate">{rf.relativePath}</span>
                </span>
              </Tooltip>
            ))}
            {rules.files.length > 16 && (
              <span className="inline-flex h-6 items-center px-1.5 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                +{rules.files.length - 16}
              </span>
            )}
          </div>
        )}
      </section>

      {viewingFile && (
        <MarkdownPreviewDialog
          open
          filePath={viewingFile.path}
          content={viewingFile.content ?? ""}
          badges={[
            {
              label:
                viewingFile.layer === "global" ||
                viewingFile.layer === "compat-global" ||
                viewingFile.source === "global"
                  ? t("projectSettings.inheritedBadge")
                  : t("projectSettings.projectFileBadge"),
              className: layerBadgeClass(
                viewingFile.layer === "global" ||
                  viewingFile.layer === "compat-global" ||
                  viewingFile.source === "global"
                  ? "global"
                  : "local",
              ),
            },
          ]}
          onClose={() => setViewingFile(null)}
        />
      )}
    </div>
  );
}

export function ProjectWorktreeSection({
  projectName,
  projectPath,
}: {
  readonly projectName: string;
  readonly projectPath: string;
}) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<GitWorktreeConfigView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchProjectWorktreeConfig(projectPath)
      .then((res) => {
        if (!cancelled) setConfig(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(formatUserError(err, t));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  const inheritedBase = config?.globalDir ?? FALLBACK_DEFAULT_WORKTREE_DIR;
  const overridePath = config?.projectOverride ?? "";
  const effectiveBase = (overridePath || inheritedBase).replace(/\/+$/, "");
  const slug = sanitizeProjectSlug(config?.projectName ?? projectName);
  const previewSubdir = `${effectiveBase}/${slug}`;

  const saveOverride = async (nextDir: string | null) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await updateProjectWorktreeDir(projectPath, nextDir);
      setConfig(updated);
    } catch (err: unknown) {
      setError(formatUserError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const effectiveDefaultUseWorktree = config?.defaultUseWorktree ?? true;
  const globalDefaultUseWorktree = config?.defaultUseWorktreeGlobal ?? true;
  const hasDefaultUseWorktreeOverride =
    config?.defaultUseWorktreeSource === "project";

  const saveDefaultUseWorktree = async (next: boolean | null) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await updateProjectDefaultUseWorktree(projectPath, next);
      setConfig(updated);
    } catch (err: unknown) {
      setError(formatUserError(err, t));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-[13px] leading-relaxed text-[var(--fg-muted)]">
        {t("worktreeDialog.subtitle")}
      </p>

      <div className="space-y-4 rounded-[14px] border border-[var(--border)] bg-[var(--surface-raised)] p-5">
        <div>
          <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
            <GitBranch
              className="size-4 text-[var(--tone-bash)]"
              strokeWidth={1.5}
            />
            <span>{t("worktreeDialog.basePathLabel")}</span>
          </div>
          <p className="mb-3 text-[12px] text-[var(--fg-muted)]">
            {t("projectSettings.worktree.pickerHint")}
          </p>

          <PathPicker
            kind="folder"
            value={overridePath}
            disabled={saving}
            placeholder={t("worktreeDialog.inheritPlaceholder", {
              path: inheritedBase,
            })}
            resetLabel={t("worktreeDialog.resetToGlobal")}
            onChange={(picked) => void saveOverride(picked)}
            onReset={overridePath ? () => void saveOverride(null) : undefined}
          />
        </div>

        <div className="border-t border-[var(--border)] pt-3">
          <div className="text-[11px] font-medium text-[var(--fg-subtle)]">
            {t("worktreeDialog.projectSubdirPreview")}
          </div>
          <div className="mt-1 break-all font-mono text-[12px] text-[var(--fg-muted)]">
            {t("worktreeDialog.previewValue", { dir: previewSubdir })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-[var(--border)] pt-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[12.5px] font-medium tracking-[-0.008em] text-[var(--fg)]">
              <span>{t("projectSettings.worktree.defaultUseWorktree")}</span>
              <span
                className={cn(
                  "inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-medium",
                  hasDefaultUseWorktreeOverride
                    ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                    : "bg-[var(--surface)] text-[var(--fg-subtle)]",
                )}
              >
                {hasDefaultUseWorktreeOverride
                  ? t("projectSettings.worktree.overriddenBadge")
                  : t("projectSettings.worktree.inheritedBadge", {
                      state: globalDefaultUseWorktree
                        ? t("common.enabled")
                        : t("common.disabled"),
                    })}
              </span>
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
              {t("projectSettings.worktree.defaultUseWorktreeHint")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={saving || !hasDefaultUseWorktreeOverride}
              onClick={() => void saveDefaultUseWorktree(null)}
              className={cn(
                !hasDefaultUseWorktreeOverride &&
                  "pointer-events-none invisible",
              )}
            >
              <RotateCcw className="size-3" strokeWidth={1.5} />
              <span>{t("projectSettings.worktree.resetToGlobal")}</span>
            </Button>
            <Switch
              checked={effectiveDefaultUseWorktree}
              disabled={saving}
              aria-label={t("projectSettings.worktree.defaultUseWorktree")}
              onCheckedChange={(checked) =>
                void saveDefaultUseWorktree(checked)
              }
            />
          </div>
        </div>

        {error && (
          <p role="alert" className="text-[12px] text-[var(--danger)]">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
