import { describe, expect, it } from "vitest";
import { resolveApprovalShortcut } from "../src/lib/approval-display.ts";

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

  it("denies on Escape when no blocking overlay or non-composer input is active", () => {
    expect(resolveApprovalShortcut({ key: "Escape" })).toEqual({
      kind: "deny",
    });
    expect(
      resolveApprovalShortcut({ key: "Escape" }, { inEditable: true, inComposer: true }),
    ).toEqual({ kind: "deny" });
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

  it("denies on Escape in both empty and non-empty composer, without hijacking Enter in non-empty composer", () => {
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
    ).toEqual({ kind: "deny" });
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
