import {
  ArrowLeft,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Hand,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Stethoscope,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import {
  formatIssueShortKey,
  issueClient,
  type IssueDetail,
  type IssueProviderInfo,
  type IssueStatus,
  type IssueSummary,
} from "../../store/issue-board-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { ListSkeleton } from "../ui/skeleton.tsx";
import {
  collectKnownLabels,
  ISSUE_STATUS_LIST,
  IssueSourceIcon,
  IssueStatusIcon,
  IssueStatusPill,
  LinkedPrChip,
  SearchablePickerPopover,
} from "./issue-ui-helpers.tsx";
import { IssueWaitingSection, type IssueStartOptions } from "./IssueWaitingSection.tsx";
import type { IssueWaiting } from "./use-issue-waiting.ts";

export interface IssueDetailPaneProps {
  readonly cwd: string;
  readonly issueId: string;
  readonly providers: readonly IssueProviderInfo[];
  readonly allIssues: readonly IssueSummary[];
  /** Narrow layout (inspector single-column or compact viewport). */
  readonly narrow: boolean;
  /** Any start request is in flight; start controls are disabled. */
  readonly starting: boolean;
  /** The in-flight start request is for this issue. */
  readonly startingThis: boolean;
  readonly waiting: IssueWaiting;
  /** The options the normal start button sends, reused by a delayed start. */
  readonly startOptions: IssueStartOptions;
  readonly onBack?: () => void;
  readonly onStart: (id: string) => void;
  readonly onChanged: () => void;
  readonly onOpenSession?: (sessionId: string) => void;
}

export function IssueDetailPane({
  cwd,
  issueId,
  providers,
  allIssues,
  narrow,
  starting,
  startingThis,
  waiting,
  startOptions,
  onBack,
  onStart,
  onChanged,
  onOpenSession,
}: IssueDetailPaneProps) {
  const { t, i18n } = useTranslation();
  const canUpdate = useCommandAllowed("issue.update");
  const canComment = useCommandAllowed("issue.comment");
  const canStart = useCommandAllowed("issue.start");
  const canTriage = useCommandAllowed("issue.triage");
  const canClaim = useCommandAllowed("issue.claim");
  const canRelease = useCommandAllowed("issue.release");

  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // Inline title & body editing (GitHub pencil style)
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingBody, setEditingBody] = useState(false);
  const [bodyDraft, setBodyDraft] = useState("");
  const [bodyEditTab, setBodyEditTab] = useState<"write" | "preview">("write");

  // Comment composer
  const [commentText, setCommentText] = useState("");
  const [commentTab, setCommentTab] = useState<"write" | "preview">("write");

  const provider = useMemo(() => {
    const pid = detail?.ref.providerId ?? issueId.split(":")[0];
    return providers.find((p) => p.id === pid);
  }, [detail?.ref.providerId, issueId, providers]);

  const caps = provider?.capabilities;
  const scope = useMemo(
    () => ({ cwd, ...(provider ? { provider: provider.id } : {}) }),
    [cwd, provider],
  );

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await issueClient.get(scope, issueId);
        setDetail(res);
        setError(null);
      } catch (err) {
        setError(formatUserError(err, t));
      } finally {
        setLoading(false);
      }
    },
    [issueId, scope, t],
  );

  useEffect(() => {
    setEditingTitle(false);
    setEditingBody(false);
    setCommentText("");
    setCommentTab("write");
    void load();
  }, [load]);

  const runMutation = async (fn: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    try {
      await fn();
      if (successMessage) toast.success(successMessage);
      await load(true);
      onChanged();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTitle = () => {
    const next = titleDraft.trim();
    if (!next || !detail) return;
    if (next === detail.title) {
      setEditingTitle(false);
      return;
    }
    void runMutation(async () => {
      await issueClient.update(scope, detail.id, { title: next });
      setEditingTitle(false);
    });
  };

  const handleSaveBody = () => {
    if (!detail) return;
    if (bodyDraft === detail.body) {
      setEditingBody(false);
      return;
    }
    void runMutation(async () => {
      await issueClient.update(scope, detail.id, { body: bodyDraft });
      setEditingBody(false);
    });
  };

  const handlePostComment = () => {
    const trimmed = commentText.trim();
    if (!trimmed || !detail) return;
    void runMutation(async () => {
      await issueClient.comment(scope, detail.id, trimmed);
      setCommentText("");
      setCommentTab("write");
    });
  };

  const handleSyncOne = async () => {
    if (!detail || syncing) return;
    setSyncing(true);
    try {
      const res = await issueClient.sync(scope, detail.id);
      if (res.ok) {
        toast.success(res.message || t("issues.synced"));
        await load(true);
        onChanged();
      } else {
        toast.error(res.message || t("issues.syncFailed"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setSyncing(false);
    }
  };

  const handleTriage = () => {
    if (!detail) return;
    void runMutation(async () => {
      const res = await issueClient.triage(scope, {
        id: detail.id,
        operatorInitiated: true,
      });
      if (!res.ok) {
        throw new Error(res.message);
      }
      toast.success(t("issues.triageStarted"));
      if (res.sessionId) {
        if (onOpenSession) onOpenSession(res.sessionId);
        else useSessionStore.getState().selectSession(res.sessionId);
      }
    });
  };

  const handleOpenSession = (sessionId: string) => {
    if (onOpenSession) onOpenSession(sessionId);
    else useSessionStore.getState().selectSession(sessionId);
  };

  // A rule started or cancelled the issue: show its new state.
  const handleWaitingChanged = useCallback(() => {
    void load(true);
    onChanged();
  }, [load, onChanged]);

  const knownLabels = useMemo(() => {
    const base = collectKnownLabels(allIssues);
    const merged = new Set([...base, ...(detail?.labels ?? [])]);
    return [...merged].map((l) => ({ value: l, label: l }));
  }, [allIssues, detail?.labels]);

  const dependencyOptions = useMemo(() => {
    if (!detail) return [];
    return allIssues
      .filter((i) => i.id !== detail.id && i.ref.providerId === detail.ref.providerId)
      .map((i) => ({
        value: i.id,
        label: i.title,
        hint: formatIssueShortKey(i),
      }));
  }, [allIssues, detail]);

  if (loading && !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-4">
        <ListSkeleton />
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <p className="text-[12.5px] text-[var(--danger)]">{error ?? t("issues.notFound")}</p>
        {onBack && (
          <Button size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeft className="size-3.5" strokeWidth={1.5} />
            {t("issues.back")}
          </Button>
        )}
      </div>
    );
  }

  const shortKey = formatIssueShortKey(detail);
  const canEdit = Boolean(caps?.edit && canUpdate);
  const canSync = Boolean(caps?.sync);
  const canClaimAction = caps?.claim !== "none" && canClaim;
  const canReleaseAction = caps?.claim !== "none" && canRelease;
  const isClaimed = Boolean(detail.claim);
  const linkedSessionId =
    detail.sessionId ??
    (detail.claim?.sessionId &&
    detail.claim.sessionId !== "manual" &&
    detail.claim.sessionId !== "cli"
      ? detail.claim.sessionId
      : undefined);

  const wideMetadataRail = (
    <div className="flex flex-col gap-3">
      {/* Primary actions */}
      <div className="flex flex-wrap items-center gap-1.5">
        {canStart && detail.status !== "done" && (
          <Button
            size="sm"
            variant="primary"
            disabled={starting || busy}
            aria-busy={startingThis}
            onClick={() => onStart(detail.id)}
          >
            {startingThis ? (
              <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
            ) : (
              <Play className="size-3.5" strokeWidth={1.5} />
            )}
            {startingThis ? t("issues.starting") : t("issues.startOne")}
          </Button>
        )}
        {canTriage && detail.status !== "done" && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={handleTriage}>
            <Stethoscope className="size-3.5" strokeWidth={1.5} />
            {t("issues.triage")}
          </Button>
        )}
        {linkedSessionId && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => handleOpenSession(linkedSessionId)}
          >
            <MessageSquare className="size-3.5" strokeWidth={1.5} />
            {t("issues.openSession")}
          </Button>
        )}
        {canEdit &&
          (detail.status === "done" ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runMutation(() => issueClient.reopen(scope, detail.id).then(() => undefined))
              }
            >
              <RotateCcw className="size-3.5" strokeWidth={1.5} />
              {t("issues.reopen")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runMutation(() => issueClient.close(scope, detail.id).then(() => undefined))
              }
            >
              <CheckCircle2 className="size-3.5" strokeWidth={1.5} />
              {t("issues.close")}
            </Button>
          ))}
      </div>

      {/* Claim / Session */}
      {caps?.claim !== "none" && (
        <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-2.5">
          <span className="text-[11.5px] font-medium text-[var(--fg-muted)]">
            {t("issues.claimSection")}
          </span>
          {detail.claim ? (
            <div className="flex flex-col gap-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2 text-[var(--fg)]">
                <span className="truncate font-medium">{detail.claim.holder}</span>
                {detail.claim.kind === "triage" && (
                  <Badge variant="warning">{t("issues.triageBadge")}</Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {canClaimAction && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void runMutation(
                        () =>
                          issueClient.claim(scope, detail.id, {
                            handover: true,
                            fromToken: detail.claim?.ownerToken,
                          }),
                        t("issues.handoverDone"),
                      )
                    }
                  >
                    <ArrowRightLeft className="size-3" strokeWidth={1.5} />
                    {t("issues.handover")}
                  </Button>
                )}
                {canReleaseAction && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void runMutation(
                        () => issueClient.release(scope, detail.id, { force: true }),
                        t("issues.released"),
                      )
                    }
                  >
                    <Undo2 className="size-3" strokeWidth={1.5} />
                    {t("issues.release")}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-[var(--fg-subtle)]">{t("issues.unclaimed")}</span>
              {canClaimAction && detail.status !== "done" && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void runMutation(
                      () => issueClient.claim(scope, detail.id),
                      t("issues.claimed"),
                    )
                  }
                >
                  <Hand className="size-3" strokeWidth={1.5} />
                  {t("issues.claim")}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Linked PR */}
      {detail.linkedPr && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
          <span className="text-[11.5px] font-medium text-[var(--fg-muted)]">
            {t("issues.linkedPr")}
          </span>
          <LinkedPrChip pr={detail.linkedPr} />
        </div>
      )}

      {/* Status selector */}
      {canEdit && (
        <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-2.5">
          <span className="text-[11.5px] font-medium text-[var(--fg-muted)]">
            {t("issues.statusLabel")}
          </span>
          <Select
            size="sm"
            value={detail.status}
            disabled={busy}
            aria-label={t("issues.statusLabel")}
            onValueChange={(v) =>
              void runMutation(() =>
                issueClient
                  .update(scope, detail.id, { status: v as IssueStatus })
                  .then(() => undefined),
              )
            }
            options={ISSUE_STATUS_LIST.map((s) => ({
              value: s,
              label: t(`issues.status.${s}`),
            }))}
          />
        </div>
      )}

      {/* Labels */}
      <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-2.5">
        <SearchablePickerPopover
          title={t("issues.labels")}
          placeholder={t("issues.labelsSearch")}
          emptyLabel={t("issues.labelsEmpty")}
          selected={detail.labels}
          options={knownLabels}
          allowCustom
          customPromptLabel={(val) => t("issues.createLabel", { label: val })}
          disabled={!canEdit || busy}
          onChange={(next) =>
            void runMutation(() =>
              issueClient.update(scope, detail.id, { labels: next }).then(() => undefined),
            )
          }
        />
        {detail.labels.length === 0 ? (
          <p className="px-1 text-[12px] text-[var(--fg-subtle)]">{t("issues.none")}</p>
        ) : (
          <div className="flex flex-wrap gap-1 px-1">
            {detail.labels.map((label) => (
              <Badge key={label} variant="muted">
                {label}
              </Badge>
            ))}
          </div>
        )}
      </div>

      {/* Dependencies */}
      {caps?.dependencies && (
        <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-2.5">
          <SearchablePickerPopover
            title={t("issues.dependencies")}
            placeholder={t("issues.dependenciesSearch")}
            emptyLabel={t("issues.dependenciesEmpty")}
            selected={detail.blockedBy}
            options={dependencyOptions}
            disabled={!canEdit || busy}
            onChange={(next) =>
              void runMutation(() =>
                issueClient.update(scope, detail.id, { blockedBy: next }).then(() => undefined),
              )
            }
          />
          {detail.blockedBy.length === 0 ? (
            <p className="px-1 text-[12px] text-[var(--fg-subtle)]">{t("issues.none")}</p>
          ) : (
            <div className="flex flex-wrap gap-1 px-1">
              {detail.blockedBy.map((depId) => {
                const found = allIssues.find((i) => i.id === depId);
                return (
                  <Badge key={depId} variant="warning" className="font-mono">
                    {found ? formatIssueShortKey(found) : depId}
                  </Badge>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="ui-fade-in flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top bar: compact and uncluttered even on 360px inspector */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {onBack && (
            <IconButton label={t("issues.back")} onClick={onBack}>
              <ArrowLeft className="size-4" strokeWidth={1.5} />
            </IconButton>
          )}
          <IssueSourceIcon provider={provider} hasUrl={Boolean(detail.url)} />
          <span className="shrink-0 font-mono text-[12px] text-[var(--fg-muted)]">{shortKey}</span>

          {narrow && canEdit ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={busy}
                  className="inline-flex items-center gap-0.5 rounded-full transition-opacity duration-150 hover:opacity-85"
                >
                  <IssueStatusPill status={detail.status} />
                  <ChevronDown className="size-3 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {ISSUE_STATUS_LIST.map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onSelect={() =>
                      void runMutation(() =>
                        issueClient.update(scope, detail.id, { status: s }).then(() => undefined),
                      )
                    }
                  >
                    <IssueStatusIcon status={s} className="size-3.5" />
                    <span className="flex-1">{t(`issues.status.${s}`)}</span>
                    {detail.status === s && <Check className="size-3.5" strokeWidth={1.5} />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <IssueStatusPill status={detail.status} />
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {narrow && canStart && detail.status !== "done" && (
            <Button
              size="sm"
              variant="primary"
              disabled={starting || busy}
              aria-busy={startingThis}
              onClick={() => onStart(detail.id)}
            >
              {startingThis ? (
                <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
              ) : (
                <Play className="size-3.5" strokeWidth={1.5} />
              )}
              <span>{startingThis ? t("issues.starting") : t("issues.startOne")}</span>
            </Button>
          )}
          {!narrow && canSync && (
            <IconButton
              label={t("issues.syncOne")}
              disabled={syncing}
              onClick={() => void handleSyncOne()}
            >
              <RefreshCw className={cn("size-3.5", syncing && "animate-spin")} strokeWidth={1.5} />
            </IconButton>
          )}
          {!narrow && detail.url && (
            <IconButton
              label={t("issues.openExternal")}
              onClick={() => void openExternalUrl(detail.url!)}
            >
              <ExternalLink className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
          {narrow && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton label={t("common.moreActions")}>
                  <MoreHorizontal className="size-4" strokeWidth={1.5} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                {canTriage && detail.status !== "done" && (
                  <DropdownMenuItem disabled={busy} onSelect={handleTriage}>
                    <Stethoscope className="size-3.5" strokeWidth={1.5} />
                    <span>{t("issues.triage")}</span>
                  </DropdownMenuItem>
                )}
                {canSync && (
                  <DropdownMenuItem disabled={syncing} onSelect={() => void handleSyncOne()}>
                    <RefreshCw className="size-3.5" strokeWidth={1.5} />
                    <span>{t("issues.syncOne")}</span>
                  </DropdownMenuItem>
                )}
                {detail.url && (
                  <DropdownMenuItem onSelect={() => void openExternalUrl(detail.url!)}>
                    <ExternalLink className="size-3.5" strokeWidth={1.5} />
                    <span>{t("issues.openExternal")}</span>
                  </DropdownMenuItem>
                )}
                {canEdit && (
                  <>
                    <DropdownMenuSeparator />
                    {detail.status === "done" ? (
                      <DropdownMenuItem
                        disabled={busy}
                        onSelect={() =>
                          void runMutation(() =>
                            issueClient.reopen(scope, detail.id).then(() => undefined),
                          )
                        }
                      >
                        <RotateCcw className="size-3.5" strokeWidth={1.5} />
                        <span>{t("issues.reopen")}</span>
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        disabled={busy}
                        onSelect={() =>
                          void runMutation(() =>
                            issueClient.close(scope, detail.id).then(() => undefined),
                          )
                        }
                      >
                        <CheckCircle2 className="size-3.5" strokeWidth={1.5} />
                        <span>{t("issues.close")}</span>
                      </DropdownMenuItem>
                    )}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {/* Main scroll area */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div
          className={cn(
            "flex min-h-full",
            narrow ? "flex-col gap-3 p-3" : "flex-row gap-4 p-4",
          )}
        >
          {/* Main column: Title, slim metadata bar (narrow), body, comments */}
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            {/* Title (inline edit) */}
            {editingTitle ? (
              <div className="flex items-center gap-1.5">
                <Input
                  value={titleDraft}
                  autoFocus
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleSaveTitle();
                    } else if (e.key === "Escape") {
                      setEditingTitle(false);
                    }
                  }}
                  className="h-8 flex-1 text-[14px] font-medium"
                />
                <IconButton
                  label={t("common.save")}
                  disabled={busy || !titleDraft.trim()}
                  onClick={handleSaveTitle}
                >
                  <Check className="size-4 text-[var(--success)]" strokeWidth={1.75} />
                </IconButton>
                <IconButton label={t("common.cancel")} onClick={() => setEditingTitle(false)}>
                  <X className="size-4" strokeWidth={1.5} />
                </IconButton>
              </div>
            ) : (
              <div className="flex items-start justify-between gap-2">
                <h2 className="min-w-0 flex-1 text-[15px] leading-[1.4] font-medium text-[var(--fg)]">
                  {detail.title}
                </h2>
                {canEdit && (
                  <IconButton
                    label={t("issues.editTitle")}
                    onClick={() => {
                      setTitleDraft(detail.title);
                      setEditingTitle(true);
                    }}
                  >
                    <Pencil className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </div>
            )}

            <IssueWaitingSection
              scope={scope}
              detail={detail}
              allIssues={allIssues}
              waiting={waiting}
              startOptions={startOptions}
              starting={starting || busy}
              onStarted={handleWaitingChanged}
              onOpenSession={handleOpenSession}
            />

            {/* Narrow-mode box-free metadata strip so description stays above the fold */}
            {narrow && (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border)] pb-2.5 text-[12px]">
                {linkedSessionId && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => handleOpenSession(linkedSessionId)}
                  >
                    <MessageSquare className="size-3.5" strokeWidth={1.5} />
                    <span>{t("issues.openSession")}</span>
                  </Button>
                )}
                {detail.linkedPr && <LinkedPrChip pr={detail.linkedPr} />}

                {/* Claim pill */}
                {caps?.claim !== "none" &&
                  (detail.claim ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          disabled={busy}
                          className="inline-flex h-6 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[11.5px] text-[var(--fg)] transition-colors duration-150 hover:bg-[var(--hover)]"
                        >
                          <Hand className="size-3 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                          <span className="max-w-[110px] truncate">{detail.claim.holder}</span>
                          <ChevronDown className="size-3 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        {canClaimAction && (
                          <DropdownMenuItem
                            disabled={busy}
                            onSelect={() =>
                              void runMutation(
                                () =>
                                  issueClient.claim(scope, detail.id, {
                                    handover: true,
                                    fromToken: detail.claim?.ownerToken,
                                  }),
                                t("issues.handoverDone"),
                              )
                            }
                          >
                            <ArrowRightLeft className="size-3.5" strokeWidth={1.5} />
                            <span>{t("issues.handover")}</span>
                          </DropdownMenuItem>
                        )}
                        {canReleaseAction && (
                          <DropdownMenuItem
                            disabled={busy}
                            onSelect={() =>
                              void runMutation(
                                () => issueClient.release(scope, detail.id, { force: true }),
                                t("issues.released"),
                              )
                            }
                          >
                            <Undo2 className="size-3.5" strokeWidth={1.5} />
                            <span>{t("issues.release")}</span>
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    canClaimAction &&
                    detail.status !== "done" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void runMutation(
                            () => issueClient.claim(scope, detail.id),
                            t("issues.claimed"),
                          )
                        }
                        className="inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-[var(--border)] px-2 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                      >
                        <Hand className="size-3" strokeWidth={1.5} />
                        <span>{t("issues.claim")}</span>
                      </button>
                    )
                  ))}

                {/* Labels inline chips + quick add */}
                {detail.labels.map((label) => (
                  <Badge key={label} variant="muted">
                    {label}
                  </Badge>
                ))}
                {canEdit && (
                  <SearchablePickerPopover
                    title={t("issues.labels")}
                    placeholder={t("issues.labelsSearch")}
                    emptyLabel={t("issues.labelsEmpty")}
                    selected={detail.labels}
                    options={knownLabels}
                    allowCustom
                    align="start"
                    customPromptLabel={(val) => t("issues.createLabel", { label: val })}
                    disabled={busy}
                    onChange={(next) =>
                      void runMutation(() =>
                        issueClient.update(scope, detail.id, { labels: next }).then(() => undefined),
                      )
                    }
                    trigger={
                      <button
                        type="button"
                        className="inline-flex h-5 items-center gap-0.5 rounded-full border border-dashed border-[var(--border)] px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                      >
                        <Plus className="size-2.5" strokeWidth={1.5} />
                        <span>{t("issues.labels")}</span>
                      </button>
                    }
                  />
                )}

                {/* Dependencies inline chips */}
                {detail.blockedBy.map((depId) => {
                  const found = allIssues.find((i) => i.id === depId);
                  return (
                    <Badge key={depId} variant="warning" className="font-mono">
                      {found ? formatIssueShortKey(found) : depId}
                    </Badge>
                  );
                })}
              </div>
            )}

            {/* Description */}
            <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-1.5 text-[11.5px] text-[var(--fg-muted)]">
                <span className="truncate">
                  {detail.createdAt
                    ? formatRelativeTimestamp(Date.parse(detail.createdAt), i18n.language)
                    : formatRelativeTimestamp(Date.parse(detail.updatedAt), i18n.language)}
                  {isClaimed && detail.claim ? ` · ${detail.claim.holder}` : ""}
                </span>
                {canEdit && !editingBody && (
                  <button
                    type="button"
                    onClick={() => {
                      setBodyDraft(detail.body);
                      setBodyEditTab("write");
                      setEditingBody(true);
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-[var(--fg-muted)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                  >
                    <Pencil className="size-3" strokeWidth={1.5} />
                    <span>{t("issues.edit")}</span>
                  </button>
                )}
              </div>

              {editingBody ? (
                <div className="flex flex-col gap-2 p-3">
                  <SegmentedControl
                    size="sm"
                    dense
                    ariaLabel={t("issues.bodyPlaceholder")}
                    value={bodyEditTab}
                    onValueChange={(v) => setBodyEditTab(v as "write" | "preview")}
                    options={[
                      { value: "write", label: t("issues.writeTab") },
                      { value: "preview", label: t("issues.previewTab") },
                    ]}
                  />
                  {bodyEditTab === "write" ? (
                    <textarea
                      value={bodyDraft}
                      autoFocus
                      onChange={(e) => setBodyDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                          e.preventDefault();
                          handleSaveBody();
                        }
                      }}
                      className="ui-input min-h-[160px] w-full resize-y px-3 py-2 text-[13px] leading-[1.6]"
                    />
                  ) : (
                    <div className="min-h-[160px] rounded-[8px] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[13px]">
                      {bodyDraft.trim() ? (
                        <MarkdownContent content={bodyDraft} />
                      ) : (
                        <p className="text-[var(--fg-subtle)]">{t("issues.previewEmpty")}</p>
                      )}
                    </div>
                  )}
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => setEditingBody(false)}>
                      {t("common.cancel")}
                    </Button>
                    <Button size="sm" variant="primary" disabled={busy} onClick={handleSaveBody}>
                      {t("common.save")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="px-3 py-2.5 text-[13px]">
                  {detail.body.trim() ? (
                    <MarkdownContent content={detail.body} />
                  ) : (
                    <p className="text-[var(--fg-subtle)]">{t("issues.noBody")}</p>
                  )}
                </div>
              )}
            </div>

            {/* Timeline comments */}
            <div className="flex flex-col gap-2 pb-[max(8px,var(--safe-bottom))]">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--fg-muted)]">
                <MessageSquare className="size-3.5" strokeWidth={1.5} />
                <span>{t("issues.commentsCount", { count: detail.comments.length })}</span>
              </div>

              {detail.comments.length > 0 && (
                <div className="flex flex-col gap-2 border-l border-[var(--border)] pl-3">
                  {detail.comments.map((c, idx) => (
                    <div
                      key={`${c.createdAt}-${idx}`}
                      className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-1.5 text-[11.5px]">
                        <span className="font-medium text-[var(--fg)]">{c.author}</span>
                        <span className="text-[var(--fg-subtle)]">
                          {formatRelativeTimestamp(Date.parse(c.createdAt), i18n.language)}
                        </span>
                      </div>
                      <div className="px-3 py-2 text-[12.5px]">
                        <MarkdownContent content={c.body} />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Comment composer */}
              {caps?.comment && canComment && (
                <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]">
                  <div className="flex items-center justify-between border-b border-[var(--border)] px-2.5 py-1.5">
                    <SegmentedControl
                      size="sm"
                      dense
                      ariaLabel={t("issues.commentPlaceholder")}
                      value={commentTab}
                      onValueChange={(v) => setCommentTab(v as "write" | "preview")}
                      options={[
                        { value: "write", label: t("issues.writeTab") },
                        { value: "preview", label: t("issues.previewTab") },
                      ]}
                    />
                    <span className="text-[11px] text-[var(--fg-subtle)]">{formatKeybindingDisplay("Mod+Enter")}</span>
                  </div>
                  {commentTab === "write" ? (
                    <textarea
                      value={commentText}
                      onChange={(e) => setCommentText(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                          e.preventDefault();
                          handlePostComment();
                        }
                      }}
                      placeholder={t("issues.commentPlaceholder")}
                      className="min-h-[76px] w-full resize-y bg-transparent px-3 py-2 text-[12.5px] leading-[1.55] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                    />
                  ) : (
                    <div className="min-h-[76px] px-3 py-2 text-[12.5px]">
                      {commentText.trim() ? (
                        <MarkdownContent content={commentText} />
                      ) : (
                        <p className="text-[var(--fg-subtle)]">{t("issues.previewEmpty")}</p>
                      )}
                    </div>
                  )}
                  <div className="flex justify-end border-t border-[var(--border)] px-2.5 py-1.5">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy || !commentText.trim()}
                      onClick={handlePostComment}
                    >
                      <Send className="size-3" strokeWidth={1.5} />
                      {t("issues.commentSend")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right metadata rail (wide/expanded view only) */}
          {!narrow && (
            <aside className="w-[216px] shrink-0 border-l border-[var(--border)] pl-4">
              {wideMetadataRail}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
