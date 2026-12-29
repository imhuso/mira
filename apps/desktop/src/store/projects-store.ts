import { create } from "zustand";

export type ProjectSortOrder = "manual" | "recent" | "name";

export interface Project {
  id: string;
  path: string;
  name: string;
  collapsed: boolean;
  pinned?: boolean;
  addedAt: number;
  /** Last time the project became active; orders the project switcher. */
  openedAt: number;
}

const STORAGE_KEY = "mira.projects.v1";

export interface RemoteWorkspaceEntry {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly addedAt: number;
  readonly pinned?: boolean;
}

export interface WorkspaceRemoveOptions {
  readonly abortRunning?: boolean;
  readonly purgeSessions?: boolean;
  readonly removeWorktrees?: boolean;
  readonly removeSchedules?: boolean;
}

export interface CoreWorkspaceBridge {
  readonly onAdd: (project: Project) => void;
  readonly onRemove: (
    path: string,
    options?: WorkspaceRemoveOptions,
  ) => void | Promise<void>;
  readonly onRename: (path: string, name: string) => void;
  readonly onPin?: (path: string, pinned: boolean) => void;
}

let coreWorkspaceBridge: CoreWorkspaceBridge | null = null;

export function registerCoreWorkspaceBridge(
  bridge: CoreWorkspaceBridge | null,
): void {
  coreWorkspaceBridge = bridge;
}

interface PersistedProjects {
  projects: Project[];
  activeProjectId: string | null;
  sortOrder?: ProjectSortOrder;
  syncedPaths?: string[];
  dismissedPaths?: string[];
}

/** Drive letter or UNC prefix. Only these paths treat `\` as a separator: POSIX allows it in names. */
const WINDOWS_PATH = /^(?:[A-Za-z]:(?:[\\/]|$)|[\\/]{2}[^\\/])/;

function pathSegments(path: string): string[] {
  return path.split(WINDOWS_PATH.test(path) ? /[\\/]+/ : /\/+/).filter(Boolean);
}

export function normalizePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (/^\/+$/.test(trimmed)) {
    return "/";
  }
  if (!WINDOWS_PATH.test(trimmed)) {
    return trimmed.replace(/\/+$/, "");
  }
  const stripped = trimmed.replace(/[\\/]+$/, "");
  // A drive root keeps its separator: `F:` alone means "current directory on F".
  return /^[A-Za-z]:$/.test(stripped) ? trimmed.slice(0, 3) : stripped;
}

/** Comparison key for a path. Never store it as a project path: the drive letter is upper-cased. */
export function pathKey(raw: string): string {
  return normalizePath(raw).replace(/^[a-z](?=:(?:[\\/]|$))/, (drive) => drive.toUpperCase());
}

/** A name that is just the path (older desktop builds, POSIX Core) is not a user-chosen name. */
function resolveProjectName(name: string | undefined, path: string): string {
  const trimmed = name?.trim();
  return !trimmed || pathKey(trimmed) === pathKey(path) ? defaultProjectName(path) : trimmed;
}

export function defaultProjectName(path: string): string {
  const normalized = normalizePath(path);
  if (!normalized || normalized === ".") {
    return "workspace";
  }
  if (normalized === "/" || /^[A-Za-z]:[\\/]?$/.test(normalized)) {
    return normalized;
  }
  return pathSegments(normalized).at(-1) ?? normalized;
}

/**
 * Formats a workspace path with `~` home shorthand and smart middle-ellipsis
 * (`~/Workspace/…/acme/demo`) so the trailing parent + project segments
 * always remain legible inside compact popups and menus.
 */
export function formatCompactPath(rawPath: string, maxLen = 36): string {
  const normalized = normalizePath(rawPath);
  if (!normalized) {
    return "";
  }
  const short = normalized.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
  if (short.length <= maxLen) {
    return short;
  }
  const segments = pathSegments(short);
  if (segments.length <= 2) {
    return short;
  }
  const windows = WINDOWS_PATH.test(short);
  const sep = windows && short.includes("\\") ? "\\" : "/";
  const prefix = windows ? /^[\\/]*/.exec(short)![0] : short.startsWith("/") ? "/" : "";
  const head = `${prefix}${segments[0]}`;
  const last = segments[segments.length - 1];
  const candidate = `${head}${sep}…${sep}${segments[segments.length - 2]}${sep}${last}`;
  if (candidate.length <= maxLen + 4) {
    return candidate;
  }
  return `${head}${sep}…${sep}${last}`;
}

