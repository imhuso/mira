import {
  SIDEBAR_COLLAPSE_BELOW,
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SIDEBAR_MAIN_MIN,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  SIDEBAR_REFERENCE_VIEWPORT,
  clampSidebarRatio,
  clampSidebarWidth,
  resolveProportionalSidebarWidth,
  resolveSidebarRatio,
} from "../components/SidebarResizer.tsx";
import { LAYOUT_WIDE_MIN } from "./layout-mode.ts";
import {
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  clampInspectorWidth,
} from "../store/settings-store.ts";

/** Minimum width guaranteed for the center conversation column in 2-column mode. */
export const MAIN_MIN_WIDTH = SIDEBAR_MAIN_MIN;

/**
 * Golden ratio constant (φ ≈ 1.618). In docked 3-column mode, the center
 * conversation column maintains at least a φ : 1 (`61.8% : 38.2%`) ratio with
 * the right inspector by default; when the remaining width after the left
 * sidebar cannot fit `INSPECTOR_MIN` within that golden share, the right
 * inspector automatically floats as an overlay drawer instead of squishing main.
 */
export const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2;
export const INSPECTOR_GOLDEN_SHARE = 1 / (1 + GOLDEN_RATIO); // ≈ 0.381966

/** Minimum center column width preserved even when the user manually drags the inspector wider. */
export const INSPECTOR_DOCKED_MAIN_MIN = 480;

/**
 * Below this viewport width the right inspector never docks. It is the `wide` tier floor
 * (`LAYOUT_WIDE_MIN`): three docked columns exist only in `wide`; in
 * `medium` / `compact` the App hosts the panel in an `AdaptivePanel` drawer / sheet.
 */
export const INSPECTOR_OVERLAY_BREAKPOINT = LAYOUT_WIDE_MIN;

/** Dragging the right inspector narrower than this collapses it on release. */
export const INSPECTOR_COLLAPSE_BELOW = 240;

/** Target width when clicking the Inspector "Expand" button (clamped to effectiveMax). */
export const INSPECTOR_EXPANDED_WIDTH = 760;

/**
 * Maximum width of the main thread & composer column on ultra-wide monitors.
 * Below this width, the conversation fills 100% of `<main>` minus compact side gutters (`16px–28px`).
 */
export const THREAD_MAX_WIDTH = 1200;

/**
 * Computes the golden-ratio default docked inspector width for the available
 * non-sidebar width (`viewportWidth - sidebarWidth`).
 */
export function resolveDefaultInspectorWidth(
  viewportWidth: number,
  sidebarWidth = 0,
): number {
  const safeViewport =
    Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const contentBudget = Math.max(0, safeViewport - Math.max(0, sidebarWidth));
  return clampInspectorWidth(
    Math.min(
      INSPECTOR_DEFAULT,
      Math.floor(contentBudget * INSPECTOR_GOLDEN_SHARE),
    ),
  );
}

export interface InspectorDragPreview {
  readonly width: number;
  readonly willCollapse: boolean;
}

export interface SplitLayoutInput {
  readonly viewportWidth: number;
  readonly sidebarCollapsed: boolean;
  readonly sidebarWidth: number;
  /**
   * Optional proportional width ratio (`width / viewportWidth`). When provided,
   * the left sidebar scales synchronously with `viewportWidth` within `[SIDEBAR_MIN, effectiveSidebarMax]`.
   */
  readonly sidebarRatio?: number;
  readonly inspectorOpen: boolean;
  readonly inspectorWidth: number;
}

export interface SplitLayoutState {
  /** Whether the right inspector should render as a fixed overlay drawer instead of pushing main. */
  readonly inspectorOverlay: boolean;
  /** Maximum allowed width for the left sidebar while preserving MAIN_MIN_WIDTH. */
  readonly effectiveSidebarMax: number;
  /** Clamped rendered width for the left sidebar when expanded. */
  readonly renderedSidebarWidth: number;
  /** Maximum allowed width for the docked right inspector while preserving MAIN_MIN_WIDTH. */
  readonly effectiveInspectorMax: number;
  /** Clamped rendered width for the docked right inspector when open. */
  readonly renderedInspectorWidth: number;
  /** Target width for the Inspector expand button, or null if there is no room to expand further. */
  readonly inspectorExpandTarget: number | null;
}

/**
 * Pure 3-column split-pane layout solver (`Sidebar | Main | Inspector`).
 * Guarantees the center `<main>` column never shrinks below `MAIN_MIN_WIDTH`:
 * - When `sidebarRatio` is provided, the left sidebar scales proportionally
 *   with `viewportWidth` and clamps cleanly to `[SIDEBAR_MIN, effectiveSidebarMax]`.
 * - When the viewport cannot fit `sidebar + MAIN_MIN_WIDTH + INSPECTOR_MIN`
 *   (or is narrower than `INSPECTOR_OVERLAY_BREAKPOINT`, i.e. outside the `wide`
 *   tier), the inspector does not dock instead of crushing the conversation stream.
 * - In docked mode, both sidebars share the remaining horizontal budget cleanly
 *   and never jump when starting a drag resize.
 */
