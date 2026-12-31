import type { ToolProgressTodoItem } from "@mira/runtime-api";
import { Check, ChevronDown, Pencil, Play, Plus, Trash2, X } from "lucide-react";
import {
  type CSSProperties,
  Fragment,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { toast } from "../../store/toast-store.ts";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  AUTO_DONE_COLLAPSE_MS,
  AUTO_PREVIEW_COLLAPSE_MS,
  AUTO_PREVIEW_RESUME_MS,
  createInitialTodoFoldState,
  isAllTodoDone,
  reduceTodoFoldState,
} from "./todo-fold-state.ts";

export interface TodoBarProps {
  readonly items: readonly ToolProgressTodoItem[];
  readonly defaultOpen?: boolean;
  /** Whether the active session is currently running/streaming. */
  readonly isRunning?: boolean;
  /**
   * Whether work is in flight, including subagents the session waits for.
   * Without it the in-progress task is shown as paused.
   */
  readonly isWorking?: boolean;
  /**
   * Monotonic counter incremented on live `session.todo.updated` pushes
   * (not on initial historical session hydration).
   */
  readonly liveUpdateSeq?: number;
  /** Monotonic counter incremented when the user submits a prompt. */
  readonly promptSubmitSeq?: number;
  /**
   * "docked" renders flush inside the composer's top tray (no own border);
   * "standalone" renders its own rounded tray card.
   */
  readonly variant?: "docked" | "standalone";
  readonly onToggle?: (
    id: string,
    nextStatus: "done" | "pending" | "active",
  ) => void;
  readonly onEditText?: (id: string, nextText: string) => void;
  readonly onAdd?: (text: string) => void;
  readonly onRemove?: (id: string) => void;
  /** Called after the user confirmed; a rejection is reported and keeps the dialog open. */
  readonly onClear?: () => void | Promise<unknown>;
  readonly onFocusTask?: (item: ToolProgressTodoItem) => void;
}

type Status = ToolProgressTodoItem["status"];

/** Segments above this count fall back to a continuous track. */
const MAX_SEGMENTS = 14;

const ICON_BTN =
  "inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-[background-color,color,transform] duration-[120ms] [transition-timing-function:var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] active:scale-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]";

/** Rotating arc — same visual language as the global running StatusDot. */
function Spinner() {
  const gradId = useId();
  return (
    <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5 text-[var(--brand)]">
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.12" />
          <stop offset="55%" stopColor="currentColor" stopOpacity="0.75" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="1" />
        </linearGradient>
      </defs>
      <circle cx="7" cy="7" r="5.25" fill="color-mix(in srgb, currentColor 10%, transparent)" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
      <g className="status-arc-spin">
        <path d="M 7 1.75 A 5.25 5.25 0 0 1 12 8.6" fill="none" stroke={`url(#${gradId})`} strokeWidth="1.6" strokeLinecap="round" />
      </g>
    </svg>
  );
}

/** The in-progress task while nothing is working on it. */
function PausedGlyph({ id }: { readonly id: string | undefined }) {
  const { t } = useTranslation();
  const label = t("todo.paused");
  return (
    <Tooltip content={label} side="top">
      <span id={id} role="img" aria-label={label} className="flex size-3.5 text-[var(--fg-muted)]">
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5">
          <circle cx="7" cy="7" r="5.75" fill="color-mix(in srgb, currentColor 10%, transparent)" stroke="currentColor" strokeWidth="1.25" />
          <path d="M5.5 5V9M8.5 5V9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
        <span className="sr-only">{label}</span>
      </span>
    </Tooltip>
  );
}

