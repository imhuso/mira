import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DimAppServerClient } from "../src/rpc-client.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dim-harden-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("DimAppServerClient hardening", () => {
  it("drains child stdout after readiness and closes child on hello failure", async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, "dim.sock");
    const pidFile = path.join(dir, "child.pid");
    const scriptPath = path.join(dir, "mock-dim.mjs");

    fs.writeFileSync(
      scriptPath,
      `
import * as fs from "node:fs";
import * as net from "node:net";
import * as readline from "node:readline";

fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const server = net.createServer((sock) => {
  const rl = readline.createInterface({ input: sock });
  rl.on("line", (line) => {
    const req = JSON.parse(line);
    if (req.method === "hello") {
      // Flood >128KB to stdout to prove stdout is actively drained and never blocks.
      process.stdout.write("x".repeat(160 * 1024) + "\\n");
      sock.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: "hello rejected" },
      }) + "\\n");
    }
  });
});
server.listen(${JSON.stringify(socketPath)}, () => {
  process.stdout.write("ready\\n");
});
process.on("SIGTERM", () => {
  server.close();
  process.exit(0);
});
`,
      "utf8",
    );

    const client = new DimAppServerClient();
    await expect(
      client.connect({
        command: process.execPath,
        prefixArgs: [scriptPath],
        homeDir: dir,
        socketPath,
      }),
    ).rejects.toThrow("hello rejected");

    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    const deadline = Date.now() + 2_000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 30));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });
});
