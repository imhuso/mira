import {
  BookText,
  ChevronRight,
  FileText,
  FolderOpen,
  FolderPlus,
  Pencil,
  Plus,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  addRuleDirRpc,
  CAPABILITIES_CHANGED_EVENT,
  fetchContextReportRpc,
  fetchGlobalPromptRpc,
  fetchWorkspaceRulesRpc,
  removeRuleDirRpc,
  saveGlobalPromptRpc,
  type ContextReportView,
  type GlobalPromptView,
  type RulesSummaryView,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { isTauriEnvironment } from "../../lib/core-client.ts";
import { pickDirectoryPath } from "../../lib/worktree-client.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useToastStore } from "../../store/toast-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { MarkdownPreviewDialog } from "./MarkdownPreviewDialog.tsx";
import { formatUserError } from "../../lib/humanize-error.ts";

/**
 * Global Settings -> Instructions & Context:
 * Strictly manages global instructions (`~/.mira/AGENTS.md`), external context
 * compatibility defaults, and global reference rule directories.
 */
export function GlobalInstructionsSettingsTab() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const pushToast = useToastStore((s) => s.push);

  const [globalPrompt, setGlobalPrompt] = useState<GlobalPromptView | null>(
    null,
  );
  const [editingPrompt, setEditingPrompt] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");
  const [savingPrompt, setSavingPrompt] = useState(false);

  const [contextReport, setContextReport] = useState<ContextReportView | null>(
    null,
  );
  const [toggles, setToggles] = useState({
    globalEnabled: true,
    claudeGlobal: true,
    claudeProject: true,
  });

  const [rules, setRules] = useState<RulesSummaryView>({ dirs: [], files: [] });
  const [dirInput, setDirInput] = useState("");
  const [savingRule, setSavingRule] = useState(false);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [previewCompatOpen, setPreviewCompatOpen] = useState(false);

  const reload = useCallback(async () => {
    if (!connected) return;
    try {
      const [gp, ctxReport, ctxSection, rulesRes] = await Promise.all([
        fetchGlobalPromptRpc().catch(() => null),
        fetchContextReportRpc().catch(() => null),
        getCoreClient()
          .query<
            { namespace: string },
            { entries: readonly { key: string; value: unknown }[] }
          >({
            name: "config.section",
            params: { namespace: "context" },
          })
          .catch(() => null),
        fetchWorkspaceRulesRpc().catch(() => ({ dirs: [], files: [] })),
      ]);
      if (gp) {
        setGlobalPrompt(gp);
      }
      if (ctxReport) {
        setContextReport(ctxReport);
      }
      if (ctxSection?.entries) {
        const byKey = new Map(ctxSection.entries.map((e) => [e.key, e.value]));
        setToggles({
          globalEnabled: byKey.get("context.global.enabled") !== false,
          claudeGlobal: byKey.get("context.compat.claudeGlobal") !== false,
          claudeProject: byKey.get("context.compat.claudeProject") !== false,
        });
      }
      setRules(rulesRes);
    } catch {
      // Ignore transient query errors
    }
  }, [connected]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const onCapChanged = () => void reload();
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, onCapChanged);
    if (!connected) {
      return () =>
        window.removeEventListener(CAPABILITIES_CHANGED_EVENT, onCapChanged);
    }
    const unsub = getCoreClient().onEvent((ev) => {
      if (ev.topic === "config.updated") {
        void reload();
      }
    });
    return () => {
      window.removeEventListener(CAPABILITIES_CHANGED_EVENT, onCapChanged);
      unsub();
    };
  }, [connected, reload]);

  const handleToggleKey = async (
    key:
      | "context.global.enabled"
      | "context.compat.claudeGlobal"
      | "context.compat.claudeProject",
    checked: boolean,
  ) => {
    if (!connected) return;
    await getCoreClient().dispatch({
      name: "config.set",
      payload: { key, value: checked, scope: "global" },
    });
    await reload();
  };

  const handleSaveGlobalPrompt = async () => {
    setSavingPrompt(true);
    try {
      await saveGlobalPromptRpc(promptDraft);
      setEditingPrompt(false);
      await reload();
      pushToast({
        tone: "success",
        message: t("settings.instructions.savedToast"),
      });
    } catch (err) {
      pushToast({
        tone: "error",
        message: formatUserError(err, t),
      });
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleAddGlobalRuleDir = async (rawDir: string) => {
    const trimmed = rawDir.trim();
    if (!trimmed) return;
    setSavingRule(true);
    setRuleError(null);
    try {
      const updated = await addRuleDirRpc({
        dir: trimmed,
        scope: "global",
      });
      setRules(updated);
      setDirInput("");
    } catch (err) {
      setRuleError(formatUserError(err, t));
    } finally {
      setSavingRule(false);
    }
  };

  const handlePickRuleDir = async () => {
    const picked = await pickDirectoryPath("projectSettings.rules.pickDirTitle");
    if (picked) {
      await handleAddGlobalRuleDir(picked);
    }
  };

  const handleRemoveGlobalRuleDir = async (dir: string) => {
    setSavingRule(true);
    setRuleError(null);
    try {
      const updated = await removeRuleDirRpc({
        dir,
        scope: "global",
      });
      setRules(updated);
    } catch (err) {
      setRuleError(formatUserError(err, t));
    } finally {
      setSavingRule(false);
    }
  };

  const compatGlobalActive = contextReport?.files.find(
    (f) => f.layer === "compat-global",
  );
  const compatGlobalSkipped = contextReport?.skipped.find(
    (s) =>
      s.layer === "compat-global" &&
      (s.reason === "disabled" || s.reason === "empty"),
  );
  const compatGlobalFile = compatGlobalActive
    ? {
        path: compatGlobalActive.path,
        chars: compatGlobalActive.chars ?? 0,
        content: compatGlobalActive.content ?? "",
        empty: false,
      }
    : compatGlobalSkipped
      ? {
          path: compatGlobalSkipped.path,
          chars: compatGlobalSkipped.chars ?? 0,
          content: compatGlobalSkipped.content ?? "",
          empty:
            compatGlobalSkipped.reason === "empty" ||
            !compatGlobalSkipped.content?.trim(),
        }
      : null;
  const shortPromptPath = (globalPrompt?.path ?? "~/.mira/AGENTS.md").replace(
    /^\/(?:Users|home)\/[^/]+/,
    "~",
  );

  return (
    <div className="space-y-5">
      <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
        {t("settings.instructions.subtitle")}
      </p>

      {/* 1. Global Instructions (~/.mira/AGENTS.md) */}
      <section className="space-y-2.5">
        <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.instructions.globalPromptGroup")}
        </div>

        <div
          data-setting-id="instructions.globalPrompt"
          className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <FileText
                  className="size-4 shrink-0 text-[var(--tone-mcp)]"
                  strokeWidth={1.5}
                />
                <span className="text-[13px] font-medium text-[var(--fg)]">
                  {t("settings.instructions.globalPromptTitle")}
                </span>
                <span className="font-mono text-[11px] text-[var(--fg-subtle)]">
                  {shortPromptPath}
                </span>
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.instructions.globalPromptHint")}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {!editingPrompt && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!connected}
                  onClick={() => {
                    setPromptDraft(globalPrompt?.content ?? "");
                    setEditingPrompt(true);
                  }}
                >
                  <Pencil className="size-3.5" strokeWidth={1.5} />
                  <span>
                    {globalPrompt?.content.trim()
                      ? t("settings.instructions.editPrompt")
                      : t("settings.instructions.createPrompt")}
                  </span>
                </Button>
              )}
              {globalPrompt?.exists && globalPrompt.path && (
                <OpenInControl
                  targetPath={globalPrompt.path}
                  targetKind="file"
                  variant="icon"
                />
              )}
              <Switch
                aria-label={t("settings.instructions.globalPromptTitle")}
                checked={toggles.globalEnabled}
                disabled={!connected}
                onCheckedChange={(checked) =>
                  void handleToggleKey("context.global.enabled", checked)
                }
              />
            </div>
          </div>

          {editingPrompt ? (
            <div>
              <textarea
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
                rows={10}
                placeholder={t("settings.instructions.editorPlaceholder")}
                className="block w-full resize-y border-0 bg-transparent px-4 py-3 font-mono text-[12px] leading-relaxed text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
              />
              <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-4 py-2.5">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={savingPrompt}
                  onClick={() => setEditingPrompt(false)}
                >
                  {t("settings.instructions.cancelEdit")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={savingPrompt}
                  onClick={() => void handleSaveGlobalPrompt()}
                >
                  {t("settings.instructions.savePrompt")}
                </Button>
              </div>
            </div>
          ) : globalPrompt?.content.trim() ? (
            <div className="max-h-[280px] overflow-y-auto px-5 py-4">
              <MarkdownContent content={globalPrompt.content} />
            </div>
          ) : (
            <div className="px-4 py-6 text-center text-[12.5px] text-[var(--fg-subtle)]">
              {t("settings.instructions.emptyGlobalPrompt")}
            </div>
          )}
        </div>
      </section>

      {/* 2. External Context Defaults */}
      <section data-setting-id="instructions.compat" className="space-y-2.5">
        <div className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t("settings.instructions.compatGroup")}
        </div>

        <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
          <div
            role={compatGlobalFile ? "button" : undefined}
            tabIndex={compatGlobalFile ? 0 : undefined}
            onClick={
              compatGlobalFile ? () => setPreviewCompatOpen(true) : undefined
            }
            onKeyDown={
              compatGlobalFile
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setPreviewCompatOpen(true);
                    }
                  }
                : undefined
            }
            className={cn(
              "flex items-center justify-between gap-4 px-4 py-3",
              compatGlobalFile &&
                "group cursor-pointer transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]",
            )}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-[var(--fg)]">
                  {t("capabilities.skills.contextClaudeGlobalToggle")}
                </span>
                {compatGlobalFile ? (
                  <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)] tabular-nums">
                    {compatGlobalFile.empty
                      ? t("settings.instructions.compatEmptyFile")
                      : t("capabilities.skills.contextChars", {
                          count: compatGlobalFile.chars,
                        })}
                  </span>
                ) : contextReport ? (
                  <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
                    {t("settings.instructions.compatNotFound")}
                  </span>
                ) : null}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.instructions.claudeGlobalHint")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {compatGlobalFile && (
                <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] group-hover:text-[var(--fg)]">
                  <span>CLAUDE.md</span>
                  <ChevronRight
                    className="size-3.5 opacity-65 transition-transform duration-[140ms] group-hover:translate-x-0.5 group-hover:opacity-100"
                    strokeWidth={1.5}
                  />
                </span>
              )}
              <div
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <Switch
                  aria-label={t("capabilities.skills.contextClaudeGlobalToggle")}
                  checked={toggles.claudeGlobal}
                  disabled={!connected}
                  onCheckedChange={(checked) =>
                    void handleToggleKey("context.compat.claudeGlobal", checked)
                  }
                />
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-[var(--fg)]">
                {t("capabilities.skills.contextClaudeProjectToggle")}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--fg-subtle)]">
                {t("settings.instructions.claudeProjectDefaultHint")}
              </p>
            </div>
            <Switch
              aria-label={t("capabilities.skills.contextClaudeProjectToggle")}
              checked={toggles.claudeProject}
              disabled={!connected}
              onCheckedChange={(checked) =>
                void handleToggleKey("context.compat.claudeProject", checked)
              }
            />
          </div>
        </div>
      </section>

      {/* 3. Global Manual Reference Rule Directories */}
      <section data-setting-id="instructions.globalRules" className="space-y-2.5">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
              {t("settings.instructions.globalRulesTitle")}
            </span>
          </div>
          <p className="mt-1 text-[12px] text-[var(--fg-muted)]">
            {t("settings.instructions.globalRulesHint")}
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
                void handleAddGlobalRuleDir(dirInput);
              }
            }}
            disabled={savingRule || !connected}
            placeholder={t("settings.instructions.globalRulesPlaceholder")}
            className="min-w-0 flex-1"
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={savingRule || !dirInput.trim() || !connected}
            onClick={() => void handleAddGlobalRuleDir(dirInput)}
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>{t("projectSettings.rules.addDir")}</span>
          </Button>
          {isTauriEnvironment() && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={savingRule || !connected}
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

        {rules.dirs.length === 0 ? (
          <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-5 text-center text-[12.5px] text-[var(--fg-subtle)] shadow-[var(--shadow-card)]">
            {t("settings.instructions.emptyGlobalRules")}
          </div>
        ) : (
          <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)]">
            {rules.dirs.map((dir) => {
              const count = rules.files.filter((f) => f.dir === dir).length;
              return (
                <div
                  key={dir}
                  className="flex items-center justify-between gap-3 px-4 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FolderOpen
                      className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <Tooltip content={dir}>
                      <span className="truncate font-mono text-[12.5px] font-medium text-[var(--fg)]">
                        {dir}
                      </span>
                    </Tooltip>
                    <span className="shrink-0 text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
                      {t("projectSettings.rules.fileCount", { count })}
                    </span>
                  </div>
                  <IconButton
                    small
                    label={t("projectSettings.rules.removeDir", { dir })}
                    disabled={savingRule}
                    onClick={() => void handleRemoveGlobalRuleDir(dir)}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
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
          </div>
        )}
      </section>

      {compatGlobalFile && (
        <MarkdownPreviewDialog
          open={previewCompatOpen}
          filePath={compatGlobalFile.path}
          title={t("capabilities.skills.contextClaudeGlobalToggle")}
          content={compatGlobalFile.content}
          badges={[
            { label: t("settings.instructions.readOnlyCompatBadge") },
            ...(compatGlobalFile.empty
              ? [{ label: t("settings.instructions.compatEmptyFile") }]
              : [
                  {
                    label: t("capabilities.skills.contextChars", {
                      count: compatGlobalFile.chars,
                    }),
                  },
                ]),
          ]}
          onClose={() => setPreviewCompatOpen(false)}
        />
      )}
    </div>
  );
}
