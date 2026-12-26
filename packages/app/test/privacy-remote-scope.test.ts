import { describe, expect, it } from "vitest";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";

const LOCAL = { kind: "local" } as const;
const remote = { kind: "remote", deviceId: "dev-1", scopes: "full" } as const;

const READ = ["privacy.status", "privacy.stats"];
const LOCAL_ONLY = [
  "privacy.set",
  "privacy.kind.set",
  "privacy.provider.set",
  "privacy.list",
  "privacy.list.reveal",
  "privacy.list.add",
  "privacy.list.remove",
  "privacy.preview",
  "privacy.records",
  "privacy.record.reveal",
  "privacy.record.allow",
  "privacy.record.clear",
  "privacy.model.status",
  "privacy.model.set",
  "privacy.model.remove",
];

describe("privacy remote scope", () => {
  it("allows every privacy command locally", () => {
    for (const id of [...READ, ...LOCAL_ONLY]) {
      expect(isCommandAllowedForCaller(id, LOCAL as never, "operate")).toBe(true);
    }
  });

  it("lets operate remotes read aggregate status and stats only", () => {
    for (const id of READ) {
      expect(isCommandAllowedForCaller(id, remote as never, "operate")).toBe(true);
    }
    for (const id of LOCAL_ONLY) {
      expect(isCommandAllowedForCaller(id, remote as never, "operate")).toBe(false);
    }
  });

  it("keeps full-scope remotes read-only for privacy as well", () => {
    for (const id of READ) {
      expect(isCommandAllowedForCaller(id, remote as never, "full")).toBe(true);
    }
    for (const id of LOCAL_ONLY) {
      expect(isCommandAllowedForCaller(id, remote as never, "full")).toBe(false);
    }
  });

  it("denies unknown privacy commands fail-closed", () => {
    expect(isCommandAllowedForCaller("privacy.future.command", remote as never, "full")).toBe(false);
  });
});
