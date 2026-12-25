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
