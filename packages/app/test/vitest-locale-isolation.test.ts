import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("vitest locale and home isolation", () => {
  it("pins locale env vars to en_US.UTF-8 in the worker process", () => {
    expect(process.env.LANG).toBe("en_US.UTF-8");
    expect(process.env.LC_ALL).toBe("en_US.UTF-8");
    expect(process.env.LC_MESSAGES).toBe("en_US.UTF-8");
    expect(process.env.LANGUAGE).toBe("en_US:en");
  });

  it("isolates MIRA_HOME and MIRA_CONFIG_PATH away from the real user home", () => {
    const realMiraHome = path.join(os.homedir(), ".mira");
    expect(process.env.MIRA_HOME).toBeTruthy();
    expect(process.env.MIRA_HOME).not.toBe(realMiraHome);
    expect(process.env.MIRA_CONFIG_PATH).toBe(path.join(process.env.MIRA_HOME ?? "", "config.yml"));
  });

  it("propagates pinned locale and isolated MIRA_HOME to spawned child processes", () => {
    const raw = execFileSync(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify({ LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LC_MESSAGES: process.env.LC_MESSAGES, LANGUAGE: process.env.LANGUAGE, MIRA_HOME: process.env.MIRA_HOME, MIRA_CONFIG_PATH: process.env.MIRA_CONFIG_PATH }))",
      ],
      { encoding: "utf8" },
    );
    const childEnv = JSON.parse(raw.trim()) as Record<string, string | undefined>;
    expect(childEnv.LANG).toBe("en_US.UTF-8");
    expect(childEnv.LC_ALL).toBe("en_US.UTF-8");
    expect(childEnv.LC_MESSAGES).toBe("en_US.UTF-8");
    expect(childEnv.LANGUAGE).toBe("en_US:en");
    expect(childEnv.MIRA_HOME).toBe(process.env.MIRA_HOME);
    expect(childEnv.MIRA_CONFIG_PATH).toBe(process.env.MIRA_CONFIG_PATH);
  });
});
