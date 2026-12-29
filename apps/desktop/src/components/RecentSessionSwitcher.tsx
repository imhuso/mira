/**
 * Switches between recently viewed threads. A single press of the shortcut goes to
 * the previous thread; holding its modifier steps through a short list and switches
 * only when the modifier is released.
 */
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import {
  isMacPlatform,
  matchesKeybindingEvent,
  parseKeybindingChord,
} from "../lib/keybindings.ts";
import { readRecentSessionIds, recordSessionView } from "../lib/recent-sessions.ts";
import { getSessionTitleText } from "../lib/session-switcher-search.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import {
  isVisibleThreadSession,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { StatusDot } from "./ui/status-dot.tsx";

const LIST_LIMIT = 8;
/** A quick press and release switches without flashing the list. */
const LIST_DELAY_MS = 150;
const BLOCKING_SELECTOR =
  '[aria-modal="true"], [data-ui-dialog], [role="alertdialog"], [data-blocking-overlay="true"]';

interface Cycle {
  readonly items: readonly SessionSummary[];
  readonly index: number;
  readonly visible: boolean;
}

function isAvailable(session: SessionSummary | undefined): session is SessionSummary {
  if (!session || session.archived || session.status === "disposed") return false;
  if (session.parentSessionId) return false;
  const { sessionTitles, hasMessagesBySession } = useSessionStore.getState();
  return isVisibleThreadSession(session, { sessionTitles, hasMessagesBySession });
}

/** The current thread first when it can be returned to, then others by last view. */
function collectThreads(): { items: SessionSummary[]; hasCurrent: boolean } {
  const { sessions, activeSessionId } = useSessionStore.getState();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const current = byId.get(activeSessionId ?? "");
  const items = isAvailable(current) ? [current] : [];
  const hasCurrent = items.length > 0;
  for (const id of readRecentSessionIds()) {
    if (items.length >= LIST_LIMIT) break;
    const session = byId.get(id);
    if (id !== activeSessionId && isAvailable(session)) items.push(session);
  }
  return { items, hasCurrent };
}

function switchTo(target: SessionSummary): void {
  const state = useSessionStore.getState();
  // It may have been archived or deleted while the list was open.
  const session = state.sessions.find((s) => s.id === target.id);
  if (!isAvailable(session)) return;
  usePluginAppsStore.getState().closePage();
  if (session.id === state.activeSessionId) return;
  const targetCwd = session.projectCwd ?? session.cwd;
  const projects = useProjectsStore.getState();
  const project = projects.projects.find((p) => pathKey(p.path) === pathKey(targetCwd));
  if (project) projects.setActiveProject(project.id);
  state.setCwd(session.cwd);
  void state.selectSession(session.id);
}

/** Whether the modifiers that keep the list open are still down. */
function isHeld(e: KeyboardEvent | PointerEvent | MouseEvent, chord: string): boolean {
  const parsed = parseKeybindingChord(chord);
  if (!parsed) return false;
  const mac = isMacPlatform();
  if (parsed.mod && mac && !e.metaKey) return false;
  if (parsed.ctrl && mac && !e.ctrlKey) return false;
  if (!mac && (parsed.mod || parsed.ctrl) && !e.ctrlKey && !e.metaKey) return false;
  if (parsed.alt && !e.altKey) return false;
  // Shift reverses the direction, so it only holds the list when it is the sole modifier.
  if (!parsed.mod && !parsed.ctrl && !parsed.alt) return e.shiftKey;
  return true;
}

/** 1 to step forward, -1 to step back, 0 when the event is not the shortcut. */
function stepOf(e: KeyboardEvent, chord: string): 1 | -1 | 0 {
  if (matchesKeybindingEvent(e, chord)) return 1;
  const parsed = parseKeybindingChord(chord);
  if (!parsed || (!parsed.mod && !parsed.ctrl && !parsed.alt)) return 0;
  const reversed = parsed.shift
    ? chord.split("+").filter((part) => part.trim().toLowerCase() !== "shift").join("+")
    : `Shift+${chord}`;
  if (!matchesKeybindingEvent(e, reversed)) return 0;
  // Another action bound to that chord keeps it.
  const taken = Object.values(useKeybindingsStore.getState().bindings).some(
    (other) => other !== chord && matchesKeybindingEvent(e, other),
  );
  return taken ? 0 : -1;
}

