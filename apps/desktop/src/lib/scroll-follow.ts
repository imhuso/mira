/**
 * Scroll-follow math for the thread viewport (`MessageStream`).
 *
 * Pure so the follow decision can be evaluated synchronously inside the
 * `scroll` handler: iOS WKWebView suspends `requestAnimationFrame` while the
 * inertial (momentum) scroll phase runs, so an rAF-deferred decision is stale
 * exactly when the reader has just flicked the thread up.
 */

/** Distance to the newest line (px) that still counts as "pinned to bottom". */
export const NEAR_BOTTOM_THRESHOLD_PX = 96;

/** Distance (px) treated as exactly at the bottom, absorbing sub-pixel rounding. */
const AT_BOTTOM_EPSILON_PX = 4;

/** How long row measurements may keep trickling in after a content change. */
export const FOLLOW_SETTLE_MS = 200;

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
}

/**
 * Whether the viewport is close enough to the newest line to keep following it.
 * `jumpAwayUntil` suspends follow-mode while a click-driven turn jump is in
 * flight.
 */
export function resolveNearBottom(params: {
  readonly metrics: ScrollMetrics;
  readonly jumpAwayUntil?: number;
  readonly now?: number;
}): boolean {
  const { metrics, jumpAwayUntil = 0, now = Date.now() } = params;
  if (now < jumpAwayUntil) return false;
  const { scrollTop, clientHeight, scrollHeight } = metrics;
  return scrollHeight - scrollTop - clientHeight <= NEAR_BOTTOM_THRESHOLD_PX;
}

/**
 * Follow state after the viewport moved. Only the reader moving up releases it:
 * content growing under a pinned viewport also leaves it far from the bottom.
 */
export function resolveFollowOnScroll(params: {
  readonly wasFollowing: boolean;
  readonly previous: ScrollMetrics | null;
  readonly metrics: ScrollMetrics;
  /** Content is streaming or being measured, so distance alone proves nothing. */
  readonly contentSettling: boolean;
  /** A programmatic scroll animation owns the viewport. */
  readonly animating?: boolean;
  readonly jumpAwayUntil?: number;
  readonly now?: number;
}): boolean {
  const { wasFollowing, previous, metrics, contentSettling, animating = false } = params;
  const { jumpAwayUntil = 0, now = Date.now() } = params;
  if (now < jumpAwayUntil) return false;
  if (animating) return wasFollowing;
  const gap = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  if (gap <= AT_BOTTOM_EPSILON_PX) return true;
  if (previous) {
    // Content removed above the viewport moves it up without the reader's doing.
    const removed = Math.max(0, previous.scrollHeight - metrics.scrollHeight);
    if (metrics.scrollTop < previous.scrollTop - removed - 1) return false;
    // Re-reading an unmoved viewport must not re-attach a reader who just left.
    if (Math.abs(metrics.scrollTop - previous.scrollTop) <= 1) return wasFollowing;
  }
  if (gap <= NEAR_BOTTOM_THRESHOLD_PX) return true;
  return wasFollowing && contentSettling;
}

/**
 * Whether this render may keep the viewport pinned to the newest line.
 *
 * Deliberately takes the follow state observed *before* the render: judging the
 * post-render viewport would treat any render that grows the thread by more
 * than `NEAR_BOTTOM_THRESHOLD_PX` (a tall new message, a big streaming chunk)
 * as "the reader scrolled away" and silently drop follow-mode for everyone.
 */
export function resolveFollowAfterRender(params: {
  readonly wasFollowing: boolean;
  readonly jumpAwayUntil?: number;
  readonly now?: number;
}): boolean {
  const { wasFollowing, jumpAwayUntil = 0, now = Date.now() } = params;
  return wasFollowing && now >= jumpAwayUntil;
}
