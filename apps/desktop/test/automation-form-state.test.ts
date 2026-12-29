import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import {
  type AutomationFormState,
  buildAutomationSavePayload,
  buildTriggerFromForm,
  createBlankFormState,
  createFormStateFromRecord,
  parseInitialTriggerState,
  serializeFormForDirtyCheck,
} from "../src/components/automations/automation-form-state.ts";
import {
  coerceNumberArg,
  otherArgKeys,
  parseCommandArgFields,
} from "../src/components/automations/command-args.ts";
import type { AutomationView } from "../src/store/automations-store.ts";

const mockT = ((key: string) => key) as unknown as TFunction;

const TRIAGE_ARGS = {
  number: "{{item.data.number}}",
  model: "anthropic/claude-sonnet-4-5:high",
  teamMode: true,
  shape: "delegate",
  askStart: true,
  askTimeoutSeconds: 60,
  customKey: { a: 1 },
};

function triageAutomation(): AutomationView {
  return {
    id: "auto_triage",
    name: "Triage",
    scope: { kind: "project", projectId: "proj_demo", cwd: "/tmp/demo" },
    enabled: true,
    trigger: { kind: "interval", everySeconds: 600 },
    source: { id: "github.issues.new", config: {} },
    action: { kind: "command", command: "github.triage", args: TRIAGE_ARGS },
    policy: {
      overlap: "skip",
      catchUp: "once",
      jitterSeconds: 0,
      maxItemsPerRun: 1,
      maxActiveSessions: 2,
      runTimeoutMinutes: 180,
      maxConsecutiveFailures: 3,
      baseline: "skip-existing",
      notify: { on: ["failed"] },
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    state: { consecutiveFailures: 0, baselineDone: true },
    sourcePluginId: "github-issues",
    actionPluginId: "github-issues",
    activeSessions: 0,
    maxActiveSessions: 2,
  };
}

describe("automation-form-state", () => {
  it("tracks form dirty state while ignoring header enabled toggle", () => {
    const base = createBlankFormState();
    const fp1 = serializeFormForDirtyCheck(base);
    const toggledEnabled = { ...base, enabled: !base.enabled };
    expect(serializeFormForDirtyCheck(toggledEnabled)).toBe(fp1);

    const edited = { ...base, name: "Nightly check" };
    expect(serializeFormForDirtyCheck(edited)).not.toBe(fp1);
  });

  it("preserves every command arg (including ones the form does not render) on save", () => {
    const rec = triageAutomation();
    const form = createFormStateFromRecord(rec, null, mockT);
    expect(form.commandRawMode).toBe(false);
    const built = buildAutomationSavePayload(
      form,
      { kind: "manual" },
      { kind: "project", cwd: "/tmp/demo" },
      rec,
      mockT,
    );
    expect(built.ok && built.payload.action).toEqual({
      kind: "command",
      command: "github.triage",
      args: TRIAGE_ARGS,
    });
  });

  it("drops cleared args and rejects invalid raw JSON", () => {
    const rec = triageAutomation();
    const form = createFormStateFromRecord(rec, null, mockT);
    const cleared = buildAutomationSavePayload(
      { ...form, commandArgs: { number: 7, prompt: "", model: undefined } },
      { kind: "manual" },
      { kind: "project", cwd: "/tmp/demo" },
      rec,
      mockT,
    );
    expect(cleared.ok && cleared.payload.action).toEqual({
      kind: "command",
      command: "github.triage",
      args: { number: 7 },
    });

    const invalid = buildAutomationSavePayload(
      { ...form, commandRawMode: true, commandArgsJson: "{ nope" },
      { kind: "manual" },
      { kind: "project", cwd: "/tmp/demo" },
      rec,
      mockT,
    );
    expect(invalid.ok).toBe(false);
  });

  it("derives arg fields from a command inputSchema", () => {
    const fields = parseCommandArgFields({
      type: "object",
      required: ["number"],
      properties: {
        number: { type: "integer" },
        model: { type: "string", format: "model-ref" },
        permission: { type: "string", format: "permission-mode", enum: ["review", "auto"] },
        prompt: { type: "string", format: "multiline" },
        shape: { type: "string", enum: ["solo", "delegate"] },
        teamMode: { type: "boolean" },
        labels: { type: "array", items: { type: "string" } },
      },
    });
    expect(fields?.map((f) => [f.key, f.kind, f.required])).toEqual([
      ["number", "number", true],
      ["model", "model", false],
      ["permission", "permission", false],
      ["prompt", "multiline", false],
      ["shape", "enum", false],
      ["teamMode", "boolean", false],
    ]);
    expect(otherArgKeys({ number: 1, labels: ["x"], extra: true }, fields ?? [])).toEqual([
      "labels",
      "extra",
    ]);
    expect(parseCommandArgFields({ type: "object" })).toBeNull();
    expect(coerceNumberArg("42")).toBe(42);
    expect(coerceNumberArg("{{item.data.number}}")).toBe("{{item.data.number}}");
    expect(coerceNumberArg("  ")).toBeUndefined();
  });

  it("round-trips interval, daily, weekly, and manual triggers", () => {
    const interval = parseInitialTriggerState({ kind: "interval", everySeconds: 1800 });
    expect(interval.mode).toBe("interval");
    expect(interval.intervalValue).toBe("30");
    expect(interval.intervalUnit).toBe("minutes");

    const built = buildTriggerFromForm({
      ...createBlankFormState(),
      triggerMode: "weekly",
      timeHm: "08:30",
      weekdays: [1, 3, 5],
    });
    expect(built).toEqual({ kind: "cron", expr: "30 8 * * 1,3,5" });

    expect(
      buildTriggerFromForm({ ...createBlankFormState(), triggerMode: "manual" }),
    ).toEqual({ kind: "manual" });
  });

  it("keeps launch options through edit and omits them when unset", () => {
    const rec: AutomationView = {
      ...triageAutomation(),
      action: {
        kind: "prompt",
        prompt: "Review",
        session: "new",
        launch: { teamMode: true, shape: "delegate" },
      },
    };
    const save = (form: AutomationFormState) => {
      const built = buildAutomationSavePayload(
        form,
        { kind: "manual" },
        { kind: "global" },
        rec,
        mockT,
      );
      if (!built.ok) throw new Error(built.error);
      return built.payload.action;
    };
    const form = createFormStateFromRecord(rec, null, mockT);
    expect(save(form)).toMatchObject({ launch: { teamMode: true, shape: "delegate" } });
    expect(save({ ...form, launch: {} })).not.toHaveProperty("launch");
  });

  it("validates required fields when building save payload", () => {
    const blank = createBlankFormState();
    const res1 = buildAutomationSavePayload(
      blank,
      { kind: "manual" },
      { kind: "global" },
      null,
      mockT,
    );
    expect(res1.ok).toBe(false);

    const valid = {
      ...blank,
      name: "Daily summary",
      promptText: "Summarize repo activity",
    };
    const res2 = buildAutomationSavePayload(
      valid,
      { kind: "manual" },
      { kind: "global" },
      null,
      mockT,
    );
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.payload.name).toBe("Daily summary");
      expect(res2.payload.action).toMatchObject({
        kind: "prompt",
        prompt: "Summarize repo activity",
      });
    }
  });
});
