import { create } from "zustand";

export type TopbarZone = "bar" | "menu";

/** Ordered control ids: `bar` is always in the top bar, `menu` sits behind "⋯". */
export interface TopbarLayout {
  readonly bar: readonly string[];
  readonly menu: readonly string[];
}

const DEFAULT_BAR = ["streamDetail", "openIn", "issues", "automations", "team"] as const;
const DEFAULT_MENU = ["hosting", "power", "note"] as const;

export type TopbarBuiltinId = (typeof DEFAULT_BAR)[number] | (typeof DEFAULT_MENU)[number];

export const TOPBAR_BUILTIN_IDS: readonly TopbarBuiltinId[] = [...DEFAULT_BAR, ...DEFAULT_MENU];

const PAGE_PREFIX = "page:";

export function topbarPageControlId(pageId: string): string {
  return `${PAGE_PREFIX}${pageId}`;
}

/**
 * Full layout for the given plugin pages. A control the user never placed (new in this
 * version, or from a plugin added later) goes to the end of its default zone; ids unknown
 * here stay in the lists, so a disabled plugin keeps its place. Until the user arranges the
 * bar, Issues makes room on narrower (`!wide`) windows.
 */
export function resolveTopbarLayout(
  stored: TopbarLayout | null,
  pageIds: readonly string[],
  wide: boolean,
): TopbarLayout {
  const pages = pageIds.map(topbarPageControlId);
  if (!stored && !wide) {
    return {
      bar: DEFAULT_BAR.filter((id) => id !== "issues"),
      menu: [...DEFAULT_MENU, "issues", ...pages],
    };
  }
  const menuDefaults: readonly string[] = [...DEFAULT_MENU, ...pages];
  if (!stored) return { bar: DEFAULT_BAR, menu: menuDefaults };
  const placed = new Set([...stored.bar, ...stored.menu]);
  return {
    bar: [...stored.bar, ...DEFAULT_BAR.filter((id) => !placed.has(id))],
    menu: [...stored.menu, ...menuDefaults.filter((id) => !placed.has(id))],
  };
}

/** Moves `id` to `index` of a zone, counted among that zone's `visible` controls without `id`. */
export function moveTopbarControl(
  layout: TopbarLayout,
  visible: ReadonlySet<string>,
  id: string,
  zone: TopbarZone,
  index: number,
): TopbarLayout {
  const next = {
    bar: layout.bar.filter((other) => other !== id),
    menu: layout.menu.filter((other) => other !== id),
  };
  const target = next[zone];
  const before = target.filter((other) => visible.has(other))[index];
  target.splice(before === undefined ? target.length : target.indexOf(before), 0, id);
  return next;
}

const CACHE_KEY = "mira.topbar.layout";

function parseLayout(raw: unknown): TopbarLayout | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { bar, menu } = raw as { bar?: unknown; menu?: unknown };
  const valid = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((id) => typeof id === "string");
  return valid(bar) && valid(menu) ? { bar, menu } : null;
}

/** Startup cache, so the bar does not rearrange itself once Core answers. */
function readCache(): TopbarLayout | null {
  try {
    return parseLayout(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null"));
  } catch {
    return null;
  }
}

function writeCache(layout: TopbarLayout | null): void {
  try {
    if (layout) localStorage.setItem(CACHE_KEY, JSON.stringify(layout));
    else localStorage.removeItem(CACHE_KEY);
  } catch {
    // Storage may be unavailable; Core still has the layout.
  }
}

let coreBridge: ((layout: TopbarLayout | null) => void) | null = null;

export function registerCoreTopbarBridge(
  bridge: ((layout: TopbarLayout | null) => void) | null,
): void {
  coreBridge = bridge;
}

interface TopbarState {
  /** What the user arranged; `null` = default layout. */
  readonly stored: TopbarLayout | null;
  readonly customizeOpen: boolean;
  /** User edit: applies at once and is written to Core. */
  setLayout(layout: TopbarLayout | null): void;
  /** Value coming from Core. */
  applyRemote(raw: unknown): void;
  setCustomizeOpen(open: boolean): void;
}

export const useTopbarStore = create<TopbarState>((set) => ({
  stored: readCache(),
  customizeOpen: false,
  setLayout(layout) {
    set({ stored: layout });
    writeCache(layout);
    coreBridge?.(layout);
  },
  applyRemote(raw) {
    const stored = parseLayout(raw);
    set({ stored });
    writeCache(stored);
  },
  setCustomizeOpen: (customizeOpen) => set({ customizeOpen }),
}));
