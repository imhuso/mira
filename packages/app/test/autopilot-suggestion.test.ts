import { describe, expect, it } from "vitest";
import {
  buildAutopilotSuggestion,
  isExternalAutopilotStartCall,
  summarizeExternalStartResult,
} from "../src/autopilot/autopilot-suggestion.ts";

describe("autopilot suggestion helpers", () => {
  it("recognizes only external issue start calls, including legacy github starts", () => {
    expect(
      isExternalAutopilotStartCall("issue.start", { externalCaller: true }),
    ).toBe(true);
    expect(
      isExternalAutopilotStartCall("github.start", { externalCaller: true }),
    ).toBe(true);
    expect(
      isExternalAutopilotStartCall("github.start-batch", {
        externalCaller: true,
      }),
    ).toBe(true);
    expect(isExternalAutopilotStartCall("issue.start", {})).toBe(false);
    expect(
      isExternalAutopilotStartCall("issue.start", {
        externalCaller: true,
        invokerSessionId: "sess_agent",
      }),
    ).toBe(false);
    expect(
      isExternalAutopilotStartCall("autopilot.start", { externalCaller: true }),
    ).toBe(false);
  });

  it("summarizes a single issue.start result", () => {
    const summary = summarizeExternalStartResult(
      "issue.start",
      { id: "local:9", cwd: "/repo/project" },
      {
        ok: true,
        sessionId: "sess-9",
        data: {
          started: [
            {
              id: "local:9",
              providerId: "local",
              key: "9",
              sessionId: "sess-9",
            },
          ],
        },
      },
    );
    expect(summary).toEqual({
      cwd: "/repo/project",
      sessionCount: 1,
      issueIds: ["local:9"],
    });
  });

  it("summarizes per-issue issue.start results", () => {
    const summary = summarizeExternalStartResult(
      "issue.start",
      { cwd: "/repo/project", ids: ["local:12", "local:15"] },
      {
        ok: true,
        data: {
          mode: "per-issue",
          started: [
            { id: "local:12", sessionId: "sess-12" },
            { id: "local:15", sessionId: "sess-15" },
          ],
          skipped: [],
        },
      },
    );
    expect(summary).toEqual({
      cwd: "/repo/project",
      sessionCount: 2,
      issueIds: ["local:12", "local:15"],
    });
  });

  it("summarizes team-session issue.start results with one shared session", () => {
    const summary = summarizeExternalStartResult(
      "issue.start",
      { cwd: "/repo/project", ids: ["local:12", "local:15"] },
      {
        ok: true,
        sessionId: "team-session",
        data: {
          mode: "team-session",
          started: [
            {
              id: "local:12",
              providerId: "local",
              key: "12",
              sessionId: "team-session",
            },
            {
              id: "local:15",
              providerId: "local",
              key: "15",
              sessionId: "team-session",
            },
          ],
          issueIds: ["local:12", "local:15"],
        },
      },
    );
    expect(summary).toEqual({
      cwd: "/repo/project",
      sessionCount: 1,
      issueIds: ["local:12", "local:15"],
    });
  });

  it("normalizes legacy github start results to github issue ids", () => {
    expect(
      summarizeExternalStartResult(
        "github.start",
        { number: 9, cwd: "/repo/project" },
        { ok: true, sessionId: "sess-9" },
      ),
    ).toEqual({
      cwd: "/repo/project",
      sessionCount: 1,
      issueIds: ["github:9"],
    });
    expect(
      summarizeExternalStartResult(
        "github.start-batch",
        { cwd: "/repo/project", numbers: "12,15" },
        {
          ok: true,
          data: {
            mode: "per-issue",
            started: [
              { issueNumber: 12, sessionId: "sess-12" },
              { issueNumber: 15, sessionId: "sess-15" },
            ],
          },
        },
      ),
    ).toEqual({
      cwd: "/repo/project",
      sessionCount: 2,
      issueIds: ["github:12", "github:15"],
    });
  });

  it("ignores skipped or failed starts", () => {
    expect(
      summarizeExternalStartResult(
        "issue.start",
        { id: "local:9", cwd: "/repo/project" },
        { ok: false, skipped: true, skipReason: "already_claimed" },
      ),
    ).toBeUndefined();
    expect(
      summarizeExternalStartResult(
        "github.start",
        { number: 9, cwd: "/repo/project" },
        { skipped: true },
      ),
    ).toBeUndefined();
  });

  it("builds an English ask-user message and quoted command when needed", () => {
    const suggestion = buildAutopilotSuggestion("/repo/my project", [
      "local:12",
      "local:15",
    ]);
    expect(suggestion.command).toBe(
      'mira autopilot start --cwd "/repo/my project" --ids local:12,local:15',
    );
    expect(suggestion.message).toContain("Ask the user whether Mira should manage these issues with autopilot");
    expect(suggestion.message).toContain("high-risk operations still require the user");
    expect(suggestion.message).toContain(suggestion.command);
    expect(suggestion.message).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
