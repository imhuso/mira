#!/usr/bin/env bun
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const CACHE_DIR = path.join(ROOT, "node_modules", ".cache", "tsc");
fs.mkdirSync(CACHE_DIR, { recursive: true });

const TSC_BIN = path.join(ROOT, "node_modules", ".bin", "tsc");

interface StepResult {
  readonly label: string;
  readonly code: number;
  readonly output: string;
  readonly ms: number;
}

function runTsc(label: string, projectPath: string): Promise<StepResult> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const proc = spawn(TSC_BIN, ["--noEmit", "--pretty", "false", "-p", projectPath], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    proc.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    proc.stderr.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    proc.on("close", (code) => {
      resolve({
        label,
        code: code ?? 1,
        output: out.trim(),
        ms: performance.now() - t0,
      });
    });
  });
}

const results = await Promise.all([
  runTsc("backend", "tsconfig.typecheck.json"),
  runTsc("desktop", "apps/desktop/tsconfig.json"),
  runTsc("desktop-electron", "apps/desktop/electron/tsconfig.json"),
]);

let failed = false;
for (const r of results) {
  if (r.code !== 0) {
    failed = true;
    console.error(`✗ typecheck (${r.label}) failed in ${r.ms.toFixed(0)}ms:`);
    if (r.output) {
      console.error(r.output);
    }
  }
}

if (failed) {
  process.exit(1);
}
