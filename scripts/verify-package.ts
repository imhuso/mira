#!/usr/bin/env bun
/**
 * Checks an unpacked or installed desktop package: it contains the Core with `desktop-dist` next to
 * it and the third-party notices, and the Core starts (`serve --self-check`, in a throwaway home).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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
