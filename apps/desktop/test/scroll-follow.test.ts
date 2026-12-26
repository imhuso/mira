import { describe, expect, it } from "vitest";
import {
  NEAR_BOTTOM_THRESHOLD_PX,
  resolveFollowAfterRender,
  resolveNearBottom,
} from "../src/lib/scroll-follow.ts";

const metrics = (scrollTop: number, scrollHeight = 2400, clientHeight = 600) => ({
  scrollTop,
  clientHeight,
  scrollHeight,
});

describe("scroll-follow", () => {
  it("follows only inside the bottom band", () => {
    const at = (gap: number) => resolveNearBottom({ metrics: metrics(1800 - gap), now: 1_000 });
    expect(at(0)).toBe(true);
    expect(at(NEAR_BOTTOM_THRESHOLD_PX)).toBe(true);
    expect(at(NEAR_BOTTOM_THRESHOLD_PX + 1)).toBe(false);
    // Rubber-band overscroll past the end is still "at the bottom", never negative.
    expect(resolveNearBottom({ metrics: metrics(1900), now: 1_000 })).toBe(true);
    // Content shorter than the viewport is always at the bottom.
    expect(resolveNearBottom({ metrics: metrics(0, 240), now: 1_000 })).toBe(true);
  });

  it("keeps follow-mode off while a programmatic turn jump is in flight", () => {
    const flush = metrics(1800);
    expect(resolveNearBottom({ metrics: flush, now: 1_000, jumpAwayUntil: 0 })).toBe(true);
    expect(resolveNearBottom({ metrics: flush, now: 1_000, jumpAwayUntil: 1_600 })).toBe(false);
    expect(resolveNearBottom({ metrics: flush, now: 1_600, jumpAwayUntil: 1_600 })).toBe(true);
  });

  it("regression: a thread flicked up mid-stream must not resume following", () => {
    // Reader scrolled 400px away from the newest line while the assistant streams.
    expect(resolveNearBottom({ metrics: metrics(1400) })).toBe(false);
    // Streaming keeps growing the content: follow-mode stays off.
    expect(resolveNearBottom({ metrics: metrics(1400, 2800) })).toBe(false);
    // Back inside the bottom band (max scroll 2200) follow-mode returns.
    expect(resolveNearBottom({ metrics: metrics(1900, 2800) })).toBe(false);
    expect(resolveNearBottom({ metrics: metrics(2120, 2800) })).toBe(true);
  });

  it("keeps following when a single render grows the thread by more than the threshold", () => {
    // Pinned reader, then a tall message / big streaming chunk lands in one render.
    // The post-render viewport is far from the bottom, yet nobody scrolled — so the
    // render decision must use the state captured before the growth.
    const postRender = metrics(1800, 2600);
    expect(resolveNearBottom({ metrics: postRender, now: 1_000 })).toBe(false);
    expect(resolveFollowAfterRender({ wasFollowing: true, now: 1_000 })).toBe(true);
    // A detached reader never gets follow-mode back from a render alone.
    expect(resolveFollowAfterRender({ wasFollowing: false, now: 1_000 })).toBe(false);
    // An in-flight turn jump suspends it either way.
    expect(resolveFollowAfterRender({ wasFollowing: true, now: 1_000, jumpAwayUntil: 1_400 })).toBe(
      false,
    );
    expect(resolveFollowAfterRender({ wasFollowing: true, now: 1_400, jumpAwayUntil: 1_400 })).toBe(
      true,
    );
  });
});
