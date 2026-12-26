import { AlertTriangle, Check, EyeOff, FileDiff, X } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { parseUnifiedDiff } from "../../lib/diff-parser.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import {
  useAgentHubStore,
  type AgentIsolationDiffPreview,
  type AgentRecordView,
} from "../../store/agent-hub-store.ts";
import { DiffViewer } from "../DiffViewer.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { CodeSkeleton } from "../ui/skeleton.tsx";

export interface AgentIsolationDiffDialogProps {
  readonly agent: AgentRecordView | null;
  readonly cwd?: string;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onApply?: (agentId: string) => void;
  readonly onDiscard?: (agentId: string) => void;
}

export const AgentIsolationDiffDialog = memo(function AgentIsolationDiffDialog({
  agent,
  cwd,
  busy = false,
  onClose,
  onApply,
  onDiscard,
}: AgentIsolationDiffDialogProps) {
  const { t } = useTranslation();
  const compact = useLayoutMode() === "compact";
  const previewIsolationDiff = useAgentHubStore((s) => s.previewIsolationDiff);
  const [preview, setPreview] = useState<AgentIsolationDiffPreview | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!agent) {
      setPreview(null);
      setSelectedPath(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void previewIsolationDiff(agent.id)
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setSelectedPath(res.files[0]?.path ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(formatUserError(err, t));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agent, previewIsolationDiff, t]);

  const parsedDiffByPath = useMemo(() => {
    const map = new Map<string, ReturnType<typeof parseUnifiedDiff>[number]>();
    if (!preview?.patch) return map;
    for (const d of parseUnifiedDiff(preview.patch)) {
      map.set(d.path, d);
    }
    return map;
  }, [preview?.patch]);

  const activeFile = useMemo(() => {
    if (!preview || preview.files.length === 0) return null;
    return (
      preview.files.find((f) => f.path === selectedPath) ??
      preview.files[0] ??
      null
    );
  }, [preview, selectedPath]);

  const canApply =
    agent?.isolation?.status === "patch_ready" && Boolean(onApply);
  const canDiscard =
    (agent?.isolation?.status === "patch_ready" ||
      agent?.isolation?.status === "conflict") &&
    Boolean(onDiscard);

  return (
    <Dialog
      open={agent !== null}
      onClose={onClose}
      ariaLabel={t("agentHub.previewChanges")}
      size="xl"
      layer="nested"
      testId="agent-isolation-diff-dialog"
    >
      <DialogHeader
        onClose={onClose}
        leading={
          <div className="flex min-w-0 items-center gap-2">
            <FileDiff
              className="size-4 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="truncate text-[13.5px] font-medium text-[var(--fg)]">
              {agent
                ? t("agentHub.previewChangesTitle", { name: agent.name })
                : t("agentHub.previewChanges")}
            </span>
            {preview && (
              <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                {preview.linesAdded > 0 && (
                  <span className="text-[var(--success)]">
                    +{preview.linesAdded}
                  </span>
                )}
                {preview.linesAdded > 0 && preview.linesRemoved > 0 && " "}
                {preview.linesRemoved > 0 && (
                  <span className="text-[var(--danger)]">
                    -{preview.linesRemoved}
                  </span>
                )}
              </span>
            )}
          </div>
        }
      />

      {preview && preview.outOfScopeFiles.length > 0 && (
        <div
          data-testid="isolation-out-of-scope-banner"
          className="flex shrink-0 items-center gap-2 border-b border-[color-mix(in_srgb,var(--warning)_25%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_7%,transparent)] px-4 py-2 text-[12px] text-[var(--warning)]"
        >
          <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">
            {t("agentHub.outOfScopeWarning", {
              count: preview.outOfScopeFiles.length,
            })}
          </span>
        </div>
      )}

      <div
        className={cn(
          "flex min-h-0 flex-1",
          compact ? "flex-col" : "flex-row",
        )}
      >
        {loading ? (
          <div className="flex-1 p-4">
            <CodeSkeleton lines={10} />
          </div>
        ) : error ? (
          <div className="flex flex-1 items-center justify-center p-6 text-[12.5px] text-[var(--danger)]">
            {error}
          </div>
        ) : !preview || preview.files.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6 text-[12.5px] text-[var(--fg-subtle)]">
            {t("agentHub.noChangesToPreview")}
          </div>
        ) : (
          <>
            {/* File list rail (horizontal chips on compact 390x844, left rail on desktop) */}
            <div
              className={cn(
                "shrink-0 border-[var(--border)]",
                compact
                  ? "flex gap-1.5 overflow-x-auto border-b px-3 py-2"
                  : "w-64 overflow-y-auto border-r p-2",
              )}
            >
              {preview.files.map((f) => {
                const isSelected = activeFile?.path === f.path;
                const baseName = f.path.split("/").pop() ?? f.path;
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => setSelectedPath(f.path)}
                    className={cn(
                      "flex cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 text-left text-[12px] transition-colors duration-[120ms]",
                      compact ? "h-8 shrink-0" : "h-8 w-full",
                      isSelected
                        ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <FileTypeIcon path={f.path} className="size-3.5 shrink-0" />
                      <span className="truncate">{compact ? baseName : f.path}</span>
                      {f.outOfScope && (
                        <AlertTriangle
                          className="size-3 shrink-0 text-[var(--warning)]"
                          strokeWidth={1.75}
                          aria-label={t("agentHub.outOfScopeTag")}
                        />
                      )}
                      {f.secret && (
                        <EyeOff
                          className="size-3 shrink-0 text-[var(--fg-subtle)]"
                          strokeWidth={1.5}
                          aria-label={t("agentHub.secretFileHidden")}
                        />
                      )}
                    </span>
                    {!f.secret && (f.additions > 0 || f.deletions > 0) && (
                      <span className="shrink-0 font-mono text-[11px] tabular-nums">
                        {f.additions > 0 && (
                          <span className="text-[var(--success)]">
                            +{f.additions}
                          </span>
                        )}
                        {f.additions > 0 && f.deletions > 0 && " "}
                        {f.deletions > 0 && (
                          <span className="text-[var(--danger)]">
                            -{f.deletions}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Single-column unified diff pane */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {activeFile?.secret ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
                  <EyeOff
                    className="size-5 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  <span className="font-mono text-[12.5px] font-medium text-[var(--fg)]">
                    {activeFile.path}
                  </span>
                  <span className="text-[12px] text-[var(--fg-subtle)]">
                    {t("agentHub.secretFileHidden")}
                  </span>
                </div>
              ) : activeFile ? (
                <DiffViewer
                  filePath={activeFile.path}
                  diff={parsedDiffByPath.get(activeFile.path)}
                  cwd={cwd}
                />
              ) : null}
            </div>
          </>
        )}
      </div>

      {(canApply || canDiscard) && agent && (
        <DialogFooter>
          <span className="truncate text-[11.5px] text-[var(--fg-subtle)]">
            {preview
              ? t("agentHub.metrics.filesChanged", {
                  count: preview.files.length,
                })
              : ""}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {canDiscard && onDiscard && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => onDiscard(agent.id)}
              >
                <X className="size-3" strokeWidth={1.5} />
                <span>{t("agentHub.conflictDiscard")}</span>
              </Button>
            )}
            {canApply && onApply && (
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => onApply(agent.id)}
              >
                <Check className="size-3" strokeWidth={1.75} />
                <span>{t("agentHub.applyPatch")}</span>
              </Button>
            )}
          </div>
        </DialogFooter>
      )}
    </Dialog>
  );
});
