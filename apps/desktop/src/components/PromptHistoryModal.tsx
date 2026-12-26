import type { PromptHistoryEntry } from "@mira/ui-api";
import { Folder, History, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { requestComposerDraft } from "../lib/composer-focus.ts";
import { useDelayedLoading, usePresence } from "../lib/use-ui-motion.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { IconButton } from "./ui/icon-button.tsx";
import { ListSkeleton } from "./ui/skeleton.tsx";

export interface PromptHistoryModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function folderLabel(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function PromptHistoryModal({
  open,
  onOpenChange,
}: PromptHistoryModalProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<readonly PromptHistoryEntry[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [loading, setLoading] = useState(false);

  const connectionState = useSessionStore((s) => s.connectionState);
  const cwd = useSessionStore((s) => s.cwd);
  const { mounted, closing } = usePresence(open, 130);
  const showLoading = useDelayedLoading(
    loading && items.length === 0,
    300,
    300,
  );

  useEffect(() => {
    if (!mounted) {
      setQuery("");
      setSelectedIndex(0);
      setLoading(false);
    }
  }, [mounted]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open || connectionState !== "connected") return;
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void getCoreClient()
        .query<
          { query?: string; cwd?: string; limit: number },
          PromptHistoryEntry[]
        >({
          name: "prompt.history.search",
          params: {
            ...(query.trim() ? { query: query.trim() } : {}),
            ...(cwd ? { cwd } : {}),
            limit: 80,
          },
        })
        .then((res) => {
          if (cancelled) return;
          setItems(Array.isArray(res) ? res : []);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (!cancelled) setItems([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, cwd, connectionState]);

  const handleSelect = useCallback(
    (entry: PromptHistoryEntry) => {
      onOpenChange(false);
      requestComposerDraft(entry.text);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      } else if (e.key === "Tab") {
        const root = dialogRef.current;
        if (!root) return;
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'input:not([disabled]), button:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const activeEl = document.activeElement as HTMLElement | null;
        if (focusables.length === 1 || !activeEl || !root.contains(activeEl)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && activeEl === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && activeEl === last) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          items.length === 0 ? 0 : (prev + 1) % items.length,
        );
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          items.length === 0 ? 0 : (prev - 1 + items.length) % items.length,
        );
      } else if (e.key === "Enter" && items[selectedIndex]) {
        e.preventDefault();
        handleSelect(items[selectedIndex]!);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onOpenChange, items, selectedIndex, handleSelect]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(
      `[data-index="${selectedIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  if (!mounted) return null;

  const activeOptionId = items[selectedIndex]
    ? `${baseId}-opt-${selectedIndex}`
    : undefined;

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("promptHistory.title")}
      data-closing={closing ? "true" : undefined}
      onMouseDown={(e) => {
        if (!closing && e.target === e.currentTarget) {
          onOpenChange(false);
        }
      }}
      className="ui-backdrop fixed inset-0 z-50 flex items-start justify-center pt-[14vh]"
    >
      <div
        ref={dialogRef}
        data-closing={closing ? "true" : undefined}
        className="ui-pop ui-menu-surface w-[min(560px,calc(100vw-24px))] overflow-hidden rounded-[13px] border border-[var(--border-strong)]"
      >
        <div className="flex h-11 items-center gap-2.5 border-b border-[var(--border)] pr-2.5 pl-3.5 transition-colors duration-[120ms] focus-within:border-[var(--border-strong)] [&:focus-within>svg:first-child]:text-[var(--fg-muted)]">
          <Search
            className="size-4 shrink-0 text-[var(--fg-subtle)] transition-colors duration-[120ms]"
            strokeWidth={1.5}
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-label={t("promptHistory.placeholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("promptHistory.placeholder")}
            className="h-full min-w-0 flex-1 bg-transparent text-[13.5px] tracking-[-0.005em] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
          />
          {query && (
            <IconButton
              small
              label={t("models.clearSearch")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>

        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={t("promptHistory.title")}
          className="h-[340px] overflow-y-auto p-1.5"
        >
          {(loading && items.length === 0) || showLoading ? (
            showLoading ? (
              <ListSkeleton rows={4} />
            ) : null
          ) : items.length === 0 ? (
            <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--fg-subtle)]">
              {t("promptHistory.empty")}
            </div>
          ) : (
            items.map((entry, idx) => {
              const isSelected = idx === selectedIndex;
              const isCurrentProject = Boolean(cwd && entry.cwd === cwd);
              const dirName = folderLabel(entry.cwd);
              return (
                <button
                  key={entry.id}
                  id={`${baseId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  tabIndex={-1}
                  data-index={idx}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => handleSelect(entry)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-3 rounded-[8px] px-2.5 py-2 text-left transition-colors duration-[100ms]",
                    isSelected ? "bg-[var(--selected)]" : "hover:bg-[var(--hover)]",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <History
                      className="size-[13.5px] shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate text-[12.5px] text-[var(--fg)]">
                      {entry.text.replace(/\s+/g, " ")}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                    {isCurrentProject ? (
                      <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium text-[var(--brand)]">
                        {t("promptHistory.currentProject")}
                      </span>
                    ) : dirName ? (
                      <span className="flex items-center gap-1">
                        <Folder className="size-3" strokeWidth={1.5} />
                        <span className="max-w-[100px] truncate">{dirName}</span>
                      </span>
                    ) : null}
                    {entry.count > 1 && (
                      <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px]">
                        {t("promptHistory.usedCount", { count: entry.count })}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modal, document.body)
    : modal;
}
