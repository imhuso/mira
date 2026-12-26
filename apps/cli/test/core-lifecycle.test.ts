import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Opens a local port, so it only runs on the disposable CI runner. */
describe.runIf(process.env.MIRA_PLATFORM_CI === "1")("Core from source", () => {
  it("starts in an empty home and stops cleanly when stdin closes", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-core-"));
    const runFile = path.join(home, "run", "core.json");
    const child = spawn(
      "bun",
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), "serve", "--watch-stdin", "--port", "0"],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          MIRA_HOME: home,
          MIRA_RUN_FILE: runFile,
          MIRA_STORE_PATH: path.join(home, "state.sqlite"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    try {
      const ready = await new Promise<{ readonly url?: string }>((resolve, reject) => {
        readline.createInterface({ input: child.stdout }).on("line", (line) => {
          if (line.includes('"core.ready"')) resolve(JSON.parse(line));
        });
        void exited.then((code) => reject(new Error(`Core exited early (${code}): ${stderr}`)));
      });
      expect(ready.url).toBeTruthy();
      expect(fs.existsSync(runFile)).toBe(true);

      child.stdin.end();

      expect(await exited, stderr).toBe(0);
      expect(fs.existsSync(runFile)).toBe(false);
    } finally {
      child.kill();
    }
  }, 120_000);
});
