import { describe, expect, test } from "vitest";
import { isSecretaryViewActive } from "../src/store/effective-project.ts";
import type { SessionSummary } from "../src/store/session/types.ts";

function session(id: string, role?: string): SessionSummary {
  return {
    id,
    ...(role ? { metadata: { role } } : {}),
  } as unknown as SessionSummary;
}

describe("isSecretaryViewActive", () => {
  const sessions = [session("s_work"), session("s_sec", "secretary")];

  test("is true only while the secretary session is in view", () => {
    expect(isSecretaryViewActive(sessions, "s_sec")).toBe(true);
    expect(isSecretaryViewActive(sessions, "s_work")).toBe(false);
    expect(isSecretaryViewActive(sessions, null)).toBe(false);
    expect(isSecretaryViewActive(sessions, "draft_unknown")).toBe(false);
  });
});
