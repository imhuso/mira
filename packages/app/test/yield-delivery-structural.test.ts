import { describe, expect, it } from "vitest";
import type { InboxRecord } from "@mira/store-api";
import { formatInboxDelivery } from "../src/session-inbox.ts";
import { trimBodyStructurally, yieldDeliveryView } from "../src/yield-delivery.ts";

describe("structural yield and inbox trimming", () => {
  it("trims over-budget yield payloads structurally, prioritizes summary, and records omittedItems", () => {
    const payload = {
      summary: "Summary text. ".repeat(120),
      changed_files: Array.from({ length: 100 }, (_, i) => `packages/app/src/file-${i}.ts`),
      findings: {
        level1: {
          level2: {
            level3: {
              notes: "Deep nested detail. ".repeat(80),
            },
          },
        },
      },
    };
    const result = yieldDeliveryView(payload, 800, "agent_123") as Record<string, unknown>;
    expect(typeof result).toBe("object");
    expect(result).not.toBeNull();
    expect(result.truncated).toBe(true);
    expect(result.fullResult).toBe("agent://agent_123");
    expect(typeof result.originalChars).toBe("number");
    expect(typeof result.omittedItems).toBe("object");
    expect(result.omittedItems).not.toBeNull();
    expect((result.omittedItems as Record<string, number>).changed_files).toBeGreaterThan(0);
    expect(typeof result.summary).toBe("string");
    expect((result.summary as string).length).toBeGreaterThan(300);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(800);
  });

  it("handles string, array, and tiny-budget inputs as valid plain objects", () => {
    const strOut = yieldDeliveryView("hello world ".repeat(100), 200, "a1") as Record<string, unknown>;
    expect(strOut.truncated).toBe(true);
    expect(strOut.fullResult).toBe("agent://a1");
    expect(typeof strOut.summary).toBe("string");

    const arrOut = yieldDeliveryView(
      Array.from({ length: 50 }, (_, i) => `item-${i}`),
      200,
      "a2",
    ) as Record<string, unknown>;
    expect(arrOut.truncated).toBe(true);
    expect(arrOut.fullResult).toBe("agent://a2");
    expect((arrOut.omittedItems as Record<string, number>).items).toBeGreaterThan(0);

    const tinyOut = yieldDeliveryView({ summary: "x".repeat(500) }, 10, "a3") as Record<string, unknown>;
    expect(tinyOut.truncated).toBe(true);
    expect(tinyOut.fullResult).toBe("agent://a3");
  });

  it("preserves metadata across two sequential trims (yieldDeliveryView then formatInboxDelivery)", () => {
    const payload = {
      summary: "All checks completed with minor notes. ".repeat(40),
      changed_files: Array.from({ length: 100 }, (_, i) => `packages/app/src/module-${i}.ts`),
      findings: {
        a: {
          b: {
            c: {
              items: ["f1", "f2", "f3", "f4"],
              notes: "Deep detail. ".repeat(40),
            },
          },
        },
      },
    };
    const rawLen = JSON.stringify(payload).length;
    const step1 = yieldDeliveryView(payload, 900, "agent_abcdef123456") as Record<string, unknown>;
    expect(step1.truncated).toBe(true);
    expect(step1.fullResult).toBe("agent://agent_abcdef123456");
    expect(step1.originalChars).toBe(rawLen);

    const item: InboxRecord = {
      id: "inb_seq",
      sessionId: "sess_1",
      kind: "agent.result",
      sourceId: "agent_abcdef123456",
      payload: {
        agentId: "agent_abcdef123456",
        name: "coder",
        body: `\`\`\`json\n${JSON.stringify(step1)}\n\`\`\``,
      },
      createdAt: Date.now(),
      attempt: 0,
    };
    const formatted = formatInboxDelivery([item], 450);
    const meta = formatted.meta.items[0]!;
    expect(meta.truncated).toBe(true);
    // Must preserve the FIRST originalChars, not the smaller step1 string length.
    expect(meta.originalChars).toBe(rawLen);

    const match = /^```json\n([\s\S]+?)\n```/.exec(meta.body!);
    expect(match).not.toBeNull();
    const step2 = JSON.parse(match![1]!) as Record<string, unknown>;
    expect(step2.truncated).toBe(true);
    expect(step2.fullResult).toBe("agent://agent_abcdef123456");
    expect(step2.originalChars).toBe(rawLen);
    expect(typeof step2.summary).toBe("string");
    expect((step2.summary as string).length).toBeGreaterThan(100);
    // Omitted counts must be summed, never overwritten or lost.
    const omitted = step2.omittedItems as Record<string, number>;
    expect(omitted.changed_files).toBeDefined();
    const keptFiles = Array.isArray(step2.changed_files) ? step2.changed_files.length : 0;
    expect(omitted.changed_files! + keptFiles).toBe(100);
  });

  it("keeps raw, fenced, fenced+markdown, and informal-delivery JSON parseable in trimBodyStructurally", () => {
    const large = {
      summary: "Done ".repeat(100),
      changed_files: Array.from({ length: 100 }, (_, i) => `src/f-${i}.ts`),
    };
    const raw = JSON.stringify(large);
    const trimmedRaw = trimBodyStructurally(raw, 400);
    expect(trimmedRaw.truncated).toBe(true);
    expect(trimmedRaw.originalChars).toBe(raw.length);
    expect(() => JSON.parse(trimmedRaw.text)).not.toThrow();

    const fenced = `\`\`\`json\n${raw}\n\`\`\``;
    const trimmedFenced = trimBodyStructurally(fenced, 400);
    expect(trimmedFenced.truncated).toBe(true);
    const match = /^```json\n([\s\S]+)\n```$/.exec(trimmedFenced.text);
    expect(match).not.toBeNull();
    expect(() => JSON.parse(match![1]!)).not.toThrow();

    const withMarkdown = `(Informal delivery — no yield call)\n\n\`\`\`json\n${raw}\n\`\`\`\n\nExtra trailing markdown note.`;
    const trimmedMd = trimBodyStructurally(withMarkdown, 450);
    expect(trimmedMd.truncated).toBe(true);
    expect(trimmedMd.text).toContain("(Informal delivery");
    const mdMatch = /```json\n([\s\S]+?)\n```/.exec(trimmedMd.text);
    expect(mdMatch).not.toBeNull();
    expect(() => JSON.parse(mdMatch![1]!)).not.toThrow();
  });

  it("handles untagged fences, CRLF, and blank lines before JSON in trimBodyStructurally", () => {
    const large = {
      summary: "Done ".repeat(100),
      changed_files: Array.from({ length: 100 }, (_, i) => `src/f-${i}.ts`),
    };
    const raw = JSON.stringify(large);

    const untagged = `\`\`\`\n${raw}\n\`\`\``;
    const trimmedUntagged = trimBodyStructurally(untagged, 400);
    expect(trimmedUntagged.truncated).toBe(true);
    const untaggedMatch = /^```json\n([\s\S]+)\n```$/.exec(trimmedUntagged.text);
    expect(untaggedMatch).not.toBeNull();
    expect(() => JSON.parse(untaggedMatch![1]!)).not.toThrow();

    const crlf = `\`\`\`json  \r\n\r\n${raw}\r\n\`\`\`\r\n\r\nTrailing note.`;
    const trimmedCrlf = trimBodyStructurally(crlf, 450);
    expect(trimmedCrlf.truncated).toBe(true);
    const crlfMatch = /^```json\n([\s\S]+?)\n```/.exec(trimmedCrlf.text);
    expect(crlfMatch).not.toBeNull();
    expect(() => JSON.parse(crlfMatch![1]!)).not.toThrow();

    const blankLines = `\`\`\`json\n\n\n  ${raw}\n\`\`\``;
    const trimmedBlank = trimBodyStructurally(blankLines, 400);
    expect(trimmedBlank.truncated).toBe(true);
    const blankMatch = /^```json\n([\s\S]+)\n```$/.exec(trimmedBlank.text);
    expect(blankMatch).not.toBeNull();
    expect(() => JSON.parse(blankMatch![1]!)).not.toThrow();
  });

  it("handles adversarial unclosed fence input in linear time", () => {
    const adversarial = "```\n" + "\n\t".repeat(250_000) + "x";
    const trimmed = trimBodyStructurally(adversarial, 400);
    expect(trimmed.truncated).toBe(true);
    expect(trimmed.originalChars).toBe(adversarial.length);
    expect(trimmed.text.length).toBeLessThanOrEqual(400);
  });

  it("omits empty objects and counts arrays emptied by depth limit", () => {
    const deep = {
      summary: "ok",
      nested: {
        emptyWrap: {
          deepArr: [
            "alpha-item-detail-001",
            "beta-item-detail-002",
            "gamma-item-detail-003",
            "delta-item-detail-004",
          ],
        },
      },
    };
    const out = yieldDeliveryView(deep, 130, "agent_deep") as Record<string, unknown>;
    expect(out.truncated).toBe(true);
    expect(out.nested).toBeUndefined();
    const omitted = out.omittedItems as Record<string, number> | undefined;
    expect(omitted?.nested).toBe(4);
  });

  it("uses payload.message in formatInboxDelivery and sets originalChars on truncated JSON", () => {
    const silenceItem: InboxRecord = {
      id: "inb_1",
      sessionId: "sess_1",
      kind: "system.notice",
      sourceId: "silence:abc:gate",
      payload: {
        title: "Silence watch: missing rigor verdicts",
        message: "Silence watch reminder: all teammates are idle.",
        notice: {
          code: "silenceWatch",
          agents: [],
          params: { level: "standard", missing: [{ kind: "gate", roles: ["qa"] }] },
        },
      },
      createdAt: Date.now(),
      attempt: 0,
    };

    const silenceFormatted = formatInboxDelivery([silenceItem], 500);
    expect(silenceFormatted.text).toContain("Silence watch reminder: all teammates are idle.");
    expect(silenceFormatted.text).not.toContain('"notice":');

    const jsonBody = JSON.stringify({
      summary: "All tests passed. ".repeat(60),
      changed_files: Array.from({ length: 80 }, (_, i) => `packages/app/src/m-${i}.ts`),
    });
    const jsonItem: InboxRecord = {
      id: "inb_2",
      sessionId: "sess_1",
      kind: "agent.result",
      sourceId: "agent_9",
      payload: {
        agentId: "agent_9",
        name: "coder",
        body: `\`\`\`json\n${jsonBody}\n\`\`\``,
      },
      createdAt: Date.now(),
      attempt: 0,
    };
    const jsonFormatted = formatInboxDelivery([jsonItem], 400);
    const meta = jsonFormatted.meta.items[0]!;
    expect(meta.truncated).toBe(true);
    expect(meta.originalChars).toBe(jsonItem.payload.body!.toString().length);
    expect(jsonFormatted.text).toContain("read agent://agent_9");
    const bodyMatch = /^```json\n([\s\S]+?)\n```/.exec(meta.body!);
    expect(bodyMatch).not.toBeNull();
    expect(() => JSON.parse(bodyMatch![1]!)).not.toThrow();
  });

  it("measures escaped JSON length and preserves surrogate pairs when trimming summary", () => {
    const cases = [
      { label: "newlines/quotes/backslashes", summary: 'line1\n"quoted"\\path\t'.repeat(80) },
      { label: "chinese with newlines", summary: "中文摘要内容\n第二行测试\n".repeat(60) },
      { label: "emoji at cut", summary: `prefix ${"🚀".repeat(200)}` },
    ];

    for (const c of cases) {
      const payload = { summary: c.summary, changed_files: ["a.ts", "b.ts"] };
      const out = yieldDeliveryView(payload, 260, "agent_esc") as Record<string, unknown>;
      const serialized = JSON.stringify(out);
      expect(serialized.length, c.label).toBeLessThanOrEqual(260);
      expect(out.truncated, c.label).toBe(true);
      expect(typeof out.summary, c.label).toBe("string");
      expect((out.summary as string).length, c.label).toBeGreaterThan(0);
      // No lone UTF-16 surrogates
      expect(out.summary as string, c.label).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
      expect(() => JSON.parse(serialized), c.label).not.toThrow();
    }
  });

  it("omits non-empty priority fields that would trim down to empty string", () => {
    const payload = {
      summary: "x".repeat(500),
      result: "y".repeat(500),
    };
    const out = yieldDeliveryView(payload, 95, "agent_pri") as Record<string, unknown>;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(95);
    expect(typeof out.summary).toBe("string");
    expect((out.summary as string).length).toBeGreaterThan(0);
    expect(out.result).toBeUndefined();
  });

  it("reserves budget share for summary before accepting schedules with large arrays", () => {
    const payload = {
      summary: "Detailed findings explaining the root cause and fix. ".repeat(15),
      changed_files: Array.from(
        { length: 20 },
        (_, i) => `packages/app/src/very/long/nested/directory/path/component-${i}.ts`,
      ),
    };
    const budget = 600;
    const out = yieldDeliveryView(payload, budget, "agent_share") as Record<string, unknown>;
    const serialized = JSON.stringify(out);
    expect(serialized.length).toBeLessThanOrEqual(budget);
    expect(out.truncated).toBe(true);
    expect(typeof out.summary).toBe("string");
    // Summary must get a substantial share (at least ~40% of budget after metadata).
    expect((out.summary as string).length).toBeGreaterThanOrEqual(200);
    expect(() => JSON.parse(serialized)).not.toThrow();
  });

  it("keeps short summary whole while still using remaining budget for files", () => {
    const payload = {
      summary: "Short summary.",
      changed_files: Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`),
    };
    const out = yieldDeliveryView(payload, 400, "agent_short") as Record<string, unknown>;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(400);
    expect(out.summary).toBe("Short summary.");
    expect(Array.isArray(out.changed_files)).toBe(true);
    expect((out.changed_files as string[]).length).toBeGreaterThan(0);
    expect((out.omittedItems as Record<string, number>).changed_files).toBeGreaterThan(0);
  });

  it("does not let summary completely starve a long error field when there is room", () => {
    const payload = {
      summary: "Investigation finished. ".repeat(30),
      error: "Database connection refused on port 5432. ".repeat(20),
    };
    const out = yieldDeliveryView(payload, 500, "agent_err") as Record<string, unknown>;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(500);
    expect(typeof out.summary).toBe("string");
    expect((out.summary as string).length).toBeGreaterThan(50);
    expect(typeof out.error).toBe("string");
    expect((out.error as string).length).toBeGreaterThan(50);
  });
});