/** 14px status glyph shared by rows and the header. */
function StatusGlyph({
  status,
  celebrate,
  isWorking,
  pausedId,
}: {
  readonly status: Status;
  /** Plays pop + halo + stroke draw — only on a real transition to done. */
  readonly celebrate?: boolean;
  readonly isWorking: boolean;
  /** Lets the enclosing button, which has its own name, describe itself as paused. */
  readonly pausedId?: string;
}) {
  if (status === "active") return isWorking ? <Spinner /> : <PausedGlyph id={pausedId} />;
  if (status === "done") {
    return (
      <span className={cn("relative flex size-3.5", celebrate && "todo-halo")}>
        <svg aria-hidden="true" viewBox="0 0 14 14" className={cn("relative size-3.5", celebrate && "todo-check-pop")}>
          <circle cx="7" cy="7" r="6.25" fill="color-mix(in srgb, var(--success) 15%, transparent)" />
          <path
            d="M4.35 7.15L6.15 8.95L9.65 5.3"
            fill="none"
            stroke="var(--success)"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={celebrate ? "ui-check-stroke" : undefined}
          />
        </svg>
      </span>
    );
  }
  if (status === "dropped") {
    return (
      <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5 text-[var(--fg-muted)]">
        <circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" strokeOpacity="0.7" strokeWidth="1.25" strokeDasharray="2 2" />
        <path d="M4.75 7H9.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <span className="block size-3.5 rounded-full border-[1.5px] border-[var(--fg-subtle)] transition-[border-color,background-color] duration-[140ms] [transition-timing-function:var(--ease)] group-hover/check:border-[var(--success)] group-hover/check:bg-[color-mix(in_srgb,var(--success)_10%,transparent)]" />
  );
}

/** One soft segment per task: green done, breathing brand (still grey when paused) active, faint pending. */
function SegmentedProgress({
  items,
  ratio,
  allDone,
  isWorking,
}: {
  readonly isWorking: boolean;
  readonly items: readonly ToolProgressTodoItem[];
  readonly ratio: number;
  readonly allDone: boolean;
}) {
  // Dropped tasks are out of scope: they never occupy a segment.
  const segments = items.filter((i) => i.status !== "dropped");
  if (segments.length > MAX_SEGMENTS) {
    return (
      <span aria-hidden="true" className="relative h-1 w-24 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--fg)_8%,transparent)]">
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-[color-mix(in_srgb,var(--success)_70%,transparent)] transition-[width] duration-[420ms] [transition-timing-function:cubic-bezier(0.22,1,0.36,1)]"
          style={{ width: `${ratio * 100}%` }}
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-1 items-center gap-[3px]"
      style={{ width: Math.min(112, segments.length * 14) }}
    >
      {segments.map((item) => (
        <span
          key={item.id}
          data-todo-seg={item.status}
          className={cn(
            "h-full flex-1 rounded-full transition-[background-color] duration-[360ms] [transition-timing-function:var(--ease)]",
            item.status === "done" &&
              (allDone
                ? "bg-[var(--success)]"
                : "bg-[color-mix(in_srgb,var(--success)_70%,transparent)]"),
            item.status === "active" &&
              (isWorking ? "todo-seg-active bg-[var(--brand)]" : "bg-[var(--fg-muted)]"),
            item.status === "pending" && "bg-[color-mix(in_srgb,var(--fg)_10%,transparent)]",
          )}
        />
      ))}
    </span>
  );
}

/**
 * Session plan docked in the composer tray.
 *
 * - Colour carries meaning only: brand = running, success = done,
 *   neutral = pending / dropped. Never used as borders or bars on the edge.
 * - Collapsed header shows what the agent is doing now; expanded header
 *   shows the plan title so the active task is never printed twice.
 * - Motion is attached only on real transitions (new item, completion,
 *   user expand), never on mount, so history never flashes.
 */
export const TodoBar = memo(function TodoBar({
  items,
  defaultOpen = false,
  isRunning = false,
  isWorking = false,
  liveUpdateSeq,
  promptSubmitSeq = 0,
  variant = "standalone",
  onToggle,
  onEditText,
  onAdd,
  onRemove,
  onClear,
  onFocusTask,
}: TodoBarProps) {
  const { t } = useTranslation();
  const pausedId = useId();
  const [foldState, dispatchFold] = useReducer(
    reduceTodoFoldState,
    { items, defaultOpen, isRunning },
    (init) =>
      createInitialTodoFoldState(init.items, {
        defaultOpen: init.defaultOpen,
        isRunning: init.isRunning,
      }),
  );
  const open = foldState.open;
  const [hovered, setHovered] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draftNew, setDraftNew] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const addInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const mountedRef = useRef(false);
  const previewPausedRef = useRef(false);
  const prevOpenRef = useRef(open);
  const prevLiveSeqRef = useRef(liveUpdateSeq);
  const prevPromptSeqRef = useRef(promptSubmitSeq);

  // ---- transition tracking (classes stay attached so they never replay) ----
  const prevStatusRef = useRef<Map<string, Status> | null>(null);
  const enterIdsRef = useRef(new Set<string>());
  const popIdsRef = useRef(new Set<string>());
  const prev = prevStatusRef.current;
  if (prev && prev.size > 0) {
    for (const item of items) {
      const before = prev.get(item.id);
      if (before === undefined) enterIdsRef.current.add(item.id);
      else if (before !== "done" && item.status === "done") popIdsRef.current.add(item.id);
    }
  }
  for (const item of items) {
    if (item.status !== "done") popIdsRef.current.delete(item.id);
  }

  const allDone = items.length > 0 && isAllTodoDone(items);
  const activeItem = items.find((i) => i.status === "active");
  const activeId = activeItem?.id;
  const prevAllDoneRef = useRef(allDone);
  const prevActiveIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
  }, []);

  // Emptied elsewhere while asking: the question must not come back with the next plan.
  const isEmptyPlan = items.length === 0;
  useEffect(() => {
    if (isEmptyPlan) setConfirmingClear(false);
  }, [isEmptyPlan]);

  // Sync items & running state into the contextual fold state machine.
  useEffect(() => {
    prevStatusRef.current = new Map(items.map((i) => [i.id, i.status]));
    const isLiveUpdate =
      liveUpdateSeq !== undefined
        ? liveUpdateSeq !== prevLiveSeqRef.current
        : mountedRef.current;
    prevLiveSeqRef.current = liveUpdateSeq;
    dispatchFold({
      type: "sync",
      items,
      isRunning,
      isLiveUpdate,
    });
  }, [items, isRunning, liveUpdateSeq]);

  // Collapse auto-expanded plan when the user submits a new prompt.
  useEffect(() => {
    if (promptSubmitSeq === prevPromptSeqRef.current) return;
    prevPromptSeqRef.current = promptSubmitSeq;
    dispatchFold({ type: "prompt-submitted" });
  }, [promptSubmitSeq]);

  // Play row reveal stagger whenever the list transitions from closed -> open.
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open || wasOpen || !mountedRef.current) return;
    setRevealing(true);
    const timer = window.setTimeout(() => setRevealing(false), 480);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Auto-collapse temporary plan preview after a brief glance, pausing while
  // the user hovers or edits inside the plan.
  useEffect(() => {
    if (
      !foldState.open ||
      foldState.userOverride !== null ||
      foldState.autoReason !== "plan-preview"
    ) {
      previewPausedRef.current = false;
      return;
    }
    if (hovered || adding || editingId !== null) {
      previewPausedRef.current = true;
      return;
    }
    const delay = previewPausedRef.current
      ? AUTO_PREVIEW_RESUME_MS
      : AUTO_PREVIEW_COLLAPSE_MS;
    const timer = window.setTimeout(() => {
      dispatchFold({ type: "preview-timeout" });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    foldState.open,
    foldState.userOverride,
    foldState.autoReason,
    hovered,
    adding,
    editingId,
  ]);

  // Plan just completed: sweep the header once, then fold away.
  useEffect(() => {
    const was = prevAllDoneRef.current;
    prevAllDoneRef.current = allDone;
    if (!allDone || was) return;
    setCelebrating(true);
    const sweep = window.setTimeout(() => setCelebrating(false), 950);
    const fold = window.setTimeout(
      () => dispatchFold({ type: "all-done-timeout" }),
      AUTO_DONE_COLLAPSE_MS,
    );
    return () => {
      window.clearTimeout(sweep);
      window.clearTimeout(fold);
    };
  }, [allDone]);

  // Keep a newly active task in view when the list scrolls.
  useEffect(() => {
    const changed = activeId !== prevActiveIdRef.current;
    prevActiveIdRef.current = activeId;
    if (!open || !activeId || !changed) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-todo-id="${CSS.escape(activeId)}"]`)
      ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [activeId, open]);

  // Bottom fade only while there is more content below.
  const updateOverflow = () => {
    const el = listRef.current;
    if (!el) return;
    setOverflow(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
  };
  useLayoutEffect(updateOverflow);

  if (items.length === 0 && !adding) return null;

  const doneCount = items.filter((i) => i.status === "done").length;
  const droppedCount = items.filter((i) => i.status === "dropped").length;
  const total = Math.max(items.length - droppedCount, doneCount, 1);
  const ratio = Math.min(1, doneCount / total);
  const interactive = Boolean(onToggle || onEditText || onRemove || onFocusTask);
  const hasPhases = items.some((i) => i.phase);

  const phaseStats = new Map<string, { done: number; total: number }>();
  for (const item of items) {
    if (!item.phase || item.status === "dropped") continue;
    const s = phaseStats.get(item.phase) ?? { done: 0, total: 0 };
    s.total += 1;
    if (item.status === "done") s.done += 1;
    phaseStats.set(item.phase, s);
  }

  const progressTooltip =
    droppedCount > 0
      ? t("todo.progressTooltipWithDropped", { done: doneCount, total, dropped: droppedCount })
      : t("todo.progressTooltip", { done: doneCount, total });

  const headerStatus: Status = activeItem ? "active" : allDone ? "done" : "pending";
  const showActiveInHeader = Boolean(activeItem) && !open;
  const headerLabel = showActiveInHeader
    ? (activeItem?.text ?? "")
    : allDone
      ? t("todo.allDone")
      : t("todo.title");
  const swap = mountedRef.current ? "todo-swap" : undefined;

  const toggleOpen = () => {
    dispatchFold({ type: "user-toggle" });
  };

  const commitAdd = (keepOpen: boolean) => {
    const trimmed = draftNew.trim();
    setDraftNew("");
    if (trimmed && onAdd) {
      onAdd(trimmed);
      if (keepOpen) {
        requestAnimationFrame(() => addInputRef.current?.focus());
        return;
      }
    }
    setAdding(false);
  };

  const commitEdit = (id: string) => {
    const trimmed = editingText.trim();
    if (trimmed && onEditText) onEditText(id, trimmed);
    setEditingId(null);
    setEditingText("");
  };

  const startEdit = (item: ToolProgressTodoItem) => {
    if (!onEditText) return;
    setEditingId(item.id);
    setEditingText(item.text);
  };

  const openCount = items.filter((i) => i.status === "pending" || i.status === "active").length;
  const confirmClear = async () => {
    if (!onClear || clearing) return;
    setClearing(true);
    try {
      await onClear();
      setConfirmingClear(false);
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setClearing(false);
    }
  };

  let rowIndex = 0;

  return (
    <div
      data-testid="session-todo-bar"
      data-all-done={allDone ? "true" : "false"}
      data-open={open ? "true" : "false"}
      data-auto-reason={foldState.autoReason ?? "none"}
      data-variant={variant}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        "bg-[var(--composer-tray)]",
        variant === "standalone" &&
          "ui-fade-up mb-1.5 overflow-hidden rounded-[16px] border border-[var(--border)]",
      )}
    >
      {/* ---------------- Header ---------------- */}
      <div className="group/header relative flex h-9 items-center gap-2.5 overflow-hidden pl-3.5 pr-2.5">
        {celebrating && (
          <span aria-hidden="true" className="todo-complete-sweep pointer-events-none absolute inset-0" />
        )}

        <button
          type="button"
          onClick={toggleOpen}
          aria-expanded={open}
          aria-label={open ? t("todo.collapse") : t("todo.expand")}
          aria-describedby={headerStatus === "active" && !isWorking ? `${pausedId}header` : undefined}
          className="relative flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none"
        >
          <span key={headerStatus} className={cn("flex shrink-0", swap)}>
            <StatusGlyph
              status={headerStatus}
              celebrate={celebrating}
              isWorking={isWorking}
              pausedId={`${pausedId}header`}
            />
          </span>
          <span
            key={headerLabel}
            className={cn(
              "min-w-0 truncate text-[12.5px] font-medium tracking-[-0.01em]",
              swap,
              allDone ? "text-[var(--fg-muted)]" : "text-[var(--fg)]",
            )}
          >
            {headerLabel}
          </span>
        </button>

        {(onAdd || onClear) && (
          <div
            className={cn(
              "touch-reveal relative flex shrink-0 items-center gap-1 transition-opacity duration-[140ms] [transition-timing-function:var(--ease)] focus-within:opacity-100",
              open ? "opacity-100" : "touch-reveal opacity-0 group-hover/header:opacity-100",
            )}
          >
            {onAdd && (
              <Tooltip content={t("todo.addTask")} side="top">
                <button
                  type="button"
                  aria-label={t("todo.addTask")}
                  className={ICON_BTN}
                  onClick={() => {
                    dispatchFold({ type: "user-open" });
                    setAdding(true);
                    requestAnimationFrame(() => addInputRef.current?.focus());
                  }}
                >
                  <Plus className="size-3.5" strokeWidth={1.5} />
                </button>
              </Tooltip>
            )}
            {onClear && items.length > 0 && (
              <IconButton
                label={t("todo.clearAll")}
                className="hover:text-[var(--danger)]"
                onClick={() => setConfirmingClear(true)}
              >
                <Trash2 strokeWidth={1.5} />
              </IconButton>
            )}
          </div>
        )}

        <Tooltip content={progressTooltip} side="top">
          <span className="relative flex shrink-0 cursor-default items-center gap-2">
            <SegmentedProgress items={items} ratio={ratio} allDone={allDone} isWorking={isWorking} />
            <span className="min-w-[26px] text-right font-mono text-[11px] text-[var(--fg-muted)] tabular-nums">
              {doneCount}/{total}
            </span>
          </span>
        </Tooltip>

        <button type="button" onClick={toggleOpen} tabIndex={-1} aria-hidden="true" className={cn(ICON_BTN, "relative")}>
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform duration-[220ms] [transition-timing-function:var(--ease)]",
              open && "rotate-180",
            )}
            strokeWidth={1.5}
          />
        </button>
      </div>

      {/* ---------------- List ---------------- */}
      <div className="ui-disclosure" data-open={open ? "true" : "false"}>
        <div className="ui-disclosure-inner" inert={!open || undefined}>
          <ul
            ref={listRef}
            onScroll={updateOverflow}
            data-overflow={overflow ? "true" : "false"}
            className={cn(
              "todo-scroll max-h-[260px] overflow-y-auto px-2 pb-2",
              revealing && "todo-reveal",
            )}
          >
            {items.map((item, idx) => {
              const isActive = item.status === "active";
              const isDone = item.status === "done";
              const isDropped = item.status === "dropped";
              const isEditing = editingId === item.id;
              const showPhase =
                hasPhases && Boolean(item.phase) && item.phase !== items[idx - 1]?.phase;
              const stats = item.phase ? phaseStats.get(item.phase) : undefined;
              const phaseDone = Boolean(stats && stats.total > 0 && stats.done === stats.total);

              return (
                <Fragment key={item.id}>
                  {showPhase && (
                    <li
                      aria-hidden="true"
                      style={{ "--i": rowIndex++ } as CSSProperties}
                      className={cn(
                        "flex h-6 items-end justify-between px-2 pb-[3px] text-[11px] font-medium text-[var(--fg-muted)]",
                        idx > 0 && "mt-1",
                      )}
                    >
                      <span className="tracking-[0.02em]">{item.phase}</span>
                      {stats && (
                        <span className="flex items-center gap-1 font-mono text-[10.5px] font-normal tabular-nums">
                          {phaseDone && (
                            <Check
                              aria-hidden="true"
                              className="size-3 text-[var(--success)]"
                              strokeWidth={2}
                            />
                          )}
                          {stats.done}/{stats.total}
                        </span>
                      )}
                    </li>
                  )}
                  <li
                    data-todo-id={item.id}
                    data-todo-status={item.status}
                    style={{ "--i": rowIndex++ } as CSSProperties}
                    className={cn(
                      "group relative flex h-7 items-center gap-2 rounded-[8px] px-2 transition-colors duration-[180ms] [transition-timing-function:var(--ease)]",
                      enterIdsRef.current.has(item.id) && "todo-item-enter",
                      isActive
                        ? isWorking
                          ? "bg-[color-mix(in_srgb,var(--brand)_8%,transparent)]"
                          : "bg-[var(--hover)]"
                        : "hover:bg-[var(--hover)]",
                    )}
                  >
                    <button
                      type="button"
                      disabled={!onToggle}
                      onClick={() => onToggle?.(item.id, isDone ? "pending" : "done")}
                      aria-label={isDone ? t("todo.markPending") : t("todo.markDone")}
                      aria-describedby={isActive && !isWorking ? `${pausedId}${item.id}` : undefined}
                      className={cn(
                        "group/check -m-1 flex shrink-0 items-center justify-center rounded-full p-1 transition-transform duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                        onToggle ? "cursor-pointer active:scale-[0.85]" : "cursor-default",
                      )}
                    >
                      <StatusGlyph
                        status={item.status}
                        celebrate={popIdsRef.current.has(item.id)}
                        isWorking={isWorking}
                        pausedId={`${pausedId}${item.id}`}
                      />
                    </button>

                    {isEditing ? (
                      <input
                        type="text"
                        value={editingText}
                        autoFocus
                        onChange={(e) => setEditingText(e.target.value)}
                        onBlur={() => commitEdit(item.id)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitEdit(item.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingId(null);
                            setEditingText("");
                          }
                        }}
                        className="ui-input -ml-1 h-6 min-w-0 flex-1 rounded-[6px] px-1.5"
                      />
                    ) : (
                      <Tooltip content={item.text} side="top">
                        <span
                          onDoubleClick={() => startEdit(item)}
                          className={cn(
                            "min-w-0 flex-1 truncate text-[12.5px] transition-colors duration-[240ms] [transition-timing-function:var(--ease)]",
                            isActive && "font-medium text-[var(--fg)]",
                            item.status === "pending" && "text-[var(--fg)]",
                            isDone && "text-[var(--fg-muted)]",
                            isDropped &&
                              "text-[var(--fg-muted)] line-through decoration-[var(--fg-muted)]/50",
                          )}
                        >
                          {item.text}
                        </span>
                      </Tooltip>
                    )}

                    {interactive && !isEditing && (
                      <div className="touch-reveal flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] [transition-timing-function:var(--ease)] group-focus-within:opacity-100 group-hover:opacity-100">
                        {onFocusTask && item.status === "pending" && (
                          <Tooltip content={t("todo.focusTask")} side="top">
                            <button
                              type="button"
                              aria-label={t("todo.focusTask")}
                              onClick={() => onFocusTask(item)}
                              className={cn(ICON_BTN, "hover:text-[var(--brand)]")}
                            >
                              <Play className="size-2.5" strokeWidth={1.8} />
                            </button>
                          </Tooltip>
                        )}
                        {onEditText && (
                          <Tooltip content={t("todo.editTask")} side="top">
                            <button
                              type="button"
                              aria-label={t("todo.editTask")}
                              onClick={() => startEdit(item)}
                              className={ICON_BTN}
                            >
                              <Pencil className="size-2.5" strokeWidth={1.5} />
                            </button>
                          </Tooltip>
                        )}
                        {onRemove && (
                          <Tooltip content={t("todo.removeTask")} side="top">
                            <button
                              type="button"
                              aria-label={t("todo.removeTask")}
                              onClick={() => onRemove(item.id)}
                              className={cn(ICON_BTN, "hover:text-[var(--danger)]")}
                            >
                              <X className="size-3" strokeWidth={1.5} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    )}
                  </li>
                </Fragment>
              );
            })}

            {adding && (
              <li className="todo-item-enter flex h-7 items-center gap-2 px-2">
                <span className="block size-3.5 shrink-0 rounded-full border-[1.5px] border-dashed border-[var(--border-strong)]" />
                <input
                  ref={addInputRef}
                  type="text"
                  value={draftNew}
                  placeholder={t("todo.addPlaceholder")}
                  onChange={(e) => setDraftNew(e.target.value)}
                  onBlur={() => commitAdd(false)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitAdd(true);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setDraftNew("");
                      setAdding(false);
                    }
                  }}
                  className="ui-input -ml-1 h-6 min-w-0 flex-1 rounded-[6px] px-1.5"
                />
              </li>
            )}
          </ul>
        </div>
      </div>

      <ConfirmDialog
        open={confirmingClear}
        title={t("todo.clearConfirmTitle")}
        description={t(openCount > 0 ? "todo.clearConfirmDescOpen" : "todo.clearConfirmDesc", {
          count: items.length,
          open: openCount,
        })}
        confirmLabel={t("todo.clearConfirmAction")}
        cancelLabel={t("common.cancel")}
        busy={clearing}
        onConfirm={() => void confirmClear()}
        onCancel={() => setConfirmingClear(false)}
      />
    </div>
  );
});
