import { describe, expect, it } from "vitest";
import { approvalRequiresClick, resolveApprovalShortcut } from "../src/lib/approval-display.ts";

describe("resolveApprovalShortcut", () => {
  it("approves once on Enter and allows session on Shift+Enter when not in an input", () => {
    expect(resolveApprovalShortcut({ key: "Enter" })).toEqual({
      kind: "allow",
      scope: "once",
    });
    expect(resolveApprovalShortcut({ key: "Enter", shiftKey: true })).toEqual({
      kind: "allow",
      scope: "session",
    });
  });

  it("denies on Escape when no blocking overlay or input is active", () => {
    expect(resolveApprovalShortcut({ key: "Escape" })).toEqual({
      kind: "deny",
    });
  });

  it("never allows a click-only approval, but can still deny it", () => {
    const empty = { inEditable: true, inComposer: true, inEmptyComposer: true };
    for (const where of [{}, empty, { inEditable: true, inComposer: true }]) {
      for (const mods of [{}, { shiftKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }]) {
        const res = resolveApprovalShortcut(
          { key: "Enter", ...mods },
          { ...where, clickRequired: true },
        );
        expect(res?.kind).not.toBe("allow");
      }
    }
    expect(resolveApprovalShortcut({ key: "Escape" }, { clickRequired: true })).toEqual({
      kind: "deny",
    });
  });

  it("requires a click for merges, high-risk operations and approvals reserved for the user", () => {
    expect(approvalRequiresClick({ action: "bash", detail: { command: "rm -rf dist" } })).toBe(true);
    expect(approvalRequiresClick({ action: "Merge", detail: { kind: "merge-approval" } })).toBe(true);
    expect(
      approvalRequiresClick({ action: "bash", detail: { command: "ls", userOnly: true } }),
    ).toBe(true);
    expect(
      approvalRequiresClick({ action: "bash", detail: { command: "ls", userOnly: false } }),
    ).toBe(false);
    expect(approvalRequiresClick({ action: "bash", detail: { command: "ls" } })).toBe(false);
  });

  it("approves on Enter / Shift+Enter when focus is inside an empty composer", () => {
    expect(
      resolveApprovalShortcut(
        { key: "Enter" },
        { inEditable: true, inComposer: true, inEmptyComposer: true },
      ),
    ).toEqual({ kind: "allow", scope: "once" });
    expect(
      resolveApprovalShortcut(
        { key: "Enter", shiftKey: true },
        { inEditable: true, inComposer: true, inEmptyComposer: true },
      ),
    ).toEqual({ kind: "allow", scope: "session" });
  });

  it("denies on Escape only when nothing is typed, and never hijacks Enter in a non-empty composer", () => {
    expect(
      resolveApprovalShortcut(
        { key: "Escape" },
        { inEditable: true, inComposer: true, inEmptyComposer: true },
      ),
    ).toEqual({ kind: "deny" });
    expect(
      resolveApprovalShortcut(
        { key: "Escape" },
        { inEditable: true, inComposer: true, inEmptyComposer: false },
      ),
    ).toBeNull();
    expect(resolveApprovalShortcut({ key: "Escape" }, { hasDraft: true })).toBeNull();
    expect(
      resolveApprovalShortcut(
        { key: "Enter" },
        { inEditable: true, inComposer: true, inEmptyComposer: false },
      ),
    ).toBeNull();
    expect(
      resolveApprovalShortcut(
        { key: "Enter", shiftKey: true },
        { inEditable: true, inComposer: true, inEmptyComposer: false },
      ),
    ).toBeNull();
    expect(
      resolveApprovalShortcut(
        { key: "Enter", metaKey: true },
        { inEditable: true, inComposer: true, inEmptyComposer: false },
      ),
    ).toEqual({ kind: "allow", scope: "once" });
    expect(
      resolveApprovalShortcut(
        { key: "Enter", metaKey: true, shiftKey: true },
        { inEditable: true, inComposer: true, inEmptyComposer: false },
      ),
    ).toEqual({ kind: "allow", scope: "session" });
  });

  it("yields to focused buttons, non-composer inputs, IME composition, and blocking overlays", () => {
    expect(resolveApprovalShortcut({ key: "Enter" }, { inInteractive: true })).toBeNull();
    expect(resolveApprovalShortcut({ key: "Enter" }, { inEditable: true })).toBeNull();
    expect(resolveApprovalShortcut({ key: "Escape" }, { inEditable: true })).toBeNull();
    expect(resolveApprovalShortcut({ key: "Enter", isComposing: true })).toBeNull();
    expect(resolveApprovalShortcut({ key: "Enter" }, { hasBlockingOverlay: true })).toBeNull();
    expect(resolveApprovalShortcut({ key: "Escape" }, { hasBlockingOverlay: true })).toBeNull();
    expect(resolveApprovalShortcut({ key: "Escape", defaultPrevented: true })).toBeNull();
  });

  it("keeps Cmd+Backspace as a non-editable legacy deny alias", () => {
    expect(resolveApprovalShortcut({ key: "Backspace", metaKey: true })).toEqual({ kind: "deny" });
    expect(
      resolveApprovalShortcut({ key: "Backspace", metaKey: true }, { inEditable: true }),
    ).toBeNull();
  });
});
