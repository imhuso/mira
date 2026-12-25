import { describe, expect, it } from "vitest";
import { normalizeVerdictOutcome, parseRawVerdictInput } from "../src/agent-verdict.ts";

describe("agent-verdict outcome normalization", () => {
  it("normalizes common aliases and casing variants", () => {
    expect(normalizeVerdictOutcome("PASS")).toBe("pass");
    expect(normalizeVerdictOutcome("approved")).toBe("pass");
    expect(normalizeVerdictOutcome(" LGTM ")).toBe("pass");
    expect(normalizeVerdictOutcome("verified")).toBe("pass");
    expect(normalizeVerdictOutcome("changes-requested")).toBe("changes_requested");
    expect(normalizeVerdictOutcome("request changes")).toBe("changes_requested");
    expect(normalizeVerdictOutcome("changes")).toBe("changes_requested");
    expect(normalizeVerdictOutcome("needs revision")).toBe("changes_requested");
    expect(normalizeVerdictOutcome("rejected")).toBe("fail");
    expect(normalizeVerdictOutcome("FAILED")).toBe("fail");
    expect(normalizeVerdictOutcome("not approved")).toBe("fail");
    expect(normalizeVerdictOutcome("unknown")).toBeUndefined();
  });

  it("normalizes punctuated and annotated outcome strings without misclassifying negated/ambiguous phrases", () => {
    expect(normalizeVerdictOutcome("pass.")).toBe("pass");
    expect(normalizeVerdictOutcome('"pass"')).toBe("pass");
    expect(normalizeVerdictOutcome("[pass]")).toBe("pass");
    expect(normalizeVerdictOutcome("pass (with nits)")).toBe("pass");
    expect(normalizeVerdictOutcome("pass: looks good")).toBe("pass");
    expect(normalizeVerdictOutcome("changes_requested (2 issues)")).toBe("changes_requested");
    expect(normalizeVerdictOutcome("changes requested - minor fixes")).toBe("changes_requested");
    expect(normalizeVerdictOutcome("fail; tests broken")).toBe("fail");
    expect(normalizeVerdictOutcome("not pass")).toBeUndefined();
    expect(normalizeVerdictOutcome("not pass (broken)")).toBeUndefined();
    expect(normalizeVerdictOutcome("pass or fail")).toBeUndefined();
  });

  it("returns normalized outcome from parseRawVerdictInput including JSON-stringified verdicts", () => {
    const res = parseRawVerdictInput({ outcome: "Approved", findings: [] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.verdict.outcome).toBe("pass");
    }

    const fromJson = parseRawVerdictInput('```json\n{"outcome":"pass (with nits)","findings":[]}\n```');
    expect(fromJson.ok).toBe(true);
    if (fromJson.ok) {
      expect(fromJson.verdict.outcome).toBe("pass");
    }
  });

  it("reports clear errors for missing, non-string, and invalid outcomes", () => {
    const missing = parseRawVerdictInput({ findings: [] });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toContain("Missing `verdict.outcome`");
      expect(missing.error).toContain("Example:");
    }

    const wrongType = parseRawVerdictInput({ outcome: 123, findings: [] });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) {
      expect(wrongType.error).toContain("type (number)");
      expect(wrongType.error).toContain("Example:");
    }

    const invalid = parseRawVerdictInput({ outcome: "maybe" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toContain("Example:");
      expect(invalid.error).toContain('"pass"');
    }
  });
});
