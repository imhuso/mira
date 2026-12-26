import { describe, expect, it } from "vitest";
import { createEventMapperState, mapPiEvent } from "../src/event-mapper.ts";

describe("runtime-pi event-mapper heavy-task waiting progress", () => {
  it("preserves waiting ToolProgress for both wait info and wait-ended null", () => {
    const mapperState = createEventMapperState();
    const holders = [
      {
        sessionId: "sess-1",
        command: "cargo test --workspace",
        since: 1000,
        pid: 4242,
      },
    ] as const;

    const mappedStart = mapPiEvent(
      {
        type: "tool_execution_update",
        toolCallId: "tc-1",
        partialResult: {
          content: [],
          details: {
            __miraProgress: {
              kind: "waiting",
              wait: {
                reason: "heavy_slot",
                since: 1234,
                limit: 2,
                ahead: 0,
                holders,
              },
            },
          },
        },
      },
      mapperState,
    );
    expect(mappedStart).toHaveLength(1);
    expect(
      mappedStart[0]?.type === "tool.update" && mappedStart[0].progress?.kind,
    ).toBe("waiting");

    const mappedEnd = mapPiEvent(
      {
        type: "tool_execution_update",
        toolCallId: "tc-1",
        partialResult: {
          content: [],
          details: {
            __miraProgress: { kind: "waiting", wait: null },
          },
        },
      },
      mapperState,
    );
    expect(mappedEnd).toHaveLength(1);
    expect(
      mappedEnd[0]?.type === "tool.update" && mappedEnd[0].progress,
    ).toEqual({
      kind: "waiting",
      wait: null,
    });
  });
});
