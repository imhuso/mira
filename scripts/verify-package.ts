#!/usr/bin/env bun
/**
 * Checks an unpacked or installed desktop package: it contains the Core with `desktop-dist` next to
 * it and the third-party notices, Electron cookie encryption is on (off on macOS), and the Core starts
 * (`serve --self-check`, in a throwaway home).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
const FUSE_VERSION_V1 = 1;
const FUSE_COOKIE_ENCRYPTION_INDEX = 1;
const FUSE_STATE_DISABLE = 48; // ASCII '0'
const FUSE_STATE_ENABLE = 49; // ASCII '1'

/** Finds the binary that carries Electron's fuse wire inside an unpacked package directory. */
export function findElectronFuseBinary(root: string, files?: readonly string[]): string {
  const entries =
    files ?? (fs.readdirSync(root, { recursive: true }) as string[]).map((file) => path.join(root, file));
  const framework = entries.find((file) => {
    const normalized = file.replaceAll("\\", "/");
    return normalized.endsWith(".app/Contents/Frameworks/Electron Framework.framework/Electron Framework");
  });
  if (framework) return framework;

  const winExe = entries.find((file) => path.basename(file) === "mira-desktop.exe");
  if (winExe) return winExe;

  const linuxBin = entries.find((file) => path.basename(file) === "mira-desktop");
  if (linuxBin) return linuxBin;

  throw new Error(`[verify-package] Electron binary is missing from ${root}`);
}

/** Asserts the state of FuseV1 EnableCookieEncryption in every fuse sentinel slice of `data`. */
export function assertCookieEncryptionFuse(data: Buffer, label: string, enabled: boolean): void {
  const expected = enabled ? FUSE_STATE_ENABLE : FUSE_STATE_DISABLE;
  let offset = 0;
  let found = 0;
  while (true) {
    const sentinelIndex = data.indexOf(FUSE_SENTINEL, offset);
    if (sentinelIndex === -1) break;
    found += 1;
    const wirePos = sentinelIndex + FUSE_SENTINEL.length;
    if (wirePos + 2 > data.length) {
      throw new Error(`[verify-package] Truncated Electron fuse wire in ${label} (slice ${found})`);
    }
    const wireVersion = data[wirePos]!;
    const wireLength = data[wirePos + 1]!;
    if (wireVersion !== FUSE_VERSION_V1) {
      throw new Error(
        `[verify-package] Unsupported Electron fuse wire version ${wireVersion} in ${label} (slice ${found})`,
      );
    }
    if (wireLength <= FUSE_COOKIE_ENCRYPTION_INDEX || wirePos + 2 + FUSE_COOKIE_ENCRYPTION_INDEX >= data.length) {
      throw new Error(`[verify-package] Electron fuse wire too short in ${label} (slice ${found})`);
    }
    const state = data[wirePos + 2 + FUSE_COOKIE_ENCRYPTION_INDEX]!;
    if (state !== expected) {
      throw new Error(
        `[verify-package] Electron cookie encryption fuse is not ${enabled ? "enabled" : "disabled"} in ${label} (slice ${found}, state=${state})`,
      );
    }
    offset = sentinelIndex + FUSE_SENTINEL.length;
  }
  if (found === 0) {
    throw new Error(`[verify-package] Electron fuse sentinel not found in ${label}`);
  }
}

function main(): void {
  const root = process.argv[2];
  if (!root) throw new Error("usage: verify-package.ts <unpacked package directory>");

  const core = process.platform === "win32" ? "mira-core.exe" : "mira-core";
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).map((file) => path.join(root, file));
  const find = (name: string): string => {
    const found = files.find((file) => path.basename(file) === name);
    if (!found) throw new Error(`[verify-package] ${name} is missing from ${root}`);
    return found;
  };

  find(core);
  find("THIRD_PARTY_NOTICES.txt");
  const fuseBinary = findElectronFuseBinary(root, files);
  const encryptCookies = process.platform !== "darwin";
  assertCookieEncryptionFuse(fs.readFileSync(fuseBinary), fuseBinary, encryptCookies);
  console.log(`[verify-package] ${root}: cookie encryption fuse ${encryptCookies ? "enabled" : "disabled"} (${fuseBinary})`);

  // macOS also has the real executable inside the helper app; `desktop-dist` is next to the link to it.
  const entry = files.find(
    (file) =>
      path.basename(file) === core &&
      fs.existsSync(path.join(path.dirname(file), "desktop-dist", "index.html")),
  );
  if (!entry) throw new Error(`[verify-package] desktop-dist is missing next to ${core} in ${root}`);
  const corePath = path.resolve(entry);

  const conf = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../apps/desktop/package.json"), "utf8"),
  ) as { version: string };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-package-"));
  const output = execFileSync(corePath, ["serve", "--self-check"], {
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, MIRA_HOME: path.join(home, ".mira") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = output.split("\n").find((entry) => entry.includes('"core.self_check"'));
  const result = line ? (JSON.parse(line) as { ok: boolean; version: string }) : undefined;
  if (!result?.ok || result.version !== conf.version) {
    throw new Error(`[verify-package] Core self-check did not pass for ${conf.version}: ${output}`);
  }
  console.log(`[verify-package] ${root}: ${line}`);
}

if (import.meta.main) {
  main();
}
