import { describe, expect, it } from "vitest";
import { createEventMapperState, mapPiEvent } from "../src/event-mapper.js";

describe("PI auto_retry_start / auto_retry_end event mapping", () => {
  it("maps auto_retry_start and auto_retry_end to RuntimeEvent retry.start / retry.end", () => {
    const state = createEventMapperState();
    const startEvents = mapPiEvent(
      {
        type: "auto_retry_start",
        attempt: 2,
        maxAttempts: 3,
        delayMs: 15_000,
        errorMessage: "429 Too Many Requests",
      } as never,
      state,
    );
    expect(startEvents).toEqual([
      {
        type: "retry.start",
        attempt: 2,
        maxAttempts: 3,
        delayMs: 15_000,
        reason: "429 Too Many Requests",
      },
    ]);

    const endEvents = mapPiEvent(
      {
        type: "auto_retry_end",
        attempt: 2,
        success: true,
      } as never,
      state,
    );
    expect(endEvents).toEqual([
      {
        type: "retry.end",
        attempt: 2,
        succeeded: true,
      },
    ]);
  });
});
