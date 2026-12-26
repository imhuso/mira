import {
  Bold,
  ChevronDown,
  Code,
  Link2,
  ListChecks,
  Play,
  Plus,
  Tag,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import {
  formatIssueShortKey,
  issueClient,
  type IssueDetail,
  type IssueProviderInfo,
  type IssueStatus,
  type IssueSummary,
  useIssueBoardStore,
} from "../../store/issue-board-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import {
  collectKnownLabels,
  ISSUE_STATUS_LIST,
  IssueSourceIcon,
  IssueStatusIcon,
  SearchablePickerPopover,
} from "./issue-ui-helpers.tsx";

export interface IssueCreateDialogProps {
  readonly cwd: string | undefined;
  readonly providers: readonly IssueProviderInfo[];
  readonly existingIssues: readonly IssueSummary[];
  readonly onCreated?: (detail: IssueDetail, options: { readonly started?: boolean }) => void;
}

export function IssueCreateDialog({
  cwd,
  providers,
  existingIssues,
  onCreated,
}: IssueCreateDialogProps) {
  const { t } = useTranslation();
  const layoutMode = useLayoutMode();
  const stacked = layoutMode !== "wide";

  const open = useIssueBoardStore((s) => s.createOpen);
  const expanded = useIssueBoardStore((s) => s.expanded);
  const setOpen = useIssueBoardStore((s) => s.setCreateOpen);
  const preferredCreateProvider = useIssueBoardStore((s) => s.preferredCreateProvider);
  const setPreferredCreateProvider = useIssueBoardStore((s) => s.setPreferredCreateProvider);
  const providerFilter = useIssueBoardStore((s) => s.providerFilter);
  const canStart = useCommandAllowed("issue.start");

  const writableProviders = useMemo(
    () => providers.filter((p) => p.capabilities.create),
    [providers],
  );

  const [targetProviderId, setTargetProviderId] = useState<string>("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [bodyTab, setBodyTab] = useState<"write" | "preview">("write");
  const [labels, setLabels] = useState<string[]>([]);
  const [status, setStatus] = useState<IssueStatus>("ready");
  const [blockedBy, setBlockedBy] = useState<string[]>([]);
  const [createMore, setCreateMore] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const titleInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);

  const resetForm = useCallback(() => {
    setTitle("");
    setBody("");
    setBodyTab("write");
    setLabels([]);
    setStatus("ready");
    setBlockedBy([]);
    setError(null);
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const activeFromFilter =
      providerFilter !== "all"
        ? writableProviders.find((p) => p.id === providerFilter)?.id
        : undefined;
    const fromPref = preferredCreateProvider
      ? writableProviders.find((p) => p.id === preferredCreateProvider)?.id
      : undefined;
    const fallback = writableProviders[0]?.id ?? "";
    setTargetProviderId(fromPref ?? activeFromFilter ?? fallback);
    const timer = window.setTimeout(() => titleInputRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [open, preferredCreateProvider, providerFilter, writableProviders]);

  const targetProvider =
    writableProviders.find((p) => p.id === targetProviderId) ?? writableProviders[0];

  const isDirty =
    title.trim().length > 0 ||
    body.trim().length > 0 ||
    labels.length > 0 ||
    blockedBy.length > 0 ||
    status !== "ready";

  const requestClose = useCallback(() => {
    if (submitting) return;
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    setOpen(false);
  }, [isDirty, setOpen, submitting]);

  const knownLabels = useMemo(() => {
    const base = collectKnownLabels(existingIssues);
    const all = new Set([...base, ...labels]);
    return [...all].map((l) => ({ value: l, label: l }));
  }, [existingIssues, labels]);

  const dependencyOptions = useMemo(() => {
    const scopeIssues = targetProvider
      ? existingIssues.filter((i) => i.ref.providerId === targetProvider.id)
      : existingIssues;
    return scopeIssues.map((i) => ({
      value: i.id,
      label: i.title,
      hint: formatIssueShortKey(i),
    }));
  }, [existingIssues, targetProvider]);

  const insertMarkdown = useCallback(
    (prefix: string, suffix = "", placeholder = "") => {
      if (bodyTab !== "write") setBodyTab("write");
      const el = bodyTextareaRef.current;
      if (!el) {
        setBody((prev) => `${prev}${prev ? "\n" : ""}${prefix}${placeholder}${suffix}`);
        return;
      }
      const start = el.selectionStart ?? body.length;
      const end = el.selectionEnd ?? body.length;
      const selected = body.slice(start, end) || placeholder;
      const next = `${body.slice(0, start)}${prefix}${selected}${suffix}${body.slice(end)}`;
      setBody(next);
      window.requestAnimationFrame(() => {
        el.focus();
        const cursorStart = start + prefix.length;
        el.setSelectionRange(cursorStart, cursorStart + selected.length);
      });
    },
    [body, bodyTab],
  );

  const submit = useCallback(
    async (startImmediately: boolean) => {
      if (!cwd || !targetProvider || submitting) return;
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        setError(t("issues.titleRequired"));
        titleInputRef.current?.focus();
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        const scope = { cwd, provider: targetProvider.id };
        const created = await issueClient.create(scope, {
          title: trimmedTitle,
          body,
          labels,
          ...(status !== "ready" ? { status } : {}),
          ...(targetProvider.capabilities.dependencies && blockedBy.length > 0
            ? { blockedBy }
            : {}),
        });
        let started = false;
        if (startImmediately && canStart) {
          const startRes = await issueClient.start(scope, {
            ids: [created.id],
            mode: "single",
            model: null,
            operatorInitiated: true,
          });
          if (startRes.ok) {
            started = true;
            toast.success(t("issues.createdAndStarted"));
            if (startRes.sessionId) {
              useSessionStore.getState().selectSession(startRes.sessionId);
            }
          } else {
            toast.error(startRes.message);
          }
        } else {
          toast.success(t("issues.created"));
        }
        onCreated?.(created, { started });
        useIssueBoardStore.getState().bumpRefresh();
        if (createMore && !startImmediately) {
          resetForm();
          window.setTimeout(() => titleInputRef.current?.focus(), 30);
        } else {
          resetForm();
          setOpen(false);
        }
      } catch (err) {
        setError(formatUserError(err, t));
      } finally {
        setSubmitting(false);
      }
    },
    [
      body,
      blockedBy,
      canStart,
      createMore,
      cwd,
      labels,
      onCreated,
      resetForm,
      setOpen,
      status,
      submitting,
      t,
      targetProvider,
      title,
    ],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void submit(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        ariaLabel={t("issues.newTitle")}
        size="lg"
        layer={expanded ? "nested" : "default"}
        className="h-[min(82vh,640px)] w-[min(680px,calc(100vw-24px))]"
      >
        <DialogHeader
          leading={
            <div className="flex min-w-0 items-center gap-2">
              <Plus className="size-4 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
              <span className="shrink-0 text-[13px] font-medium text-[var(--fg)]">
                {t("issues.newTitle")}
              </span>
              {writableProviders.length > 1 && targetProvider ? (
                <div className="flex min-w-0 items-center gap-1.5 pl-1">
                  <span className="hidden text-[12px] text-[var(--fg-muted)] sm:inline">
                    {t("issues.saveTo")}
                  </span>
                  <Select
                    size="sm"
                    value={targetProvider.id}
                    aria-label={t("issues.saveTo")}
                    onValueChange={(v) => {
                      setTargetProviderId(v);
                      setPreferredCreateProvider(v);
                      setBlockedBy([]);
                    }}
                    options={writableProviders.map((p) => ({
                      value: p.id,
                      label: p.displayLabel ?? p.label,
                    }))}
                  />
                </div>
              ) : targetProvider ? (
                <span className="inline-flex min-w-0 items-center gap-1 truncate rounded-full bg-[var(--hover)] px-2 py-0.5 text-[11.5px] text-[var(--fg-muted)]">
                  <IssueSourceIcon provider={targetProvider} />
                  <span className="truncate">
                    {targetProvider.displayLabel ?? targetProvider.label}
                  </span>
                </span>
              ) : null}
            </div>
          }
          onClose={requestClose}
        />

        <div
          onKeyDown={handleKeyDown}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {error && (
            <div
              role="alert"
              className="mx-4 mt-3 shrink-0 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_35%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12.5px] text-[var(--danger)]"
            >
              {error}
            </div>
          )}

          <div
            className={cn(
              "flex min-h-0 flex-1 overflow-y-auto overscroll-contain p-4",
              stacked ? "flex-col gap-3" : "flex-row gap-4",
            )}
          >
            {/* Left / main column: title + Markdown editor */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
              <Input
                ref={titleInputRef}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    bodyTextareaRef.current?.focus();
                  }
                }}
                placeholder={t("issues.titlePlaceholder")}
                aria-label={t("issues.titlePlaceholder")}
                className="h-9 text-[15px] font-medium"
              />

              <div className="flex min-h-[180px] flex-1 flex-col overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-2.5 py-1.5">
                  <SegmentedControl
                    size="sm"
                    dense
                    ariaLabel={t("issues.bodyPlaceholder")}
                    value={bodyTab}
                    onValueChange={(v) => setBodyTab(v as "write" | "preview")}
                    options={[
                      { value: "write", label: t("issues.writeTab") },
                      { value: "preview", label: t("issues.previewTab") },
                    ]}
                  />
                  {bodyTab === "write" && (
                    <div className="flex items-center gap-0.5">
                      <IconButton
                        label="Bold"
                        onClick={() => insertMarkdown("**", "**", "text")}
                      >
                        <Bold className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <IconButton
                        label="Code"
                        onClick={() => insertMarkdown("`", "`", "code")}
                      >
                        <Code className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <IconButton
                        label="Checklist"
                        onClick={() => insertMarkdown("- [ ] ", "", "")}
                      >
                        <ListChecks className="size-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  )}
                </div>
                {bodyTab === "write" ? (
                  <textarea
                    ref={bodyTextareaRef}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder={t("issues.bodyPlaceholder")}
                    aria-label={t("issues.bodyPlaceholder")}
                    className="min-h-[140px] w-full flex-1 resize-none bg-transparent px-3 py-2.5 text-[13px] leading-[1.6] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                  />
                ) : (
                  <div className="min-h-[140px] flex-1 overflow-y-auto px-3 py-2.5 text-[13px]">
                    {body.trim() ? (
                      <MarkdownContent content={body} />
                    ) : (
                      <p className="text-[var(--fg-subtle)]">{t("issues.previewEmpty")}</p>
                    )}
                  </div>
                )}
              </div>

              {/* Compact horizontal metadata strip on narrow windows / mobile */}
              {stacked && (
                <div className="flex flex-col gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Select
                      size="sm"
                      value={status}
                      aria-label={t("issues.statusLabel")}
                      onValueChange={(v) => setStatus(v as IssueStatus)}
                      options={ISSUE_STATUS_LIST.map((s) => ({
                        value: s,
                        label: t(`issues.status.${s}`),
                      }))}
                    />
                    <SearchablePickerPopover
                      title={t("issues.labels")}
                      placeholder={t("issues.labelsSearch")}
                      emptyLabel={t("issues.labelsEmpty")}
                      selected={labels}
                      options={knownLabels}
                      allowCustom
                      align="start"
                      customPromptLabel={(val) => t("issues.createLabel", { label: val })}
                      onChange={setLabels}
                      trigger={
                        <button
                          type="button"
                          className="inline-flex h-7 items-center gap-1 rounded-[7px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[12px] text-[var(--fg-muted)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                        >
                          <Tag className="size-3" strokeWidth={1.5} />
                          <span>
                            {labels.length > 0
                              ? `${t("issues.labels")} (${labels.length})`
                              : t("issues.labels")}
                          </span>
                        </button>
                      }
                    />
                    {targetProvider?.capabilities.dependencies && (
                      <SearchablePickerPopover
                        title={t("issues.dependencies")}
                        placeholder={t("issues.dependenciesSearch")}
                        emptyLabel={t("issues.dependenciesEmpty")}
                        selected={blockedBy}
                        options={dependencyOptions}
                        align="start"
                        onChange={setBlockedBy}
                        trigger={
                          <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1 rounded-[7px] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[12px] text-[var(--fg-muted)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                          >
                            <Link2 className="size-3" strokeWidth={1.5} />
                            <span>
                              {blockedBy.length > 0
                                ? `${t("issues.dependencies")} (${blockedBy.length})`
                                : t("issues.dependencies")}
                            </span>
                          </button>
                        }
                      />
                    )}
                  </div>
                  {(labels.length > 0 || blockedBy.length > 0) && (
                    <div className="flex flex-wrap gap-1">
                      {labels.map((label) => (
                        <Badge key={label} variant="muted" className="gap-1 pr-1">
                          <span>{label}</span>
                          <button
                            type="button"
                            aria-label={t("issues.removeLabel", { label })}
                            onClick={() => setLabels((prev) => prev.filter((l) => l !== label))}
                            className="rounded-full p-0.5 hover:bg-[var(--hover)]"
                          >
                            <X className="size-2.5" strokeWidth={1.5} />
                          </button>
                        </Badge>
                      ))}
                      {blockedBy.map((depId) => {
                        const found = existingIssues.find((i) => i.id === depId);
                        const depLabel = found ? formatIssueShortKey(found) : depId;
                        return (
                          <Badge key={depId} variant="warning" className="gap-1 pr-1 font-mono">
                            <span>{depLabel}</span>
                            <button
                              type="button"
                              aria-label={t("issues.removeDependency", { id: depLabel })}
                              onClick={() =>
                                setBlockedBy((prev) => prev.filter((id) => id !== depId))
                              }
                              className="rounded-full p-0.5 hover:bg-[var(--hover)]"
                            >
                              <X className="size-2.5" strokeWidth={1.5} />
                            </button>
                          </Badge>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right metadata rail (wide screens only) */}
            {!stacked && (
              <aside className="flex w-[192px] shrink-0 flex-col gap-3.5 border-l border-[var(--border)] pl-3.5">
                {/* Status */}
                <div className="flex flex-col gap-1.5">
                  <span className="px-1 text-[12px] font-medium text-[var(--fg-muted)]">
                    {t("issues.statusLabel")}
                  </span>
                  <Select
                    size="sm"
                    value={status}
                    aria-label={t("issues.statusLabel")}
                    onValueChange={(v) => setStatus(v as IssueStatus)}
                    options={ISSUE_STATUS_LIST.map((s) => ({
                      value: s,
                      label: t(`issues.status.${s}`),
                    }))}
                  />
                  <div className="flex items-center gap-1.5 px-1 text-[11.5px] text-[var(--fg-subtle)]">
                    <IssueStatusIcon status={status} className="size-3" />
                    <span>{t(`issues.status.${status}`)}</span>
                  </div>
                </div>

                {/* Labels */}
                <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-3">
                  <SearchablePickerPopover
                    title={t("issues.labels")}
                    placeholder={t("issues.labelsSearch")}
                    emptyLabel={t("issues.labelsEmpty")}
                    selected={labels}
                    options={knownLabels}
                    allowCustom
                    customPromptLabel={(val) => t("issues.createLabel", { label: val })}
                    onChange={setLabels}
                  />
                  {labels.length === 0 ? (
                    <SearchablePickerPopover
                      title={t("issues.labels")}
                      placeholder={t("issues.labelsSearch")}
                      emptyLabel={t("issues.labelsEmpty")}
                      selected={labels}
                      options={knownLabels}
                      allowCustom
                      customPromptLabel={(val) => t("issues.createLabel", { label: val })}
                      onChange={setLabels}
                      trigger={
                        <button
                          type="button"
                          className="rounded-[6px] px-1 py-0.5 text-left text-[12px] text-[var(--fg-subtle)] transition-colors duration-150 hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
                        >
                          + {t("issues.labelsSearch")}
                        </button>
                      }
                    />
                  ) : (
                    <div className="flex flex-wrap gap-1 px-1">
                      {labels.map((label) => (
                        <Badge key={label} variant="muted" className="gap-1 pr-1">
                          <span>{label}</span>
                          <button
                            type="button"
                            aria-label={t("issues.removeLabel", { label })}
                            onClick={() => setLabels((prev) => prev.filter((l) => l !== label))}
                            className="rounded-full p-0.5 hover:bg-[var(--hover)]"
                          >
                            <X className="size-2.5" strokeWidth={1.5} />
                          </button>
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>

                {/* Dependencies */}
                {targetProvider?.capabilities.dependencies && (
                  <div className="flex flex-col gap-1.5 border-t border-[var(--border)] pt-3">
                    <SearchablePickerPopover
                      title={t("issues.dependencies")}
                      placeholder={t("issues.dependenciesSearch")}
                      emptyLabel={t("issues.dependenciesEmpty")}
                      selected={blockedBy}
                      options={dependencyOptions}
                      onChange={setBlockedBy}
                    />
                    {blockedBy.length === 0 ? (
                      <p className="px-1 text-[12px] text-[var(--fg-subtle)]">{t("issues.none")}</p>
                    ) : (
                      <div className="flex flex-wrap gap-1 px-1">
                        {blockedBy.map((depId) => {
                          const found = existingIssues.find((i) => i.id === depId);
                          const label = found ? formatIssueShortKey(found) : depId;
                          return (
                            <Badge key={depId} variant="warning" className="gap-1 pr-1 font-mono">
                              <span>{label}</span>
                              <button
                                type="button"
                                aria-label={t("issues.removeDependency", { id: label })}
                                onClick={() =>
                                  setBlockedBy((prev) => prev.filter((id) => id !== depId))
                                }
                                className="rounded-full p-0.5 hover:bg-[var(--hover)]"
                              >
                                <X className="size-2.5" strokeWidth={1.5} />
                              </button>
                            </Badge>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </aside>
            )}
          </div>

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] px-4 py-2.5 pb-[max(10px,var(--safe-bottom))]">
            <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[12px] text-[var(--fg-muted)] select-none">
              <Checkbox
                checked={createMore}
                onCheckedChange={setCreateMore}
                ariaLabel={t("issues.createMore")}
              />
              <span className="truncate">{t("issues.createMore")}</span>
            </label>

            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" variant="ghost" disabled={submitting} onClick={requestClose}>
                {t("common.cancel")}
              </Button>
              <div className="inline-flex items-center">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={submitting || !title.trim() || !targetProvider}
                  onClick={() => void submit(false)}
                  className={canStart ? "rounded-r-none" : undefined}
                >
                  <span>{t("issues.createAction")}</span>
                  {!stacked && (
                    <kbd className="ml-1 font-mono text-[10.5px] opacity-70">{formatKeybindingDisplay("Mod+Enter")}</kbd>
                  )}
                </Button>
                {canStart && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={submitting || !title.trim() || !targetProvider}
                        aria-label={t("issues.createOptions")}
                        className="rounded-l-none border-l border-[var(--border)] px-1.5"
                      >
                        <ChevronDown className="size-3.5" strokeWidth={1.5} />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => void submit(true)}>
                        <Play className="size-3.5" strokeWidth={1.5} />
                        <span>{t("issues.createAndStart")}</span>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirmDiscardOpen}
        title={t("issues.discardTitle")}
        description={t("issues.discardDescription")}
        confirmLabel={t("issues.discardConfirm")}
        cancelLabel={t("common.cancel")}
        confirmVariant="danger"
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          resetForm();
          setOpen(false);
        }}
        onCancel={() => setConfirmDiscardOpen(false)}
      />
    </>
  );
}
