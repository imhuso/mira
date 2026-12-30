import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Kernel } from "@mira/kernel";
import {
  CoreRpcRouter,
  HEAVY_TASKS_SERVICE_NAME,
  HeavyTaskService,
  type HeavyTaskStatusSnapshot,
} from "@mira/app";
import { formatHumanOutput, runCli } from "../src/cli-runner.ts";

const tempDirs: string[] = [];

it("says which provider keys are only held in memory", () => {
  const [saved, unsaved] = formatHumanOutput([
    { id: "saved", hasApiKey: true },
    { id: "unsaved", hasApiKey: true, apiKeyNotPersisted: true },
  ]).split("\n");
  expect(saved).not.toContain("not saved");
  expect(unsaved).toContain("API key not saved");
});

it("prints the group bind command only when the channel offers one", () => {
  const pending = {
    channelId: "im",
    mode: "code",
    code: "RC-12AB34CD",
    command: "/start RC-12AB34CD",
    expiresAt: Date.now() + 60_000,
  };
  const privateOnly = formatHumanOutput(pending);
  expect(privateOnly).toContain("/start RC-12AB34CD");
  expect(privateOnly).not.toContain("Send in group");
  const withGroup = formatHumanOutput({ ...pending, groupCommand: "/bind@mira_bot RC-12AB34CD" });
  expect(withGroup).toContain("/start RC-12AB34CD");
  expect(withGroup).toContain("Send in group: /bind@mira_bot RC-12AB34CD");
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("mira heavy-tasks CLI", () => {
  it("formats heavyTasks.status for humans and routes heavy-tasks status --json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-heavy-cli-"));
    tempDirs.push(dir);

    const kernel = new Kernel();
    const svc = new HeavyTaskService({
      kernel,
      slotDir: dir,
      pollIntervalMs: 30,
      emitThrottleMs: 0,
      getConfig: () => ({ enabled: true, slots: 2 }),
    });
    kernel.services.register(HEAVY_TASKS_SERVICE_NAME, svc, "core");

    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });

    const lease = await svc.acquire({
      sessionId: "sess-cli",
      command: "cargo test --workspace",
      cwd: process.cwd(),
    });

    try {
      const status = (await router.dispatch("heavyTasks.status")) as HeavyTaskStatusSnapshot;
      const human = formatHumanOutput(status);
      expect(human).toContain("Heavy tasks: enabled · slots 1/2 · waiting 0");
      expect(human).toContain("cargo test --workspace");

      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runCli(["heavy-tasks", "status", "--json"], {
        runFilePath: path.join(dir, "nonexistent-core.json"),
        io: {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        },
        startHeadlessCore: async () => ({
          dispatch: (method, params) => router.dispatch(method, params),
          dispose: () => router.dispose(),
        }),
      });
      expect(exitCode).toBe(0);
      expect(stderr).toEqual([]);
      const parsed = JSON.parse(stdout.join("\n")) as HeavyTaskStatusSnapshot;
      expect(parsed.enabled).toBe(true);
      expect(parsed.limit).toBe(2);
      expect(parsed.holders).toHaveLength(1);
      expect(parsed.holders[0]?.command).toBe("cargo test --workspace");
      expect(parsed.waiting).toEqual([]);
    } finally {
      lease.release();
      svc.dispose();
    }
  });
});
