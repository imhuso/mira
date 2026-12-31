/** Progress of `bun run release` as a JSON file that other tools can watch. */
import * as fs from "node:fs";
import * as path from "node:path";

const STEP_LABELS = {
  checks: "Wait for checks on main",
  push: "Push version and tag",
  build: "Build on GitHub",
  verify: "Verify the update",
  stable: "Make it stable",
} as const;

export type ReleaseStep = keyof typeof STEP_LABELS;

/** Watchers take a file that stops changing for a stalled release, while a build runs for minutes. */
export const PROGRESS_HEARTBEAT_MS = 30_000;

export class ReleaseProgress {
  private title = "";
  private steps: readonly ReleaseStep[] = [];
  private current = 0;
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(private readonly file: string) {}

  /** Starts reporting. A command that is part of a longer one keeps the steps of the longer one. */
  begin(title: string, steps: readonly ReleaseStep[]): void {
    if (this.heartbeat) return;
    this.title = title;
    this.steps = steps;
    this.current = 0;
    this.heartbeat = setInterval(() => this.write("running"), PROGRESS_HEARTBEAT_MS);
    this.heartbeat.unref();
    this.write("running");
  }

  step(step: ReleaseStep): void {
    if (!this.heartbeat) return;
    this.current = this.steps.indexOf(step);
    this.write("running");
  }

  /** Does nothing unless a release is being reported. */
  finish(status: "done" | "failed"): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    if (status === "done") this.current = this.steps.length;
    this.write(status);
  }

  private write(status: "running" | "done" | "failed"): void {
    const step = this.steps[this.current];
    const data = {
      releaseId: this.title,
      title: this.title,
      status,
      ...(step ? { currentStep: STEP_LABELS[step] } : {}),
      completedSteps: this.current,
      totalSteps: this.steps.length,
      groups: this.steps.map((id, i) => ({
        id,
        label: STEP_LABELS[id],
        status: i < this.current ? "done" : i === this.current ? status : "pending",
      })),
      updatedAt: Date.now(),
    };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(data, null, 2));
    } catch (err) {
      // Reporting is optional: it must not interrupt a release that is half published.
      console.warn(`[release] Could not write ${this.file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
