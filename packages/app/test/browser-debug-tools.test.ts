import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DebugSessionManager, WebFetchToolManager } from "../src/tools/index.ts";

describe("web_fetch & debug (DAP) Core tools", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-browser-debug-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("navigates pages, extracts links, and traverses history with web_fetch tool", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (req.url === "/page2") {
        res.end("<html><head><title>Page Two</title></head><body><h1>Second</h1></body></html>");
      } else {
        res.end(
          "<html><head><title>Home</title></head><body><h1>Welcome</h1><a href='/page2'>Next</a></body></html>",
        );
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const webFetch = new WebFetchToolManager();
    const ctx = { metadata: { sessionId: "s1" } };
    try {
      const r1 = await webFetch.execute(
        { action: "open", url: `http://127.0.0.1:${port}/` },
        ctx,
      );
      expect(r1.isError).toBeFalsy();
      expect(r1.content[0]?.type === "text" && r1.content[0].text).toContain("Home");
      expect(r1.content[0]?.type === "text" && r1.content[0].text).toContain("Welcome");

      const links = await webFetch.execute({ action: "links" }, ctx);
      expect(links.isError).toBeFalsy();
      expect(links.content[0]?.type === "text" && links.content[0].text).toContain(
        `http://127.0.0.1:${port}/page2`,
      );

      await webFetch.execute(
        { action: "open", url: `http://127.0.0.1:${port}/page2` },
        ctx,
      );
      const back = await webFetch.execute({ action: "back" }, ctx);
      expect(back.isError).toBeFalsy();
      expect(back.content[0]?.type === "text" && back.content[0].text).toContain("Home");

      const hist = await webFetch.execute({ action: "history" }, ctx);
      expect(hist.content[0]?.type === "text" && hist.content[0].text).toContain("Page Two");
    } finally {
      server.close();
    }
  });

  it("communicates with a stdio DAP adapter using Content-Length framing", async () => {
    const adapterScript = path.join(tmpDir, "mock-dap.mjs");
    fs.writeFileSync(
      adapterScript,
      `let buf = Buffer.alloc(0);
let seq = 1;
function send(obj) {
  const s = JSON.stringify(obj);
  process.stdout.write("Content-Length: " + Buffer.byteLength(s, "utf8") + "\\r\\n\\r\\n" + s);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) return;
    const hdr = buf.subarray(0, idx).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    if (msg.command === "initialize") {
      send({ seq: seq++, type: "response", request_seq: msg.seq, command: "initialize", success: true, body: { supportsConfigurationDoneRequest: true } });
    } else if (msg.command === "setBreakpoints") {
      send({ seq: seq++, type: "response", request_seq: msg.seq, command: "setBreakpoints", success: true, body: { breakpoints: [{ verified: true, line: 10 }] } });
      send({ seq: seq++, type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 1 } });
    } else if (msg.command === "disconnect") {
      send({ seq: seq++, type: "response", request_seq: msg.seq, command: "disconnect", success: true });
      process.exit(0);
    }
  }
});`,
    );

    const dbg = new DebugSessionManager();
    try {
      const started = await dbg.execute({
        action: "start",
        adapter: "bun",
        adapterArgs: [adapterScript],
      });
      expect(started.isError).toBeFalsy();
      const startJson = JSON.parse(
        started.content[0]?.type === "text" ? started.content[0].text : "{}",
      ) as { debugId: string; initialized: boolean };
      expect(startJson.initialized).toBe(true);

      const bp = await dbg.execute({
        action: "request",
        debugId: startJson.debugId,
        command: "setBreakpoints",
        arguments: { source: { path: "app.ts" }, breakpoints: [{ line: 10 }] },
      });
      expect(bp.isError).toBeFalsy();
      expect(bp.content[0]?.type === "text" && bp.content[0].text).toContain('"verified": true');

      // Give event loop a tick for the stopped event
      await new Promise((r) => setTimeout(r, 30));
      const evs = await dbg.execute({ action: "events", debugId: startJson.debugId });
      expect(evs.content[0]?.type === "text" && evs.content[0].text).toContain('"event": "stopped"');

      const stopped = await dbg.execute({ action: "stop", debugId: startJson.debugId });
      expect(stopped.isError).toBeFalsy();
    } finally {
      await dbg.disposeAll();
    }
  });
});
