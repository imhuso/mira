import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { McpClient } from "@earendil-works/pi-mcp";
import { describe, expect, it } from "vitest";
import { PiSharedStdioMcpPool } from "../src/pi-mcp-pool.ts";
import { toPiMcpEntry } from "../src/pi-runtime.ts";

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("PiSharedStdioMcpPool", () => {
  it("shares 1 physical stdio MCP process across multiple sessions, hibernates to 0 processes on idle, and transparently wakes on tools/call", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-pool-"));
    const spawnsLog = path.join(tmpDir, "spawns.log");
    const mcpScript = path.join(tmpDir, "pooled-mcp-server.mjs");

    fs.writeFileSync(
      mcpScript,
      [
        'import * as fs from "node:fs";',
        'import * as readline from "node:readline";',
        `fs.appendFileSync(${JSON.stringify(spawnsLog)}, String(process.pid) + "\\n");`,
        "let callSeq = 0;",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  try {",
        "    const msg = JSON.parse(line);",
        "    if (msg.method === 'initialize') {",
        "      process.stdout.write(JSON.stringify({",
        "        jsonrpc: '2.0',",
        "        id: msg.id,",
        "        result: {",
        "          protocolVersion: '2024-11-05',",
        "          capabilities: { tools: {} },",
        "          serverInfo: { name: 'pooled-mock', version: '1.0.0' }",
        "        }",
        "      }) + '\\n');",
        "    } else if (msg.method === 'tools/list') {",
        "      process.stdout.write(JSON.stringify({",
        "        jsonrpc: '2.0',",
        "        id: msg.id,",
        "        result: {",
        "          tools: [{",
        "            name: 'echo_pid',",
        "            description: 'Returns server PID and input label',",
        "            inputSchema: { type: 'object', properties: { label: { type: 'string' } } }",
        "          }]",
        "        }",
        "      }) + '\\n');",
        "    } else if (msg.method === 'tools/call') {",
        "      const label = msg.params?.arguments?.label ?? '';",
        "      process.stdout.write(JSON.stringify({",
        "        jsonrpc: '2.0',",
        "        id: msg.id,",
        "        result: {",
        "          content: [{ type: 'text', text: `${process.pid}:${++callSeq}:${label}` }]",
        "        }",
        "      }) + '\\n');",
        "    } else if (msg.id !== undefined) {",
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
        "    }",
        "  } catch {}",
        "});",
        "setInterval(() => {}, 30_000);",
      ].join("\n"),
    );

    const pool = new PiSharedStdioMcpPool({ idleTimeoutMs: 350 });
    const entry = toPiMcpEntry({
      name: "pen-mock",
      transport: "stdio",
      command: process.execPath,
      args: [mcpScript],
    })!;

    const clients: McpClient[] = [];
    const readSpawnedPids = (): number[] =>
      fs.existsSync(spawnsLog)
        ? fs
            .readFileSync(spawnsLog, "utf8")
            .trim()
            .split(/\r?\n/)
            .map((s) => Number(s.trim()))
            .filter((n) => n > 1)
        : [];

    try {
      // 1. Connect 5 sessions concurrently -> must spawn ONLY 1 physical process!
      for (let i = 0; i < 5; i++) {
        const client = new McpClient({
          name: "pi",
          version: "1.0.0",
          requestTimeoutMs: 5_000,
        });
        await client.connect(pool.createTransport(entry as never, tmpDir, undefined));
        const tools = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(["echo_pid"]);
        clients.push(client);
      }

      const initialPids = readSpawnedPids();
      expect(initialPids).toHaveLength(1);
      const firstPid = initialPids[0]!;
      expect(isProcessAlive(firstPid)).toBe(true);
      expect(pool.getActivePhysicalProcessCount()).toBe(1);

      // Concurrent tool calls across sessions multiplex cleanly without ID collision
      const [res0, res3] = await Promise.all([
        clients[0]!.callTool("echo_pid", { label: "s0" }),
        clients[3]!.callTool("echo_pid", { label: "s3" }),
      ]);
      expect((res0.content[0] as { text: string }).text).toContain(`${firstPid}:`);
      expect((res0.content[0] as { text: string }).text).toMatch(/:s0$/);
      expect((res3.content[0] as { text: string }).text).toMatch(/:s3$/);

      // 2. Wait out 350ms idle window while all 5 sessions remain open -> physical process hibernates to 0!
      const hibernateDeadline = Date.now() + 3_000;
      while (
        (pool.getActivePhysicalProcessCount() > 0 || isProcessAlive(firstPid)) &&
        Date.now() < hibernateDeadline
      ) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(pool.getActivePhysicalProcessCount()).toBe(0);
      expect(isProcessAlive(firstPid)).toBe(false);

      // 3. Opening a 6th session while hibernated answers initialize + tools/list from cache WITHOUT spawning!
      const client6 = new McpClient({
        name: "pi",
        version: "1.0.0",
        requestTimeoutMs: 5_000,
      });
      await client6.connect(pool.createTransport(entry as never, tmpDir, undefined));
      const cachedTools = await client6.listTools();
      expect(cachedTools.map((t) => t.name)).toEqual(["echo_pid"]);
      clients.push(client6);
      expect(pool.getActivePhysicalProcessCount()).toBe(0);
      expect(readSpawnedPids()).toHaveLength(1);

      // 4. Executing a real tool call transparently wakes a new physical process and replays handshake!
      const wokenRes = await client6.callTool("echo_pid", { label: "woken" });
      const pidsAfterWake = readSpawnedPids();
      expect(pidsAfterWake).toHaveLength(2);
      const secondPid = pidsAfterWake[1]!;
      expect((wokenRes.content[0] as { text: string }).text).toBe(
        `${secondPid}:1:woken`,
      );
    } finally {
      await Promise.allSettled(clients.map((c) => c.close()));
      await pool.dispose();
      for (const pid of readSpawnedPids()) {
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("clears in-flight entry on notifications/cancelled so physical process still hibernates", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-cancel-"));
    const scriptPath = path.join(tmpDir, "hang-mcp.mjs");
    // Server answers initialize and tools/list, but intentionally never replies to hanging_tool
    fs.writeFileSync(
      scriptPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "hang", version: "1.0.0" } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "hanging_tool", inputSchema: { type: "object", properties: {} } }] }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const pool = new PiSharedStdioMcpPool({ idleTimeoutMs: 120 });
    const entry = {
      name: "hang-test",
      config: {
        command: process.execPath,
        args: [scriptPath],
      },
    };
    const transport = pool.createTransport(entry as never, tmpDir, undefined);
    try {
      await transport.start();
      const gotInit = new Promise<void>((resolve) => {
        transport.onMessage((m) => {
          if ("id" in m && m.id === 1) resolve();
        });
      });
      await transport.send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      });
      await gotInit;
      await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });

      // Send a tool call that never gets a reply, then cancel it via notification
      await transport.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "hanging_tool", arguments: {} },
      });
      await transport.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 2, reason: "timeout" },
      });

      const deadline = Date.now() + 2_000;
      while (pool.getActivePhysicalProcessCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(pool.getActivePhysicalProcessCount()).toBe(0);
    } finally {
      await transport.close().catch(() => {});
      await pool.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("times out hung re-initialize handshake, closes physical process, and evicts empty buckets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-handshake-"));
    const scriptPath = path.join(tmpDir, "hang-on-second-init.mjs");
    const countFile = path.join(tmpDir, "starts.txt");
    fs.writeFileSync(
      scriptPath,
      `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const startNum = fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim().split("\\n").length;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    if (startNum >= 2) {
      // Intentionally hang on re-initialize after hibernation.
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "hang2", version: "1.0.0" } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }] }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const pool = new PiSharedStdioMcpPool({
      idleTimeoutMs: 250,
      handshakeTimeoutMs: 250,
    });
    const entry = {
      name: "hang2",
      config: { command: process.execPath, args: [scriptPath] },
    };

    const client = new McpClient({
      name: "pi",
      version: "1.0.0",
      requestTimeoutMs: 3_000,
    });
    try {
      await client.connect(pool.createTransport(entry as never, tmpDir, undefined));
      expect(pool.getBucketCount()).toBe(1);
      await client.listTools();

      // Wait for physical process to hibernate.
      const deadline = Date.now() + 2_000;
      while (pool.getActivePhysicalProcessCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(pool.getActivePhysicalProcessCount()).toBe(0);

      // Next real tool call wakes the 2nd physical process, which hangs on initialize.
      await expect(client.callTool("ping", {})).rejects.toThrow(
        /timed out/i,
      );
      expect(pool.getActivePhysicalProcessCount()).toBe(0);

      await client.close();
      expect(pool.getBucketCount()).toBe(0);
    } finally {
      await client.close().catch(() => {});
      await pool.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("unblocks a hung re-initialize handshake immediately when the pool is disposed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-dispose-"));
    const scriptPath = path.join(tmpDir, "hang-on-second-init.mjs");
    const countFile = path.join(tmpDir, "starts.txt");
    fs.writeFileSync(
      scriptPath,
      `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const startNum = fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim().split("\\n").length;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    if (startNum >= 2) {
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "hangd", version: "1.0.0" } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }] }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const pool = new PiSharedStdioMcpPool({
      idleTimeoutMs: 250,
      handshakeTimeoutMs: 10_000,
    });
    const entry = {
      name: "hangd",
      config: { command: process.execPath, args: [scriptPath] },
    };
    const client = new McpClient({
      name: "pi",
      version: "1.0.0",
      requestTimeoutMs: 10_000,
    });
    try {
      await client.connect(pool.createTransport(entry as never, tmpDir, undefined));
      await client.listTools();

      const deadline = Date.now() + 2_000;
      while (pool.getActivePhysicalProcessCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(pool.getActivePhysicalProcessCount()).toBe(0);

      const startedAt = Date.now();
      const pendingCall = client.callTool("ping", {}).then(
        () => null,
        (err) => err as Error,
      );
      const wakeDeadline = Date.now() + 2_000;
      while (pool.getActivePhysicalProcessCount() === 0 && Date.now() < wakeDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pool.getActivePhysicalProcessCount()).toBe(1);

      await pool.dispose();
      const callErr = await pendingCall;
      expect(callErr).toBeInstanceOf(Error);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(pool.getActivePhysicalProcessCount()).toBe(0);
    } finally {
      await client.close().catch(() => {});
      await pool.dispose().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
