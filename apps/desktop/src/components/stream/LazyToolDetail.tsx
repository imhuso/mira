import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ToolCallItem } from "../../store/session-store.ts";
import { StreamRowResizeContext, useStreamDetailed } from "./stream-disclosure-context.tsx";
import { ToolDetailView } from "./ToolDetailView.tsx";

const PLACEHOLDER_HEIGHT = 72;
/** Last rendered height per step, so remounted rows reserve their real size. */
const knownHeights = new Map<string, number>();

function findScroller(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node && !/auto|scroll/.test(getComputedStyle(node).overflowY)) {
    node = node.parentElement;
  }
  return node;
}

/**
 * Step detail that mounts only near the viewport while everything is expanded:
 * one turn can hold hundreds of steps, each with highlighted code or diffs.
 */
export function LazyToolDetail({
  tool,
  cwd,
}: {
  readonly tool: ToolCallItem;
  readonly cwd?: string;
}) {
  const detailed = useStreamDetailed();
  const [ready, setReady] = useState(
    () => !detailed || typeof IntersectionObserver === "undefined",
  );
  const onRowResize = useContext(StreamRowResizeContext);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (ready || !el) return;
    const observer = new IntersectionObserver(
      (records) => {
        if (!records.some((r) => r.isIntersecting)) return;
        const scroller = findScroller(el);
        const row = el.closest<HTMLElement>("[data-index]");
        const viewTop = scroller?.getBoundingClientRect().top ?? 0;
        const reserved = el.offsetHeight;
        // Rows entirely above the viewport are compensated by the message list.
        const above =
          el.getBoundingClientRect().top < viewTop &&
          (row?.getBoundingClientRect().bottom ?? Infinity) > viewTop;
        // Grow, re-measure and compensate in one frame, or the text visibly jumps.
        flushSync(() => setReady(true));
        if (row) onRowResize?.(row);
        if (above && scroller) scroller.scrollTop += el.offsetHeight - reserved;
      },
      { root: findScroller(el), rootMargin: "800px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ready, onRowResize]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!ready || !el) return;
    return () => {
      if (el.offsetHeight > 0) knownHeights.set(tool.id, el.offsetHeight);
    };
  }, [ready, tool.id]);

  return (
    <div
      ref={ref}
      style={ready ? undefined : { height: knownHeights.get(tool.id) ?? PLACEHOLDER_HEIGHT }}
    >
      {ready && <ToolDetailView tool={tool} cwd={cwd} />}
    </div>
  );
}
