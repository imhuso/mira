#!/usr/bin/env bun
import { spawn } from "node:child_process";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

interface CheckStep {
  readonly name: string;
  readonly cmd: string;
  readonly args: readonly string[];
}

const STEPS: readonly CheckStep[] = [
  { name: "typecheck", cmd: "bun", args: ["scripts/typecheck.ts"] },
  {
    name: "depcheck",
    cmd: path.join(ROOT, "node_modules", ".bin", "depcruise"),
    args: ["apps", "packages", "adapters", "plugins", "--config", ".dependency-cruiser.cjs"],
  },
  {
    name: "lint",
    cmd: path.join(ROOT, "node_modules", ".bin", "biome"),
    args: ["lint"],
  },
  { name: "check:design", cmd: "bun", args: ["scripts/check-design-system.ts"] },
  { name: "check:i18n", cmd: "bun", args: ["scripts/check-i18n.ts"] },
];

interface StepOutcome {
  readonly name: string;
  readonly code: number;
  readonly ms: number;
  readonly output: string;
}

function runStep(step: CheckStep): Promise<StepOutcome> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const proc = spawn(step.cmd, step.args, {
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
        name: step.name,
        code: code ?? 1,
        ms: performance.now() - t0,
        output: out.trim(),
      });
    });
  });
}

const t0 = performance.now();
const outcomes = await Promise.all(STEPS.map(runStep));
const totalMs = performance.now() - t0;

let failed = false;
for (const o of outcomes) {
  if (o.code === 0) {
    console.log(`✓ ${o.name.padEnd(14)} (${o.ms.toFixed(0)}ms)`);
  } else {
    failed = true;
    console.error(`✗ ${o.name.padEnd(14)} (${o.ms.toFixed(0)}ms)`);
    if (o.output) {
      console.error(o.output);
    }
  }
}

if (failed) {
  process.exit(1);
}
console.log(`check: all ${STEPS.length} gates passed in ${totalMs.toFixed(0)}ms`);
