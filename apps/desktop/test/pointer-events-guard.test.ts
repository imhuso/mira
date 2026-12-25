import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installBodyPointerEventsGuard,
  restoreBodyPointerEventsIfIdle,
} from "../src/lib/pointer-events-guard.ts";

interface MockEl {
  attrs: Record<string, string>;
  children: MockEl[];
}

function matchesSimpleSelector(el: MockEl, selector: string): boolean {
  const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  let matchedAny = false;
  while ((m = attrRe.exec(selector)) !== null) {
    matchedAny = true;
    const key = m[1]!;
    const expected = m[2];
    if (!(key in el.attrs)) return false;
    if (expected !== undefined && el.attrs[key] !== expected) return false;
  }
  return matchedAny;
}

function queryMockTree(nodes: readonly MockEl[], selectorList: string): MockEl | null {
  const selectors = selectorList
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const matchOne = (el: MockEl, sel: string): boolean => {
    const parts = sel.split(/\s+/);
    if (parts.length === 1) return matchesSimpleSelector(el, parts[0]!);
    if (parts.length === 2) {
      if (!matchesSimpleSelector(el, parts[0]!)) return false;
      const walkChild = (children: readonly MockEl[]): boolean =>
        children.some((c) => matchesSimpleSelector(c, parts[1]!) || walkChild(c.children));
      return walkChild(el.children);
    }
    return false;
  };

  const walk = (list: readonly MockEl[]): MockEl | null => {
    for (const el of list) {
      if (selectors.some((sel) => matchOne(el, sel))) return el;
      const hit = walk(el.children);
      if (hit) return hit;
    }
    return null;
  };
  return walk(nodes);
}

function createDomHarness() {
  const nodes: MockEl[] = [];
  const listeners = new Map<string, Set<EventListener>>();
  const observerCallbacks: Array<() => void> = [];

  class FakeMutationObserver {
    private readonly cb: () => void;
    disconnected = false;
    constructor(cb: () => void) {
      this.cb = cb;
    }
    observe() {
      observerCallbacks.push(() => {
        if (!this.disconnected) this.cb();
      });
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const body = {
    style: { pointerEvents: "" },
  };
  const doc = {
    body,
    querySelector: (sel: string) => queryMockTree(nodes, sel) as unknown as Element | null,
    addEventListener: (type: string, fn: EventListener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as Document;

  return {
    doc,
    nodes,
    FakeMutationObserver,
    triggerMutation: () => {
      for (const cb of observerCallbacks) cb();
    },
  };
}

describe("body pointer-events defensive guard", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("restores document.body.style.pointerEvents when stuck at 'none' with no open overlay", () => {
    const { doc } = createDomHarness();
    doc.body.style.pointerEvents = "none";
    expect(restoreBodyPointerEventsIfIdle(doc)).toBe(true);
    expect(doc.body.style.pointerEvents).toBe("");
  });

  it("preserves pointer-events='none' while an open dialog or menu node is mounted", () => {
    const { doc, nodes } = createDomHarness();
    doc.body.style.pointerEvents = "none";

    // Open dialog
    nodes.push({ attrs: { role: "dialog", "data-state": "open" }, children: [] });
    expect(restoreBodyPointerEventsIfIdle(doc)).toBe(false);
    expect(doc.body.style.pointerEvents).toBe("none");

    // Switch to open Radix menu
    nodes.length = 0;
    nodes.push({ attrs: { "data-radix-menu-content": "", "data-state": "open" }, children: [] });
    expect(restoreBodyPointerEventsIfIdle(doc)).toBe(false);
    expect(doc.body.style.pointerEvents).toBe("none");
  });

  it("clears pointer-events='none' when only closed overlay nodes remain", () => {
    const { doc, nodes } = createDomHarness();
    doc.body.style.pointerEvents = "none";
    nodes.push({ attrs: { role: "dialog", "data-state": "closed" }, children: [] });
    nodes.push({ attrs: { "data-radix-menu-content": "", "data-state": "closed" }, children: [] });

    expect(restoreBodyPointerEventsIfIdle(doc)).toBe(true);
    expect(doc.body.style.pointerEvents).toBe("");
  });

  it("debounces MutationObserver recovery by 60ms with fake timers", () => {
    vi.useFakeTimers();
    const { doc, nodes, FakeMutationObserver, triggerMutation } = createDomHarness();
    vi.stubGlobal("MutationObserver", FakeMutationObserver);

    const dispose = installBodyPointerEventsGuard(doc, 60);
    try {
      doc.body.style.pointerEvents = "none";
      nodes.push({ attrs: { role: "dialog", "data-state": "closed" }, children: [] });

      triggerMutation();
      vi.advanceTimersByTime(40);
      expect(doc.body.style.pointerEvents).toBe("none");

      // Second mutation resets 60ms debounce timer
      triggerMutation();
      vi.advanceTimersByTime(40);
      expect(doc.body.style.pointerEvents).toBe("none");

      vi.advanceTimersByTime(25);
      expect(doc.body.style.pointerEvents).toBe("");
    } finally {
      dispose();
    }
  });
});