/**
 * Formats only the parent directory of `rawPath` (omitting the trailing folder
 * name itself) so project switchers never repeat the project name twice.
 */
export function formatParentPath(rawPath: string, maxLen = 26): string {
  const normalized = normalizePath(rawPath);
  if (!normalized || normalized === "." || normalized === "/") {
    return "";
  }
  const windows = WINDOWS_PATH.test(normalized);
  if (windows && pathSegments(normalized).length <= 1) {
    return "";
  }
  const idx = windows
    ? Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"))
    : normalized.lastIndexOf("/");
  if (idx <= 0) {
    return normalized.startsWith("/") ? "/" : "";
  }
  const parent = normalized.slice(0, idx);
  return formatCompactPath(
    /^[A-Za-z]:$/.test(parent) ? normalized.slice(0, idx + 1) : parent,
    maxLen,
  );
}

/**
 * Hints for projects sharing a visible name: the shortest trailing run of parent
 * folders that no other same-named project has.
 */
export function computeProjectDisambiguators(
  projects: readonly Pick<Project, "id" | "name" | "path">[],
): ReadonlyMap<string, string> {
  const groups = new Map<string, { id: string; key: string; parts: string[]; sep: string }[]>();
  for (const p of projects) {
    const name = p.name.trim().toLowerCase();
    const key = pathKey(p.path);
    const short = key.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
    const sep = WINDOWS_PATH.test(short) && short.includes("\\") ? "\\" : "/";
    const member = { id: p.id, key, parts: pathSegments(short), sep };
    const group = groups.get(name);
    if (group) group.push(member);
    else groups.set(name, [member]);
  }
  const result = new Map<string, string>();
  for (const group of groups.values()) {
    for (const { id, key, parts, sep } of group) {
      const others = group.filter((other) => other.key !== key);
      if (others.length === 0) continue;
      const parents = parts.slice(0, -1);
      const otherParents = others.map((other) => other.parts.slice(0, -1));
      let hint = "";
      for (let depth = 1; depth <= parents.length && !hint; depth++) {
        const tail = parents.slice(-depth).join("/");
        if (otherParents.every((op) => op.slice(-depth).join("/") !== tail)) {
          hint = parents.slice(-depth).join(sep);
        }
      }
      if (!hint) {
        // Same parents (user-named projects) can only differ by folder name.
        const full = parents.join("/");
        hint = otherParents.some((op) => op.join("/") === full)
          ? (parts.at(-1) ?? "/")
          : parents.join(sep) || "/";
      }
      result.set(id, hint);
    }
  }
  return result;
}

let projectIdCounter = 0;
function nextProjectId(): string {
  return `proj-${Date.now()}-${++projectIdCounter}`;
}

function touchOpened(projects: Project[], id: string): Project[] {
  const now = Date.now();
  return projects.map((p) => (p.id === id ? { ...p, openedAt: now } : p));
}

/**
 * Resolves the target project for starting a new session or recovering `activeProjectId`:
 * 1. Returns the currently active project if `activeProjectId` matches an existing project.
 * 2. Otherwise returns the most recently used project (`openedAt`, breaking ties by `addedAt`).
 * 3. Returns `null` when no project has been added yet.
 */
export function resolvePreferredProject(
  projects: readonly Project[],
  activeProjectId: string | null,
): Project | null {
  if (projects.length === 0) {
    return null;
  }
  if (activeProjectId !== null) {
    const active = projects.find((p) => p.id === activeProjectId);
    if (active) {
      return active;
    }
  }
  let best = projects[0]!;
  for (let i = 1; i < projects.length; i++) {
    const candidate = projects[i]!;
    if (
      candidate.openedAt > best.openedAt ||
      (candidate.openedAt === best.openedAt && candidate.addedAt > best.addedAt)
    ) {
      best = candidate;
    }
  }
  return best;
}

const nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function sortProjects(
  projects: readonly Project[],
  sortOrder: ProjectSortOrder,
  activityByPath?: ReadonlyMap<string, number>,
): Project[] {
  const sortGroup = (group: Project[]): Project[] => {
    if (sortOrder === "manual") {
      return group;
    }
    if (sortOrder === "name") {
      return group.sort((a, b) => {
        const cmp = nameCollator.compare(a.name, b.name);
        return cmp !== 0 ? cmp : nameCollator.compare(a.path, b.path);
      });
    }
    // "recent": latest of openedAt, newest session timestamp in project, or addedAt
    return group.sort((a, b) => {
      const keyA = pathKey(a.path) || ".";
      const keyB = pathKey(b.path) || ".";
      const actA = Math.max(
        a.openedAt,
        activityByPath?.get(keyA) ?? 0,
        a.addedAt,
      );
      const actB = Math.max(
        b.openedAt,
        activityByPath?.get(keyB) ?? 0,
        b.addedAt,
      );
      if (actB !== actA) {
        return actB - actA;
      }
      return nameCollator.compare(a.name, b.name);
    });
  };

  const pinned = projects.filter((p) => Boolean(p.pinned));
  const unpinned = projects.filter((p) => !p.pinned);
  return [...sortGroup(pinned), ...sortGroup(unpinned)];
}

/**
 * Resolves the insertion slot `0..itemMidpoints.length` for a vertical pointer drag.
 */
export function resolveProjectDropIndex(
  clientY: number,
  itemMidpoints: readonly number[],
): number {
  for (let i = 0; i < itemMidpoints.length; i++) {
    if (clientY < itemMidpoints[i]!) {
      return i;
    }
  }
  return itemMidpoints.length;
}

/**
 * Produces a new ID array when dropping `draggedId` at insertion slot `dropSlotIndex` (`0..length`).
 */
export function applyProjectDropOrder(
  orderedIds: readonly string[],
  draggedId: string,
  dropSlotIndex: number,
): string[] {
  const fromIndex = orderedIds.indexOf(draggedId);
  if (fromIndex === -1 || orderedIds.length <= 1) {
    return [...orderedIds];
  }
  const clampedSlot = Math.max(0, Math.min(orderedIds.length, dropSlotIndex));
  const targetIndex =
    clampedSlot > fromIndex ? clampedSlot - 1 : clampedSlot;
  if (targetIndex === fromIndex) {
    return [...orderedIds];
  }
  const next = orderedIds.filter((_, idx) => idx !== fromIndex);
  next.splice(targetIndex, 0, draggedId);
  return next;
}

function isValidSortOrder(value: unknown): value is ProjectSortOrder {
  return value === "manual" || value === "recent" || value === "name";
}

type StoredProject = Omit<Project, "openedAt"> & { openedAt?: number };

function isValidProject(value: unknown): value is StoredProject {
  if (!value || typeof value !== "object") {
    return false;
  }
  const p = value as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    typeof p.path === "string" &&
    typeof p.name === "string" &&
    typeof p.collapsed === "boolean" &&
    (p.pinned === undefined || typeof p.pinned === "boolean") &&
    typeof p.addedAt === "number" &&
    (p.openedAt === undefined || typeof p.openedAt === "number")
  );
}

