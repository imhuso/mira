import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { assertCookieEncryptionFuse, findElectronFuseBinary } from "../../../../scripts/verify-package";

const SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");

function makeFuseWire(states: string, version = 1): Buffer {
  return Buffer.concat([
    Buffer.from("prefix-bytes"),
    SENTINEL,
    Buffer.from([version, states.length]),
    Buffer.from(states, "ascii"),
    Buffer.from("suffix-bytes"),
  ]);
}

describe("verify-package cookie encryption fuse check", () => {
  it("passes when EnableCookieEncryption (index 1) is enabled", () => {
    expect(() => assertCookieEncryptionFuse(makeFuseWire("11110001"), "test-bin", true)).not.toThrow();
  });

  it("fails when EnableCookieEncryption is disabled", () => {
    expect(() => assertCookieEncryptionFuse(makeFuseWire("10110001"), "test-bin", true)).toThrow(
      /not enabled.*state=48/,
    );
  });

  it("checks that EnableCookieEncryption is disabled when the package must not use it", () => {
    expect(() => assertCookieEncryptionFuse(makeFuseWire("10110001"), "test-bin", false)).not.toThrow();
    expect(() => assertCookieEncryptionFuse(makeFuseWire("11110001"), "test-bin", false)).toThrow(
      /not disabled.*state=49/,
    );
  });

  it("fails when EnableCookieEncryption is removed", () => {
    expect(() => assertCookieEncryptionFuse(makeFuseWire("1r110001"), "test-bin", true)).toThrow(
      /not enabled.*state=114/,
    );
  });

  it("fails when the sentinel is missing", () => {
    expect(() => assertCookieEncryptionFuse(Buffer.from("no sentinel here"), "test-bin", true)).toThrow(
      /sentinel not found/,
    );
  });

  it("fails when the fuse wire version is unsupported", () => {
    expect(() => assertCookieEncryptionFuse(makeFuseWire("11110001", 2), "test-bin", true)).toThrow(
      /Unsupported Electron fuse wire version 2/,
    );
  });

  it("fails when the fuse wire is too short", () => {
    expect(() => assertCookieEncryptionFuse(makeFuseWire("1"), "test-bin", true)).toThrow(
      /fuse wire too short/,
    );
  });

  it("fails if any slice of a universal binary has cookie encryption disabled", () => {
    const universal = Buffer.concat([makeFuseWire("11110001"), makeFuseWire("10110001")]);
    expect(() => assertCookieEncryptionFuse(universal, "universal-bin", true)).toThrow(
      /slice 2, state=48/,
    );
  });

  it("finds the Electron binary for macOS, Windows, and Linux package layouts", () => {
    expect(
      findElectronFuseBinary("/tmp/pkg", [
        "/tmp/pkg/Mira.app/Contents/MacOS/mira-desktop",
        "/tmp/pkg/Mira.app/Contents/Frameworks/Electron Framework.framework/Electron Framework",
      ]),
    ).toBe("/tmp/pkg/Mira.app/Contents/Frameworks/Electron Framework.framework/Electron Framework");

    expect(findElectronFuseBinary("/tmp/pkg", ["/tmp/pkg/mira-core.exe", "/tmp/pkg/mira-desktop.exe"])).toBe(
      "/tmp/pkg/mira-desktop.exe",
    );

    expect(findElectronFuseBinary("/tmp/pkg", ["/tmp/pkg/mira-core", "/tmp/pkg/mira-desktop"])).toBe(
      "/tmp/pkg/mira-desktop",
    );

    expect(() => findElectronFuseBinary("/tmp/pkg", ["/tmp/pkg/mira-core"])).toThrow(
      /Electron binary is missing/,
    );
  });

  it("locates the binary on disk when reading a real directory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-fuse-test-"));
    try {
      const bin = path.join(tmp, "mira-desktop");
      fs.writeFileSync(bin, makeFuseWire("11110001"));
      expect(findElectronFuseBinary(tmp)).toBe(bin);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
