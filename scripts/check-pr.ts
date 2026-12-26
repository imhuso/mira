#!/usr/bin/env bun
/** Fails when the PR description leaves the architecture section unanswered. */
import { appendFileSync } from "node:fs";

const FIELDS = ["Scope", "Layers changed", "Core or contract changes", "Default state"];

const LAYERS: readonly (readonly [RegExp, string])[] = [
  [/^packages\/[^/]+-api\//, "Contract"],
  [/^packages\//, "Core"],
  [/^adapters\//, "Adapter"],
  [/^plugins\//, "Plugin"],
  [/^apps\//, "App"],
];

const body = (process.env.PR_BODY ?? "").replace(/<!--[\s\S]*?-->/g, "");
const section = body.split(/^## /m).find((part) => part.startsWith("Architecture")) ?? "";
const missing = FIELDS.filter((field) => {
  const line = section.split(/\r?\n/).find((l) => l.startsWith(`- ${field}`));
  return !line || !/:\s*\S/.test(line);
});

const diff = Bun.spawnSync(["git", "diff", "--name-only", `${process.env.BASE_SHA}...HEAD`]);
if (diff.exitCode !== 0) {
  console.error(diff.stderr.toString());
  process.exit(1);
}
const counts = new Map<string, number>();
for (const file of diff.stdout.toString().split("\n").filter(Boolean)) {
  const layer = LAYERS.find(([pattern]) => pattern.test(file))?.[1] ?? "Other";
  counts.set(layer, (counts.get(layer) ?? 0) + 1);
}
const summary = [
  "## Layers changed",
  "",
  "| Layer | Files |",
  "|---|---|",
  ...[...counts].map(([layer, count]) => `| ${layer} | ${count} |`),
  "",
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);

if (missing.length > 0) {
  console.error(`The Architecture section of the PR description is missing: ${missing.join(", ")}`);
  process.exit(1);
}