function loadPersistedProjects(): Required<PersistedProjects> {
  if (typeof window === "undefined" || !window.localStorage) {
    return {
      projects: [],
      activeProjectId: null,
      sortOrder: "manual",
      syncedPaths: [],
      dismissedPaths: [],
    };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        projects: [],
        activeProjectId: null,
        sortOrder: "manual",
        syncedPaths: [],
        dismissedPaths: [],
      };
    }
    const parsed = JSON.parse(raw) as {
      projects?: unknown;
      activeProjectId?: unknown;
      sortOrder?: unknown;
      syncedPaths?: unknown;
      dismissedPaths?: unknown;
    };
    const projects: Project[] = Array.isArray(parsed.projects)
      ? dedupeByPathKey(
          parsed.projects.filter(isValidProject).map((p) => {
            const path = normalizePath(p.path) || ".";
            return {
              ...p,
              path,
              name: resolveProjectName(p.name, path),
              openedAt: p.openedAt ?? p.addedAt,
            };
          }),
        )
      : [];
    const projectPathSet = new Set(
      projects.map((p) => pathKey(p.path) || "."),
    );
    const syncedPaths = Array.isArray(parsed.syncedPaths)
      ? parsed.syncedPaths
          .filter((x): x is string => typeof x === "string")
          .map((x) => pathKey(x) || ".")
          .filter((x) => projectPathSet.has(x))
      : [];
    const dismissedPaths = Array.isArray(parsed.dismissedPaths)
      ? [
          ...new Set(
            parsed.dismissedPaths
              .filter((x): x is string => typeof x === "string")
              .map((x) => pathKey(x) || ".")
              .filter((x) => !projectPathSet.has(x)),
          ),
        ]
      : [];
    const activeProjectId =
      resolvePreferredProject(
        projects,
        typeof parsed.activeProjectId === "string"
          ? parsed.activeProjectId
          : null,
      )?.id ?? null;
    const sortOrder = isValidSortOrder(parsed.sortOrder)
      ? parsed.sortOrder
      : "manual";
    return { projects, activeProjectId, sortOrder, syncedPaths, dismissedPaths };
  } catch {
    return {
      projects: [],
      activeProjectId: null,
      sortOrder: "manual",
      syncedPaths: [],
      dismissedPaths: [],
    };
  }
}

/** Collapses `f:\x` / `F:\x` records, keeping the one the user customised. */
function dedupeByPathKey(projects: readonly Project[]): Project[] {
  const byKey = new Map<string, Project>();
  const customised = (p: Project) => Boolean(p.pinned) || p.name !== defaultProjectName(p.path);
  for (const p of projects) {
    const key = pathKey(p.path) || ".";
    const kept = byKey.get(key);
    if (!kept || (!customised(kept) && customised(p))) byKey.set(key, p);
  }
  return [...byKey.values()];
}

function pruneSyncedPaths(
  projects: readonly Project[],
  syncedPaths: readonly string[],
): string[] {
  const valid = new Set(projects.map((p) => pathKey(p.path) || "."));
  return [...new Set(syncedPaths.filter((p) => valid.has(p)))];
}

function pruneDismissedPaths(
  projects: readonly Project[],
  dismissedPaths: readonly string[],
): string[] {
  const active = new Set(projects.map((p) => pathKey(p.path) || "."));
  return [...new Set(dismissedPaths.filter((p) => !active.has(p)))];
}