export function RecentSessionSwitcher() {
  const { t } = useTranslation();
  const [cycle, setCycle] = useState<Cycle | null>(null);

  useEffect(() => {
    recordSessionView(useSessionStore.getState().activeSessionId);
    return useSessionStore.subscribe((state, previous) => {
      if (state.activeSessionId !== previous.activeSessionId) {
        recordSessionView(state.activeSessionId);
      }
    });
  }, []);

  useEffect(() => {
    // Held outside React state so that events arriving before a render see it.
    let current: (Cycle & { readonly chord: string }) | null = null;
    let timer: number | undefined;

    const update = (next: typeof current) => {
      current = next;
      setCycle(next);
    };
    const close = (commit: boolean) => {
      const ended = current;
      if (!ended) return;
      clearTimeout(timer);
      update(null);
      const target = ended.items[ended.index];
      if (commit && target) switchTo(target);
    };
    const consume = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (current) {
        if (e.key === "Escape") {
          consume(e);
          close(false);
          return;
        }
        // The release was never delivered.
        if (!isHeld(e, current.chord)) {
          close(true);
          return;
        }
        const step = stepOf(e, current.chord);
        if (step === 0) return;
        consume(e);
        const count = current.items.length;
        update({ ...current, index: (current.index + step + count) % count, visible: true });
        return;
      }

      const chord = useKeybindingsStore.getState().bindings.recentSession;
      const step = stepOf(e, chord);
      if (step === 0) return;
      if (useSettingsStore.getState().settingsOpen || document.querySelector(BLOCKING_SELECTOR)) {
        return;
      }
      consume(e);
      const { items, hasCurrent } = collectThreads();
      if (items.length <= (hasCurrent ? 1 : 0)) return;
      const first = hasCurrent ? 1 : 0;
      update({ chord, items, index: step === 1 ? first : items.length - 1, visible: false });
      timer = window.setTimeout(() => {
        if (current) update({ ...current, visible: true });
      }, LIST_DELAY_MS);
    };
    const onRelease = (e: KeyboardEvent | MouseEvent) => {
      if (current && !isHeld(e, current.chord)) close(true);
    };
    const onBlur = () => close(false);

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onRelease, true);
    window.addEventListener("mousemove", onRelease, true);
    window.addEventListener("blur", onBlur);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onRelease, true);
      window.removeEventListener("mousemove", onRelease, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  if (!cycle?.visible) return null;

  const { sessionTitles } = useSessionStore.getState();
  const { projects } = useProjectsStore.getState();

  return createPortal(
    <div
      role="dialog"
      aria-label={t("recentSessions.title")}
      className="pointer-events-none fixed inset-0 z-[60] flex items-start justify-center pt-[18vh]"
    >
      <div
        role="listbox"
        aria-label={t("recentSessions.title")}
        className="ui-pop ui-menu-surface pointer-events-auto max-h-[60vh] w-[min(360px,calc(100vw-24px))] overflow-y-auto rounded-[13px] border border-[var(--border-strong)] p-1.5"
      >
        {cycle.items.map((session, index) => {
          const selected = index === cycle.index;
          const key = pathKey(session.projectCwd ?? session.cwd);
          const project = projects.find((p) => pathKey(p.path) === key);
          return (
            <div
              key={session.id}
              role="option"
              aria-selected={selected}
              ref={selected ? (node) => node?.scrollIntoView?.({ block: "nearest" }) : undefined}
              className={cn(
                "flex h-8 items-center gap-2 rounded-[8px] px-2.5 text-[13px]",
                selected ? "bg-[var(--selected)] text-[var(--fg)]" : "text-[var(--fg-muted)]",
              )}
            >
              <StatusDot
                size="sm"
                tone={
                  session.status === "running" || session.status === "error"
                    ? session.status
                    : "idle"
                }
              />
              <span className="min-w-0 flex-1 truncate">
                {getSessionTitleText(session, sessionTitles) || t("sessionSwitcher.untitled")}
              </span>
              {project && (
                <span className="max-w-[35%] truncate text-[11.5px] text-[var(--fg-subtle)]">
                  {project.name}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
