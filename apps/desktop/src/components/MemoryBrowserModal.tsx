import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Brain,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  addMemoryRpc,
  forgetMemoryRpc,
  listMemoriesRpc,
  MEMORY_CHANGED_EVENT,
  reflectMemoryRpc,
  searchMemoriesRpc,
  type MemoryItemView,
  type MemoryStatusView,
} from "../lib/memory-client.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/confirm-dialog.tsx";
import { Dialog } from "./ui/dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "./ui/segmented-control.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

const PAGE_SIZE = 50;

type BrowserTab = "memories" | "models" | "reflect";

export interface MemoryBrowserModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly mode: "global" | "project";
  readonly projectPath?: string;
  readonly status: MemoryStatusView | null;
}

export function MemoryBrowserModal({
  open,
  onClose,
  mode,
  projectPath,
  status,
}: MemoryBrowserModalProps) {
  const { t } = useTranslation();
  const isProjectMode = mode === "project" && Boolean(projectPath);

  const [tab, setTab] = useState<BrowserTab>("memories");
  const [items, setItems] = useState<readonly MemoryItemView[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<
    readonly MemoryItemView[] | null
  >(null);
  const [forgetTarget, setForgetTarget] = useState<{
    readonly id: string;
    readonly content: string;
  } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newContent, setNewContent] = useState("");
  const [reflectQuestion, setReflectQuestion] = useState("");
  const [reflectAnswer, setReflectAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showErrorDetail, setShowErrorDetail] = useState(false);

  const scrollParentRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const addInputRef = useRef<HTMLInputElement>(null);
  const offsetRef = useRef(0);

  const queryScope = useMemo(
    () =>
      isProjectMode
        ? { cwd: projectPath, global: false }
        : { global: true },
    [isProjectMode, projectPath],
  );

  const loadFirstPage = useCallback(async () => {
    setLoading(true);
    setError(null);
    offsetRef.current = 0;
    try {
      const page = await listMemoriesRpc({
        ...queryScope,
        offset: 0,
        limit: PAGE_SIZE,
      });
      setItems(page);
      offsetRef.current = page.length;
      setHasMore(page.length >= PAGE_SIZE);
    } catch (err) {
      setItems([]);
      setHasMore(false);
      setError(formatUserError(err, t));
    } finally {
      setLoading(false);
    }
  }, [queryScope]);

  const loadNextPage = useCallback(async () => {
    if (loadingMore || loading || !hasMore || searchResults !== null) {
      return;
    }
    setLoadingMore(true);
    try {
      const page = await listMemoriesRpc({
        ...queryScope,
        offset: offsetRef.current,
        limit: PAGE_SIZE,
      });
      if (page.length === 0) {
        setHasMore(false);
      } else {
        setItems((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const unique = page.filter((m) => !seen.has(m.id));
          return [...prev, ...unique];
        });
        offsetRef.current += page.length;
        setHasMore(page.length >= PAGE_SIZE);
      }
    } catch (err) {
      setError(formatUserError(err, t));
      setHasMore(false);
    } finally {
      setLoadingMore(false);
    }
  }, [hasMore, loading, loadingMore, queryScope, searchResults]);

  useEffect(() => {
    if (!open) {
      setSearchQuery("");
      setSearchResults(null);
      setAddOpen(false);
      setNewContent("");
      setReflectAnswer(null);
      setError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setTab("memories");
    void loadFirstPage();
  }, [open, loadFirstPage]);

  useEffect(() => {
    if (!open) return;
    const handler = () => void loadFirstPage();
    window.addEventListener(MEMORY_CHANGED_EVENT, handler);
    return () => window.removeEventListener(MEMORY_CHANGED_EVENT, handler);
  }, [open, loadFirstPage]);

  useEffect(() => {
    if (!addOpen) return;
    const frame = requestAnimationFrame(() => {
      addInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [addOpen]);

  const displayedItems = searchResults ?? items;

  const virtualizer = useVirtualizer({
    count: displayedItems.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 68,
    overscan: 8,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const lastVirtualIndex = virtualItems[virtualItems.length - 1]?.index ?? -1;

  useEffect(() => {
    if (
      open &&
      tab === "memories" &&
      searchResults === null &&
      hasMore &&
      !loadingMore &&
      !loading &&
      lastVirtualIndex >= items.length - 8 &&
      items.length > 0
    ) {
      void loadNextPage();
    }
  }, [
    open,
    tab,
    searchResults,
    hasMore,
    loadingMore,
    loading,
    lastVirtualIndex,
    items.length,
    loadNextPage,
  ]);

  const activeProvider = status?.activeProvider ?? null;
  const canReflect = Boolean(activeProvider?.capabilities.reflect);
  const canModels = Boolean(activeProvider?.capabilities.mentalModels);

  const viewTabs: SegmentedOption<BrowserTab>[] = [
    {
      value: "memories",
      label: t("settings.memory.tabs.memories"),
      count: items.length,
    },
  ];
  if (canModels) {
    viewTabs.push({
      value: "models",
      label: t("settings.memory.tabs.models"),
      count: status?.mentalModels.length ?? 0,
    });
  }
  if (canReflect) {
    viewTabs.push({
      value: "reflect",
      label: t("settings.memory.tabs.reflect"),
      icon: <Sparkles className="size-3" strokeWidth={1.5} />,
    });
  }

  const bankDisplay = status?.bankName
    ? status.bankName.replace(/^\/(?:Users|home)\/[^/]+/, "~")
    : null;

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await searchMemoriesRpc({
        query: q,
        limit: 50,
        ...queryScope,
      });
      setSearchResults(res);
      scrollParentRef.current?.scrollTo({ top: 0 });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newContent.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await addMemoryRpc({
        content: trimmed,
        ...queryScope,
      });
      setNewContent("");
      setAddOpen(false);
      setSearchResults(null);
      await loadFirstPage();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleForget = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await forgetMemoryRpc({
        id,
        ...queryScope,
      });
      setItems((prev) => prev.filter((m) => m.id !== id));
      if (searchResults) {
        setSearchResults(searchResults.filter((m) => m.id !== id));
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleReflect = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = reflectQuestion.trim();
    if (!q) return;
    setBusy(true);
    setError(null);
    try {
      const res = await reflectMemoryRpc({
        question: q,
        ...queryScope,
      });
      setReflectAnswer(res.answer);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const isEffectiveGlobalBank = status
    ? status.scope.kind === "global"
    : !isProjectMode;

  return (
    <>
      <Dialog
        open={open}
        onClose={() => {
          if (addOpen) {
            setAddOpen(false);
          } else {
            onClose();
          }
        }}
        ariaLabel={
          isEffectiveGlobalBank
            ? t("settings.memory.sections.globalBank")
            : t("settings.memory.sections.projectBank")
        }
        layer="nested"
        size="auto"
        busy={busy}
        className="h-[min(580px,calc(100vh-48px))] w-[min(780px,calc(100vw-32px))]"
      >
        {/* Modal Header */}
        <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
          <div className="flex min-w-0 items-center gap-2">
            <Brain
              className="size-4 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <h3 className="truncate text-[14px] font-medium tracking-[-0.01em] text-[var(--fg)]">
              {isEffectiveGlobalBank
                ? t("settings.memory.sections.globalBank")
                : t("settings.memory.sections.projectBank")}
            </h3>
            {bankDisplay && (
              <span className="hidden h-[18px] max-w-[220px] items-center truncate rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] text-[var(--fg-subtle)] sm:inline-flex">
                {bankDisplay}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {viewTabs.length > 1 && (
              <SegmentedControl
                size="sm"
                ariaLabel={t("settings.memory.tabs.label")}
                value={tab}
                onValueChange={setTab}
                options={viewTabs}
              />
            )}
            <IconButton
              small
              label={t("settings.close")}
              shortcut="Esc"
              onClick={onClose}
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
        </header>

        {error && (
          <div className="shrink-0 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] px-4 py-2 text-[12px] text-[var(--danger)]">
            <div className="flex items-center justify-between gap-2">
              <span>{t("common.operationFailed")}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void loadFirstPage()}
                >
                  {t("common.retry")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => setShowErrorDetail((v) => !v)}
                >
                  {t("common.details")}
                </Button>
              </div>
            </div>
            <div
              className="ui-disclosure"
              data-open={showErrorDetail ? "true" : "false"}
              inert={!showErrorDetail || undefined}
            >
              <div className="ui-disclosure-inner">
                <div className="mt-1 break-all font-mono text-[11px] opacity-85 select-text">
                  {error}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Tab 1: Virtualized Memories List */}
        {tab === "memories" && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-[var(--border)] px-4 py-2.5">
              <form
                onSubmit={(e) => void handleSearch(e)}
                className="ui-search-box flex h-[28px] max-w-[340px] flex-1 items-center gap-1.5 rounded-[7px] pr-0.5 pl-2.5"
              >
                <Search
                  className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    if (!e.target.value.trim()) {
                      setSearchResults(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Escape" &&
                      searchQuery &&
                      !e.nativeEvent.isComposing &&
                      e.nativeEvent.keyCode !== 229
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                      setSearchQuery("");
                      setSearchResults(null);
                    }
                  }}
                  placeholder={t("settings.memory.searchShortPlaceholder")}
                  aria-label={t("settings.memory.searchShortPlaceholder")}
                  className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none disabled:cursor-not-allowed"
                  disabled={busy}
                />
                {searchQuery && (
                  <IconButton
                    small
                    label={t("settings.memory.clearSearch")}
                    onClick={() => {
                      setSearchQuery("");
                      setSearchResults(null);
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X className="size-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </form>

              <Button
                type="button"
                variant={addOpen ? "ghost" : "secondary"}
                size="sm"
                className="h-[28px] shrink-0 px-2.5"
                disabled={busy}
                onClick={() => setAddOpen((v) => !v)}
              >
                {addOpen ? (
                  <X className="size-3.5" strokeWidth={1.5} />
                ) : (
                  <Plus className="size-3.5" strokeWidth={1.5} />
                )}
                {addOpen ? t("settings.close") : t("settings.memory.addTitle")}
              </Button>
            </div>

            <div className="ui-disclosure shrink-0" data-open={addOpen}>
              <div className="ui-disclosure-inner">
                <form
                  onSubmit={(e) => void handleAdd(e)}
                  className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2.5"
                >
                  <input
                    ref={addInputRef}
                    type="text"
                    tabIndex={addOpen ? 0 : -1}
                    value={newContent}
                    onChange={(e) => setNewContent(e.target.value)}
                    placeholder={t("settings.memory.addPlaceholder")}
                    className="ui-input h-[28px] flex-1 text-[12.5px]"
                    disabled={busy || !addOpen}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    tabIndex={addOpen ? 0 : -1}
                    className="h-[28px] shrink-0 px-3"
                    disabled={busy || !addOpen || !newContent.trim()}
                  >
                    {t("settings.memory.addButton")}
                  </Button>
                </form>
              </div>
            </div>

            {/* Virtualized List Viewport */}
            <div
              ref={scrollParentRef}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              {loading ? (
                <div className="flex h-full items-center justify-center gap-2 text-[12.5px] text-[var(--fg-muted)]">
                  <Loader2 className="size-4 status-arc-spin" strokeWidth={1.5} />
                  <span>{t("branchChip.loading")}</span>
                </div>
              ) : displayedItems.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
                  <Brain
                    className="size-5 text-[var(--fg-muted)] opacity-60"
                    strokeWidth={1.4}
                  />
                  <p className="text-[12.5px] text-[var(--fg-muted)]">
                    {searchResults !== null
                      ? t("settings.memory.emptySearch")
                      : t("settings.memory.emptyList")}
                  </p>
                </div>
              ) : (
                <div
                  style={{
                    height: `${virtualizer.getTotalSize()}px`,
                    position: "relative",
                    width: "100%",
                  }}
                >
                  {virtualItems.map((vRow) => {
                    const item = displayedItems[vRow.index]!;
                    return (
                      <div
                        key={item.id}
                        data-index={vRow.index}
                        ref={virtualizer.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start}px)`,
                        }}
                        className="group/mrow flex items-start justify-between gap-3 border-b border-[var(--border)] px-4 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="text-[12.5px] leading-relaxed text-[var(--fg)] break-words">
                            {item.content}
                          </p>
                          {(item.context || item.createdAt) && (
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-muted)]">
                              {item.context && (
                                <span className="inline-flex h-[17px] items-center rounded-[4px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px]">
                                  {item.context}
                                </span>
                              )}
                              {item.createdAt && (
                                <span className="tabular-nums">
                                  {item.createdAt.slice(0, 10)}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <IconButton
                          size="sm"
                          label={t("settings.memory.forget")}
                          onClick={() =>
                            setForgetTarget({
                              id: item.id,
                              content: item.content,
                            })
                          }
                          disabled={busy}
                          className="touch-reveal shrink-0 text-[var(--fg-subtle)] opacity-0 transition-opacity duration-[120ms] group-hover/mrow:opacity-100 group-focus-within/mrow:opacity-100 hover:text-[var(--danger)] focus-visible:opacity-100"
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.5} />
                        </IconButton>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Footer Status Strip */}
            <footer className="flex h-8 shrink-0 items-center justify-between border-t border-[var(--border)] px-4 text-[11px] text-[var(--fg-subtle)]">
              <span className="tabular-nums">
                {searchResults !== null
                  ? t("settings.memory.searchResultsTitle", {
                      count: searchResults.length,
                    })
                  : t("settings.memory.loadedCount", {
                      count: items.length,
                    })}
              </span>
              {loadingMore ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="size-3 status-arc-spin" strokeWidth={1.5} />
                  {t("branchChip.loading")}
                </span>
              ) : (
                hasMore &&
                searchResults === null && (
                  <span>{t("settings.memory.scrollForMore")}</span>
                )
              )}
            </footer>
          </div>
        )}

        {/* Tab 2: Mental Models */}
        {tab === "models" && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!status || status.mentalModels.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
                <Brain
                  className="size-5 text-[var(--fg-muted)] opacity-60"
                  strokeWidth={1.4}
                />
                <p className="text-[12.5px] text-[var(--fg-muted)]">
                  {t("settings.memory.emptyModels")}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {status.mentalModels.map((model) => (
                  <div key={model.name} className="px-5 py-4">
                    <div className="mb-1.5 font-mono text-[12px] font-medium text-[var(--fg)]">
                      {model.name}
                    </div>
                    <div className="text-[12.5px] leading-relaxed text-[var(--fg-muted)] select-text">
                      <MarkdownContent content={model.body} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 3: Reflect */}
        {tab === "reflect" && canReflect && (
          <div className="flex min-h-0 flex-1 flex-col p-4">
            <form
              onSubmit={(e) => void handleReflect(e)}
              className="flex shrink-0 gap-2"
            >
              <input
                type="text"
                value={reflectQuestion}
                onChange={(e) => setReflectQuestion(e.target.value)}
                placeholder={t("settings.memory.reflectPlaceholder")}
                className="ui-input h-[30px] flex-1 text-[12.5px]"
                disabled={busy}
                autoFocus
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                className="h-[30px] px-3"
                disabled={busy || !reflectQuestion.trim()}
              >
                {busy ? (
                  <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.5} />
                ) : (
                  <Sparkles className="size-3.5" strokeWidth={1.5} />
                )}
                {t("settings.memory.reflectButton")}
              </Button>
            </form>
            <div className="mt-3.5 min-h-0 flex-1 overflow-y-auto border-t border-[var(--border)] pt-3.5">
              {reflectAnswer !== null ? (
                <div className="text-[13px] leading-relaxed text-[var(--fg)] select-text">
                  <MarkdownContent content={reflectAnswer} />
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--fg-subtle)]">
                  {t("settings.memory.reflectPlaceholder")}
                </div>
              )}
            </div>
          </div>
        )}
      </Dialog>
      <ConfirmDialog
        open={Boolean(forgetTarget)}
        title={t("settings.memory.forgetConfirmTitle")}
        description={t("settings.memory.forgetConfirmDesc", {
          preview:
            forgetTarget && forgetTarget.content.length > 120
              ? `${forgetTarget.content.slice(0, 120)}…`
              : (forgetTarget?.content ?? ""),
        })}
        confirmLabel={t("settings.memory.forgetConfirmAction")}
        cancelLabel={t("common.cancel")}
        busy={busy}
        onConfirm={() => {
          if (!forgetTarget || busy) return;
          const targetId = forgetTarget.id;
          void handleForget(targetId).finally(() => {
            setForgetTarget(null);
          });
        }}
        onCancel={() => {
          if (!busy) setForgetTarget(null);
        }}
      />
    </>
  );
}