function savePersistedProjects(
  data: Omit<Required<PersistedProjects>, "syncedPaths" | "dismissedPaths"> & {
    syncedPaths?: readonly string[];
    dismissedPaths?: readonly string[];
  },
): void {
  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }
  try {
    const cleanSynced = pruneSyncedPaths(
      data.projects,
      data.syncedPaths ?? [],
    );
    const rawDismissed =
      data.dismissedPaths ?? useProjectsStore.getState().dismissedPaths;
    const cleanDismissed = pruneDismissedPaths(data.projects, rawDismissed);
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        projects: data.projects,
        activeProjectId: data.activeProjectId,
        sortOrder: data.sortOrder,
        syncedPaths: cleanSynced,
        dismissedPaths: cleanDismissed,
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function reorderProjectsByIds(
  projects: readonly Project[],
  orderedIds: readonly string[],
): Project[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const result: Project[] = [];
  for (const id of orderedIds) {
    if (seen.has(id)) continue;
    const item = byId.get(id);
    if (item) {
      seen.add(id);
      result.push(item);
    }
  }
  for (const p of projects) {
    if (!seen.has(p.id)) {
      result.push(p);
    }
  }
  return result;
}

let coreSortOrderBridge: ((sortOrder: ProjectSortOrder) => void) | null = null;

export function registerCoreProjectSortOrderBridge(
  bridge: ((sortOrder: ProjectSortOrder) => void) | null,
): void {
  coreSortOrderBridge = bridge;
}

export interface ProjectsStoreState {
  projects: Project[];
  activeProjectId: string | null;
  sortOrder: ProjectSortOrder;
  syncedPaths: string[];
  dismissedPaths: string[];

  addProject: (path: string, name?: string) => Project;
  removeProject: (
    id: string,
    options?: WorkspaceRemoveOptions,
  ) => Promise<void>;
  renameProject: (id: string, name: string) => void;
  toggleProjectPinned: (id: string) => void;
  setProjectPinned: (id: string, pinned: boolean) => void;
  toggleProjectCollapsed: (id: string) => void;
  setProjectCollapsed: (id: string, collapsed: boolean) => void;
  setAllProjectsCollapsed: (collapsed: boolean) => void;
  setActiveProject: (id: string | null) => void;
  setSortOrder: (sortOrder: ProjectSortOrder) => void;
  applyRemoteSortOrder: (sortOrder: ProjectSortOrder) => void;
  reorderProjects: (orderedIds: readonly string[]) => void;
  moveProjectByOffset: (
    id: string,
    delta: -1 | 1,
    visibleOrderIds?: readonly string[],
  ) => void;
  ensureProjectsFromSessions: (cwds: readonly string[]) => void;
  markProjectSynced: (path: string) => void;
  syncFromCoreWorkspaces: (
    remote: readonly RemoteWorkspaceEntry[],
  ) => Project[];
}

const initial = loadPersistedProjects();

export const useProjectsStore = create<ProjectsStoreState>((set, get) => ({
  projects: initial.projects,
  activeProjectId: initial.activeProjectId,
  sortOrder: initial.sortOrder,
  syncedPaths: initial.syncedPaths,
  dismissedPaths: initial.dismissedPaths,

  addProject(rawPath, rawName) {
    const normalized = normalizePath(rawPath) || ".";
    const current = get();
    const validSynced = pruneSyncedPaths(current.projects, current.syncedPaths);
    const key = pathKey(normalized);
    const existing = current.projects.find((p) => pathKey(p.path) === key);
    if (existing) {
      const nextProjects = touchOpened(current.projects, existing.id);
      savePersistedProjects({
        projects: nextProjects,
        activeProjectId: existing.id,
        sortOrder: current.sortOrder,
        syncedPaths: validSynced,
      });
      set({
        projects: nextProjects,
        activeProjectId: existing.id,
        syncedPaths: validSynced,
      });
      if (!validSynced.includes(key)) {
        coreWorkspaceBridge?.onAdd(existing);
      }
      return existing;
    }

    const created: Project = {
      id: nextProjectId(),
      path: normalized,
      name: resolveProjectName(rawName, normalized),
      collapsed: false,
      addedAt: Date.now(),
      openedAt: Date.now(),
    };
    const nextProjects = [created, ...current.projects];
    const nextDismissed = current.dismissedPaths.filter((p) => p !== key);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: created.id,
      sortOrder: current.sortOrder,
      syncedPaths: validSynced,
      dismissedPaths: nextDismissed,
    });
    set({
      projects: nextProjects,
      activeProjectId: created.id,
      syncedPaths: validSynced,
      dismissedPaths: nextDismissed,
    });
    coreWorkspaceBridge?.onAdd(created);
    return created;
  },

  async removeProject(id, options) {
    const current = get();
    const removed = current.projects.find((p) => p.id === id);
    if (!removed) {
      return;
    }
    const removedNorm = pathKey(removed.path) || ".";
    const nextProjects = current.projects.filter((p) => p.id !== id);
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    const nextDismissed = pruneDismissedPaths(nextProjects, [
      ...current.dismissedPaths,
      removedNorm,
    ]);
    const nextActiveId =
      current.activeProjectId === id
        ? (resolvePreferredProject(nextProjects, null)?.id ?? null)
        : current.activeProjectId;
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: nextActiveId,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
      dismissedPaths: nextDismissed,
    });
    set({
      projects: nextProjects,
      activeProjectId: nextActiveId,
      syncedPaths: nextSynced,
      dismissedPaths: nextDismissed,
    });
    try {
      await coreWorkspaceBridge?.onRemove(removed.path, options);
    } catch (err) {
      // Core still has the project (and the next sync would bring it back): list it again.
      const latest = get();
      if (!latest.projects.some((p) => pathKey(p.path) === pathKey(removed.path))) {
        const index = current.projects.indexOf(removed);
        const restored = {
          projects: [
            ...latest.projects.slice(0, index),
            removed,
            ...latest.projects.slice(index),
          ],
          activeProjectId:
            latest.activeProjectId === nextActiveId
              ? current.activeProjectId
              : latest.activeProjectId,
          syncedPaths: current.syncedPaths.includes(removedNorm)
            ? [...latest.syncedPaths, removedNorm]
            : latest.syncedPaths,
          dismissedPaths: latest.dismissedPaths.filter((p) => p !== removedNorm),
        };
        savePersistedProjects({ ...restored, sortOrder: latest.sortOrder });
        set(restored);
      }
      throw err;
    }
  },

  renameProject(id, rawName) {
    const trimmed = rawName.trim();
    if (!trimmed) {
      return;
    }
    const current = get();
    let targetPath: string | null = null;
    const nextProjects = current.projects.map((p) => {
      if (p.id !== id || p.name === trimmed) {
        return p;
      }
      targetPath = p.path;
      return { ...p, name: trimmed };
    });
    if (!targetPath) {
      return;
    }
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: current.activeProjectId,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
    });
    set({ projects: nextProjects, syncedPaths: nextSynced });
    coreWorkspaceBridge?.onRename(targetPath, trimmed);
  },

  toggleProjectPinned(id) {
    const target = get().projects.find((p) => p.id === id);
    if (!target) {
      return;
    }
    get().setProjectPinned(id, !target.pinned);
  },

  setProjectPinned(id, pinned) {
    const current = get();
    let targetPath: string | null = null;
    const nextProjects = current.projects.map((p) => {
      if (p.id !== id || Boolean(p.pinned) === pinned) {
        return p;
      }
      targetPath = p.path;
      return pinned ? { ...p, pinned: true } : { ...p, pinned: undefined };
    });
    if (!targetPath) {
      return;
    }
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: current.activeProjectId,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
    });
    set({ projects: nextProjects, syncedPaths: nextSynced });
    coreWorkspaceBridge?.onPin?.(targetPath, pinned);
  },

  toggleProjectCollapsed(id) {
    const target = get().projects.find((p) => p.id === id);
    if (!target) {
      return;
    }
    get().setProjectCollapsed(id, !target.collapsed);
  },

  setProjectCollapsed(id, collapsed) {
    const current = get();
    let changed = false;
    const nextProjects = current.projects.map((p) => {
      if (p.id !== id || p.collapsed === collapsed) {
        return p;
      }
      changed = true;
      return { ...p, collapsed };
    });
    if (!changed) {
      return;
    }
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: current.activeProjectId,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
    });
    set({ projects: nextProjects, syncedPaths: nextSynced });
  },

  setAllProjectsCollapsed(collapsed) {
    const current = get();
    if (current.projects.every((p) => p.collapsed === collapsed)) {
      return;
    }
    const nextProjects = current.projects.map((p) =>
      p.collapsed === collapsed ? p : { ...p, collapsed },
    );
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: current.activeProjectId,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
    });
    set({ projects: nextProjects, syncedPaths: nextSynced });
  },

  setActiveProject(id) {
    const current = get();
    const target =
      id === null ? null : (current.projects.find((p) => p.id === id) ?? null);
    if (id !== null && !target) {
      return;
    }
    if (current.activeProjectId === id) {
      if (!target || Date.now() - target.openedAt < 1_000) {
        return;
      }
    }
    const nextProjects =
      id === null ? current.projects : touchOpened(current.projects, id);
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: id,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
    });
    set({
      projects: nextProjects,
      activeProjectId: id,
      syncedPaths: nextSynced,
    });
  },

  setSortOrder(sortOrder) {
    const current = get();
    if (current.sortOrder === sortOrder) {
      return;
    }
    const nextSynced = pruneSyncedPaths(current.projects, current.syncedPaths);
    savePersistedProjects({
      projects: current.projects,
      activeProjectId: current.activeProjectId,
      sortOrder,
      syncedPaths: nextSynced,
    });
    set({ sortOrder, syncedPaths: nextSynced });
    coreSortOrderBridge?.(sortOrder);
  },

  applyRemoteSortOrder(sortOrder) {
    const current = get();
    if (current.sortOrder === sortOrder || !isValidSortOrder(sortOrder)) {
      return;
    }
    const nextSynced = pruneSyncedPaths(current.projects, current.syncedPaths);
    savePersistedProjects({
      projects: current.projects,
      activeProjectId: current.activeProjectId,
      sortOrder,
      syncedPaths: nextSynced,
    });
    set({ sortOrder, syncedPaths: nextSynced });
  },

  reorderProjects(orderedIds) {
    const current = get();
    if (current.projects.length <= 1) {
      return;
    }
    const nextProjects = reorderProjectsByIds(current.projects, orderedIds);
    const sameOrder = nextProjects.every(
      (p, idx) => p.id === current.projects[idx]?.id,
    );
    if (sameOrder && current.sortOrder === "manual") {
      return;
    }
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: current.activeProjectId,
      sortOrder: "manual",
      syncedPaths: nextSynced,
    });
    set({
      projects: nextProjects,
      sortOrder: "manual",
      syncedPaths: nextSynced,
    });
  },

  moveProjectByOffset(id, delta, visibleOrderIds) {
    const current = get();
    if (current.projects.length <= 1) {
      return;
    }
    const baseIds =
      visibleOrderIds && visibleOrderIds.length > 0
        ? [...visibleOrderIds]
        : current.projects.map((p) => p.id);
    const idx = baseIds.indexOf(id);
    const targetIdx = idx + delta;
    if (idx === -1 || targetIdx < 0 || targetIdx >= baseIds.length) {
      return;
    }
    const swapped = [...baseIds];
    const [moved] = swapped.splice(idx, 1);
    swapped.splice(targetIdx, 0, moved!);
    const nextProjects = reorderProjectsByIds(current.projects, swapped);
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: current.activeProjectId,
      sortOrder: "manual",
      syncedPaths: nextSynced,
    });
    set({
      projects: nextProjects,
      sortOrder: "manual",
      syncedPaths: nextSynced,
    });
  },

  ensureProjectsFromSessions(cwds) {
    const current = get();
    const seen = new Set(current.projects.map((p) => pathKey(p.path)));
    const dismissed = new Set(current.dismissedPaths);
    const additions: Project[] = [];

    for (const rawCwd of cwds) {
      const normalized = normalizePath(rawCwd);
      const key = pathKey(rawCwd);
      if (!normalized || seen.has(key) || dismissed.has(key)) {
        continue;
      }
      seen.add(key);
      additions.push({
        id: nextProjectId(),
        path: normalized,
        name: defaultProjectName(normalized),
        collapsed: false,
        addedAt: Date.now(),
        // Auto-registered from Core sessions, never opened by the user here.
        openedAt: 0,
      });
    }

    if (additions.length === 0) {
      return;
    }

    const nextProjects = [...current.projects, ...additions];
    const nextSynced = pruneSyncedPaths(nextProjects, current.syncedPaths);
    const nextActiveId =
      resolvePreferredProject(nextProjects, current.activeProjectId)?.id ??
      null;
    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: nextActiveId,
      sortOrder: current.sortOrder,
      syncedPaths: nextSynced,
    });
    set({
      projects: nextProjects,
      activeProjectId: nextActiveId,
      syncedPaths: nextSynced,
    });
    for (const added of additions) {
      coreWorkspaceBridge?.onAdd(added);
    }
  },

  markProjectSynced(rawPath) {
    const norm = pathKey(rawPath) || ".";
    const current = get();
    if (!current.projects.some((p) => (pathKey(p.path) || ".") === norm)) {
      return;
    }
    const validSynced = pruneSyncedPaths(current.projects, [
      ...current.syncedPaths,
      norm,
    ]);
    if (validSynced.length === current.syncedPaths.length && current.syncedPaths.includes(norm)) {
      return;
    }
    savePersistedProjects({
      projects: current.projects,
      activeProjectId: current.activeProjectId,
      sortOrder: current.sortOrder,
      syncedPaths: validSynced,
    });
    set({ syncedPaths: validSynced });
  },

  syncFromCoreWorkspaces(remote) {
    const current = get();
    const prevSynced = new Set(
      pruneSyncedPaths(current.projects, current.syncedPaths),
    );
    const remoteByPath = new Map<string, RemoteWorkspaceEntry>();
    for (const entry of remote) {
      const norm = pathKey(entry.path) || ".";
      remoteByPath.set(norm, entry);
    }

    const matchedRemote = new Set<string>();
    const missingInCore: Project[] = [];
    const keptLocal: Project[] = [];
    const nextSynced = new Set<string>();

    for (const p of current.projects) {
      const norm = pathKey(p.path) || ".";
      const rw = remoteByPath.get(norm);
      if (rw) {
        matchedRemote.add(norm);
        nextSynced.add(norm);
        const nextName = rw.name ? resolveProjectName(rw.name, p.path) : p.name;
        const nextPinned = Boolean(rw.pinned);
        const changed =
          nextName !== p.name || nextPinned !== Boolean(p.pinned);
        keptLocal.push(
          changed
            ? {
                ...p,
                name: nextName,
                ...(nextPinned ? { pinned: true } : { pinned: undefined }),
              }
            : p,
        );
      } else if (!prevSynced.has(norm)) {
        // Local project not yet pushed to Core (e.g. pre-existing localStorage entry or offline add)
        keptLocal.push(p);
        missingInCore.push(p);
      }
      // If prevSynced.has(norm) && !rw: removed via CLI (`mira workspace remove`) -> drop it!
    }

    const brandNewFromCore: Project[] = [];
    // Sort newly discovered remote workspaces newest-first so prepending matches addProject order
    const unseenRemote = remote.filter(
      (rw) => !matchedRemote.has(pathKey(rw.path) || "."),
    );
    unseenRemote.sort((a, b) => b.addedAt - a.addedAt);
    for (const rw of unseenRemote) {
      const norm = pathKey(rw.path) || ".";
      if (matchedRemote.has(norm)) continue;
      matchedRemote.add(norm);
      nextSynced.add(norm);
      const path = normalizePath(rw.path) || ".";
      brandNewFromCore.push({
        id: nextProjectId(),
        path,
        name: resolveProjectName(rw.name, path),
        collapsed: false,
        ...(rw.pinned ? { pinned: true } : {}),
        addedAt: rw.addedAt || Date.now(),
        openedAt: 0,
      });
    }

    const nextProjects = [...brandNewFromCore, ...keptLocal];
    const nextActiveId =
      resolvePreferredProject(nextProjects, current.activeProjectId)?.id ??
      null;
    const cleanSynced = pruneSyncedPaths(nextProjects, [...nextSynced]);
    const nextDismissed = pruneDismissedPaths(nextProjects, [
      ...current.dismissedPaths.filter((p) => !remoteByPath.has(p)),
      ...current.projects
        .map((p) => pathKey(p.path) || ".")
        .filter((norm) => prevSynced.has(norm) && !remoteByPath.has(norm)),
    ]);

    savePersistedProjects({
      projects: nextProjects,
      activeProjectId: nextActiveId,
      sortOrder: current.sortOrder,
      syncedPaths: cleanSynced,
      dismissedPaths: nextDismissed,
    });
    set({
      projects: nextProjects,
      activeProjectId: nextActiveId,
      syncedPaths: cleanSynced,
      dismissedPaths: nextDismissed,
    });
    return missingInCore;
  },
}));