export function computeSplitLayout({
  viewportWidth,
  sidebarCollapsed,
  sidebarWidth,
  sidebarRatio,
  inspectorOpen,
  inspectorWidth,
}: SplitLayoutInput): SplitLayoutState {
  const safeViewport =
    Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;

  const desiredSidebarWidth =
    sidebarRatio !== undefined && Number.isFinite(sidebarRatio)
      ? Math.round(safeViewport * clampSidebarRatio(sidebarRatio))
      : sidebarWidth;

  const baseSidebarMax = Math.max(
    SIDEBAR_MIN,
    Math.min(SIDEBAR_MAX, safeViewport - MAIN_MIN_WIDTH),
  );
  const tentativeSidebarWidth = sidebarCollapsed
    ? 0
    : clampSidebarWidth(desiredSidebarWidth, baseSidebarMax);

  const contentBudget = Math.max(0, safeViewport - tentativeSidebarWidth);
  const goldenInspectorBudget = Math.floor(
    contentBudget * INSPECTOR_GOLDEN_SHARE,
  );

  const inspectorOverlay =
    safeViewport < INSPECTOR_OVERLAY_BREAKPOINT ||
    goldenInspectorBudget < INSPECTOR_MIN ||
    contentBudget - INSPECTOR_MIN < INSPECTOR_DOCKED_MAIN_MIN;

  const effectiveInspectorMax = inspectorOverlay
    ? Math.min(INSPECTOR_MAX, Math.round(safeViewport * 0.86))
    : Math.max(
        INSPECTOR_MIN,
        Math.min(INSPECTOR_MAX, contentBudget - INSPECTOR_DOCKED_MAIN_MIN),
      );

  const desiredInspectorWidth =
    inspectorWidth === INSPECTOR_DEFAULT
      ? resolveDefaultInspectorWidth(safeViewport, tentativeSidebarWidth)
      : inspectorWidth;

  const renderedInspectorWidth = inspectorOverlay
    ? Math.min(540, Math.round(safeViewport * 0.86))
    : clampInspectorWidth(Math.min(desiredInspectorWidth, effectiveInspectorMax));

  const dockedInspectorReserve =
    inspectorOpen && !inspectorOverlay ? renderedInspectorWidth : 0;

  const minMainReserve =
    inspectorOpen && !inspectorOverlay
      ? INSPECTOR_DOCKED_MAIN_MIN
      : MAIN_MIN_WIDTH;

  const effectiveSidebarMax = Math.max(
    SIDEBAR_MIN,
    Math.min(
      SIDEBAR_MAX,
      safeViewport - dockedInspectorReserve - minMainReserve,
    ),
  );

  const renderedSidebarWidth = clampSidebarWidth(
    desiredSidebarWidth,
    effectiveSidebarMax,
  );

  const expandCandidate = Math.min(
    INSPECTOR_EXPANDED_WIDTH,
    effectiveInspectorMax,
  );
  const inspectorExpandTarget =
    !inspectorOverlay && expandCandidate >= renderedInspectorWidth + 60
      ? expandCandidate
      : null;

  return {
    inspectorOverlay,
    effectiveSidebarMax,
    renderedSidebarWidth,
    effectiveInspectorMax,
    renderedInspectorWidth,
    inspectorExpandTarget,
  };
}

/** Hard-stop live preview width for Inspector drag so content never squishes or jumps. */
export function clampInspectorPreview(
  raw: number,
  max = INSPECTOR_MAX,
): number {
  const safeMax = Math.max(INSPECTOR_MIN, max);
  return Math.min(safeMax, Math.max(INSPECTOR_MIN, Math.round(raw)));
}

/** Pure drag preview rule for Inspector left-edge resize handle. */
export function resolveInspectorDragPreview(
  raw: number,
  max = INSPECTOR_MAX,
): InspectorDragPreview {
  return {
    width: clampInspectorPreview(raw, max),
    willCollapse: raw < INSPECTOR_COLLAPSE_BELOW,
  };
}

/** Pure release rule for Inspector drag resize: `null` means close/collapse. */
export function resolveInspectorRelease(
  raw: number,
  max = INSPECTOR_MAX,
): number | null {
  if (raw < INSPECTOR_COLLAPSE_BELOW) {
    return null;
  }
  return clampInspectorPreview(raw, max);
}

export {
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  SIDEBAR_COLLAPSE_BELOW,
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  SIDEBAR_REFERENCE_VIEWPORT,
  clampSidebarRatio,
  resolveProportionalSidebarWidth,
  resolveSidebarRatio,
};
