/**
 * Switches between recently viewed threads. A single press of the shortcut goes to
 * the previous thread; holding its modifier steps through a short list and switches
 * only when the modifier is released.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  isMacPlatform,
  matchesKeybindingEvent,
  modKeyLabel,
  parseKeybindingChord,
} from "../lib/keybindings.ts";
import { readRecentSessionIds, recordSessionView } from "../lib/recent-sessions.ts";
import { formatNoteRelativeTime } from "../lib/session-note.ts";
import { getSessionTitleText } from "../lib/session-switcher-search.ts";
import { useAgentHubStore } from "../store/agent-hub-store.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import {
  isVisibleThreadSession,
  useSessionStore,
  type SessionSummary,
} from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { folderLabel, SessionListRow, sessionSnippet } from "./SessionListRow.tsx";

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

/** The modifiers whose release commits the choice, as named on this platform. */
function heldKeyLabel(chord: string): string {
  const parsed = parseKeybindingChord(chord);
  if (!parsed) return "";
  const mac = isMacPlatform();
  const keys: string[] = [];
  if (parsed.mod) keys.push(modKeyLabel(mac));
  if (parsed.ctrl && (mac || !parsed.mod)) keys.push(mac ? "⌃" : "Ctrl");
  if (parsed.alt) keys.push(mac ? "⌥" : "Alt");
  if (keys.length === 0) keys.push(mac ? "⇧" : "Shift");
  return keys.join(mac ? "" : "+");
}

/**
 * 1 to step forward, -1 to step back, 0 when the event is not the shortcut.
 * While the list is open the reverse chord belongs to it, whatever else is bound to it.
 */
function stepOf(e: KeyboardEvent, chord: string, open: boolean): 1 | -1 | 0 {
  if (matchesKeybindingEvent(e, chord)) return 1;
  const parsed = parseKeybindingChord(chord);
  if (!parsed || (!parsed.mod && !parsed.ctrl && !parsed.alt)) return 0;
  const reversed = parsed.shift
    ? chord.split("+").filter((part) => part.trim().toLowerCase() !== "shift").join("+")
    : `Shift+${chord}`;
  if (!matchesKeybindingEvent(e, reversed)) return 0;
  if (open) return -1;
  // Another action bound to that chord keeps it.
  const taken = Object.values(useKeybindingsStore.getState().bindings).some(
    (other) => other !== chord && matchesKeybindingEvent(e, other),
  );
  return taken ? 0 : -1;
}

export function RecentSessionSwitcher() {
  const { t, i18n } = useTranslation();
  const [cycle, setCycle] = useState<(Cycle & { readonly chord: string }) | null>(null);
  const teamModeBySession = useAgentHubStore((s) => s.teamModeBySession);
  const pointer = useRef<{
    select: (index: number) => void;
    commit: (index: number) => void;
    cancel: () => void;
  } | null>(null);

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
    const select = (index: number) => {
      if (current && current.index !== index) update({ ...current, index });
    };
    pointer.current = {
      select,
      commit: (index) => {
        select(index);
        close(true);
      },
      cancel: () => close(false),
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
        const step =
          e.key === "ArrowDown"
            ? 1
            : e.key === "ArrowUp"
              ? -1
              : stepOf(e, current.chord, true);
        if (step === 0) return;
        consume(e);
        const count = current.items.length;
        update({ ...current, index: (current.index + step + count) % count, visible: true });
        return;
      }

      const chord = useKeybindingsStore.getState().bindings.recentSession;
      const step = stepOf(e, chord, false);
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

  const { sessionTitles, activeSessionId } = useSessionStore.getState();
  const { projects } = useProjectsStore.getState();

  return createPortal(
    <div
      role="dialog"
      aria-label={t("recentSessions.title")}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) pointer.current?.cancel();
      }}
      className="ui-backdrop fixed inset-0 z-[60] flex items-start justify-center pt-[14vh]"
    >
      <div className="ui-pop ui-menu-surface w-[min(560px,calc(100vw-24px))] overflow-hidden rounded-[13px] border border-[var(--border-strong)]">
        <div className="border-b border-[var(--border)] px-4 py-2 text-[12px] font-medium text-[var(--fg-subtle)]">
          {t("recentSessions.title")}
        </div>
        <div
          role="listbox"
          aria-label={t("recentSessions.title")}
          className="max-h-[60vh] overflow-y-auto p-1.5"
        >
          {cycle.items.map((session, index) => {
            const selected = index === cycle.index;
            const cwd = session.projectCwd ?? session.cwd;
            const key = pathKey(cwd);
            const project = projects.find((p) => pathKey(p.path) === key);
            const liveTeam = teamModeBySession[session.id];
            return (
              <SessionListRow
                key={session.id}
                ref={selected ? (node) => node?.scrollIntoView?.({ block: "nearest" }) : undefined}
                // Moving, not entering: a resting pointer must not take the selection.
                onMouseMove={() => pointer.current?.select(index)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pointer.current?.commit(index)}
                // With Control held, macOS reports a click as a context menu.
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (e.ctrlKey) pointer.current?.commit(index);
                }}
                title={
                  getSessionTitleText(session, sessionTitles) || t("sessionSwitcher.untitled")
                }
                selected={selected}
                active={session.id === activeSessionId}
                teamMode={liveTeam ? liveTeam.mode === "on" : Boolean(session.teamMode)}
                status={
                  session.status === "running" || session.status === "error"
                    ? session.status
                    : undefined
                }
                projectName={project?.name ?? folderLabel(cwd)}
                meta={
                  <span>
                    {formatNoteRelativeTime(
                      session.lastActiveAt ?? session.createdAt,
                      i18n.language,
                    )}
                  </span>
                }
                subtitle={sessionSnippet(session, t("sessionSwitcher.recapPrefix"))}
              />
            );
          })}
        </div>
        <div className="border-t border-[var(--border)] px-4 py-2 text-[11.5px] text-[var(--fg-subtle)]">
          {t("recentSessions.hint", { key: heldKeyLabel(cycle.chord) })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
