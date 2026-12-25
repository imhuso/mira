import { describe, expect, it } from "vitest";
import { BoundedCache } from "../src/lib/bounded-cache.ts";
import {
  MAX_LIVE_TOOL_OUTPUT_CHARS,
  truncateLiveToolOutput,
} from "../src/store/session/stream-reducers.ts";

describe("BoundedCache", () => {
  it("evicts oldest entries when accumulated cost exceeds the budget", () => {
    const evicted: string[] = [];
    const cache = new BoundedCache<string, string>({
      maxCost: 100,
      onEvict: (key) => evicted.push(key),
    });
    cache.set("a", "A", 40);
    cache.set("b", "B", 40);
    cache.set("c", "C", 40);
    expect(evicted).toEqual(["a"]);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("B");
    expect(cache.get("c")).toBe("C");
    expect(cache.total).toBe(80);
  });

  it("treats get as a recency touch before eviction", () => {
    const cache = new BoundedCache<string, number>({ maxCost: 100 });
    cache.set("a", 1, 50);
    cache.set("b", 2, 50);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3, 50);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  it("enforces maxEntries independently of cost", () => {
    const cache = new BoundedCache<number, number>({
      maxCost: 1_000,
      maxEntries: 2,
    });
    cache.set(1, 1, 1);
    cache.set(2, 2, 1);
    cache.set(3, 3, 1);
    expect(cache.size).toBe(2);
    expect(cache.get(1)).toBeUndefined();
    expect(cache.get(2)).toBe(2);
  });

  it("skips entries whose individual cost exceeds the budget", () => {
    const cache = new BoundedCache<string, string>({ maxCost: 100 });
    expect(cache.set("huge", "value", 101)).toBe(false);
    expect(cache.size).toBe(0);
    expect(cache.get("huge")).toBeUndefined();
  });

  it("keeps peek from refreshing recency", () => {
    const cache = new BoundedCache<string, number>({ maxCost: 100 });
    cache.set("a", 1, 50);
    cache.set("b", 2, 50);
    expect(cache.peek("a")).toBe(1);
    cache.set("c", 3, 50);
    expect(cache.get("a")).toBeUndefined();
  });

  it("notifies on replacement and clear", () => {
    const evicted: string[] = [];
    const cache = new BoundedCache<string, string>({
      maxCost: 100,
      onEvict: (key) => evicted.push(key),
    });
    cache.set("a", "1", 10);
    cache.set("a", "2", 10);
    cache.clear();
    expect(evicted).toEqual(["a", "a"]);
    expect(cache.size).toBe(0);
    expect(cache.total).toBe(0);
  });
});

describe("truncateLiveToolOutput", () => {
  it("leaves short and non-string outputs untouched", () => {
    expect(truncateLiveToolOutput("ok")).toBe("ok");
    expect(truncateLiveToolOutput({ ok: true })).toEqual({ ok: true });
    expect(truncateLiveToolOutput(null)).toBeNull();
  });

  it("truncates oversized strings to the same budget as history tails", () => {
    const huge = "x".repeat(MAX_LIVE_TOOL_OUTPUT_CHARS + 500);
    const capped = truncateLiveToolOutput(huge);
    expect(capped.startsWith("x".repeat(MAX_LIVE_TOOL_OUTPUT_CHARS))).toBe(true);
    expect(capped).toContain("truncated 500 chars");
    expect(capped.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_OUTPUT_CHARS + 64);
  });
});
