/**
 * In-page half of the post-action settle wait. `arm` runs just before the input so
 * that changes made synchronously by it are seen; `wait` resolves once the page is
 * quiet. Everything is timer based, so a page that never paints still settles.
 */

/** Longest page timer that is treated as part of the action. */
const TRACKED_TIMER_MS = 500;
/** Quiet time when the page gave no timer to go by. */
const QUIET_MS = 64;
/** Quiet time once every timer the action started has run. */
const QUIET_AFTER_TIMERS_MS = 32;
/** A page that keeps changing by itself is read after this long. */
const BUSY_PAGE_MS = 600;

const ARM = `function arm() {
  const w = window;
  if (w.__mira_settle__) w.__mira_settle__.dispose();
  const nativeSet = w.setTimeout;
  const nativeClear = w.clearTimeout;
  const state = { last: performance.now(), seen: 0, pending: new Set(), set: nativeSet };
  const observer = new MutationObserver(() => { state.last = performance.now(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const trackedSet = function (fn, ms, ...rest) {
    if (typeof fn !== "function" || Number(ms || 0) > ${TRACKED_TIMER_MS}) {
      return nativeSet.call(w, fn, ms, ...rest);
    }
    const id = nativeSet.call(w, function (...args) {
      state.pending.delete(id);
      state.last = performance.now();
      return fn.apply(this, args);
    }, ms, ...rest);
    state.seen += 1;
    state.pending.add(id);
    return id;
  };
  const trackedClear = function (id) {
    state.pending.delete(id);
    return nativeClear.call(w, id);
  };
  w.setTimeout = trackedSet;
  w.clearTimeout = trackedClear;
  state.dispose = () => {
    observer.disconnect();
    if (w.setTimeout === trackedSet) w.setTimeout = nativeSet;
    if (w.clearTimeout === trackedClear) w.clearTimeout = nativeClear;
    delete w.__mira_settle__;
  };
  Object.defineProperty(w, "__mira_settle__", { value: state, configurable: true, enumerable: false });
  return state;
}`;

export const SETTLE_ARM_SCRIPT = `(${ARM})() && true`;

export const SETTLE_DISPOSE_SCRIPT = `window.__mira_settle__?.dispose()`;

export const SETTLE_WAIT_SCRIPT = `new Promise((resolve) => {
  const state = window.__mira_settle__ || (${ARM})();
  const started = performance.now();
  const tick = () => {
    const now = performance.now();
    const quiet = now - Math.max(state.last, started) >= (state.seen > 0 ? ${QUIET_AFTER_TIMERS_MS} : ${QUIET_MS});
    if ((quiet && state.pending.size === 0) || now - started >= ${BUSY_PAGE_MS}) resolve(true);
    else state.set.call(window, tick, 8);
  };
  state.set.call(window, tick, 8);
})`;
