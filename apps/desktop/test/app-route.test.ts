import { describe, expect, it } from "vitest";
import { formatAppRoute, parseAppRoute } from "../src/lib/app-route.ts";

describe("app deep-link routes", () => {
  it("parses native navigate routes and hashes", () => {
    expect(parseAppRoute("/inbox")).toEqual({ kind: "inbox" });
    expect(parseAppRoute("#/inbox")).toEqual({ kind: "inbox" });
    expect(parseAppRoute("/control")).toEqual({ kind: "control" });
    expect(parseAppRoute("/secretary")).toEqual({ kind: "secretary" });
    expect(parseAppRoute("/session/abc%2F1")).toEqual({ kind: "session", sessionId: "abc/1" });
    expect(parseAppRoute("#/session/s1?x=1")).toEqual({ kind: "session", sessionId: "s1" });
  });

  it("keeps the current view for unknown, empty or malformed routes", () => {
    expect(parseAppRoute("")).toEqual({ kind: "none" });
    expect(parseAppRoute(null)).toEqual({ kind: "none" });
    expect(parseAppRoute("/unknown")).toEqual({ kind: "none" });
    expect(parseAppRoute("/session")).toEqual({ kind: "none" });
    expect(parseAppRoute("/session/%E0%A4%A")).toEqual({ kind: "none" });
  });

  it("round-trips session ids and clears the hash for transient routes", () => {
    const route = { kind: "session", sessionId: "s 1/2" } as const;
    expect(parseAppRoute(formatAppRoute(route))).toEqual(route);
    expect(formatAppRoute({ kind: "inbox" })).toBe("#/inbox");
    expect(formatAppRoute({ kind: "control" })).toBe("");
    expect(formatAppRoute({ kind: "none" })).toBe("");
  });
});
