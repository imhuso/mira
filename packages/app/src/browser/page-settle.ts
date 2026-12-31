/**
 * In-page half of the post-action settle wait. `arm` runs just before the input so
 * that changes made synchronously by it are seen; `wait` resolves once the page is
 * quiet. Everything is timer based, so a page that never paints still settles.
 *
 * `setTimeout`/`clearTimeout` are wrapped only between `arm` and `dispose`. The wrappers
 * are proxies of the native functions, so they still print as native code, and a
 * reference the page keeps goes on passing calls through after `dispose`.
 */

/** Longest page timer that is treated as part of the action. */
const TRACKED_TIMER_MS = 500;
/** Quiet time when the page gave no timer to go by. */
const QUIET_MS = 64;
/** Quiet time once every timer the action started has run. */
const QUIET_AFTER_TIMERS_MS = 32;
/** A page that keeps changing by itself is read after this long. */
const BUSY_PAGE_MS = 96;
/** Longest wait for the timers an action started. */
const TIMER_LIMIT_MS = 600;

const ARM = `function arm() {
  const w = window;
  if (w.__mira_settle__) w.__mira_settle__.dispose();
  const nativeSet = w.setTimeout;
  const nativeClear = w.clearTimeout;
  const state = { last: performance.now(), seen: 0, pending: new Set(), set: nativeSet };
  const observer = new MutationObserver(() => { state.last = performance.now(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  let active = true;
  // Only timers set while handling an event, or by such a timer, count as the action's;
  // the page's own loops are not waited for.
  let chained = false;
  // Stays set until the event's task is over, so handlers that await first still count.
  let inEvent = false;
  const onEvent = () => {
    if (inEvent) return;
    inEvent = true;
    Reflect.apply(nativeSet, w, [() => { inEvent = false; }, 0]);
  };
  const events = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "keydown", "keyup", "input", "change", "submit", "mouseover", "popstate"];
  for (const type of events) addEventListener(type, onEvent, true);
  // Callbacks that already ran: one that schedules itself again is a loop.
  const ran = new Set();
  const identity = (fn) => {
    const source = Function.prototype.toString.call(fn);
    return source.includes("[native code]") ? fn : source;
  };
  const trackedSet = new Proxy(nativeSet, {
    apply(target, self, args) {
      const [fn, ms, ...rest] = args;
      if (!active || !(chained || inEvent) || typeof fn !== "function" || Number(ms || 0) > ${TRACKED_TIMER_MS} || ran.has(identity(fn))) {
        return Reflect.apply(target, self ?? w, args);
      }
      const key = identity(fn);
      const id = Reflect.apply(target, self ?? w, [function (...values) {
        state.pending.delete(id);
        ran.add(key);
        state.last = performance.now();
        chained = true;
        try {
          return fn.apply(this, values);
        } finally {
          chained = false;
        }
      }, ms, ...rest]);
      state.seen += 1;
      state.pending.add(id);
      return id;
    },
  });
  const trackedClear = new Proxy(nativeClear, {
    apply(target, self, args) {
      state.pending.delete(args[0]);
      return Reflect.apply(target, self ?? w, args);
    },
  });
  w.setTimeout = trackedSet;
  w.clearTimeout = trackedClear;
  state.dispose = () => {
    active = false;
    for (const type of events) removeEventListener(type, onEvent, true);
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
    const settled = state.pending.size === 0 && (quiet || now - started >= ${BUSY_PAGE_MS});
    if (settled || now - started >= ${TIMER_LIMIT_MS}) resolve(true);
    else state.set.call(window, tick, 8);
  };
  state.set.call(window, tick, 8);
})`;
