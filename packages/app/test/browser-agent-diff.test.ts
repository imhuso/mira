/**
 * What the agent's browser tool returns after actions, against a real Chromium.
 */
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  BrowserService,
  createCoreBrowserToolProvider,
  LayeredConfigService,
  resolvePreferredBrowserBinary,
} from "../src/index.ts";

const rows = Array.from(
  { length: 100 },
  (_, i) => `<tr><td>Order ${1000 + i}</td><td><button onclick="pick(${1000 + i})">View</button></td></tr>`,
).join("");

const PAGE = `<!doctype html><title>Orders</title>
<h1>Orders</h1>
<p>${"Steady paragraph of page text. ".repeat(40)}</p>
<label>Password <input type="password" aria-label="Password"></label>
<button id="add" onclick="document.getElementById('status').textContent='Added one'">Add</button>
<button id="drop" onclick="document.getElementById('status').textContent=''">Clear</button>
<button id="noop">Nothing</button>
<button id="autofill" onclick="document.querySelector('input[type=password]').value='hunter2-secret'">Autofill</button>
<button id="slow" onclick="fetch('/slow').then(r=>r.text()).then(t=>setTimeout(()=>{document.getElementById('status').textContent=t},60))">Load</button>
<button id="freeze" onclick="window.requestAnimationFrame=()=>0;document.getElementById('status').textContent='Frozen'">Freeze</button>
<button id="keep" onclick="window.held=window.setTimeout;window.heldLooksNative=String(window.setTimeout).includes('[native code]')">Keep timer</button>
<button id="use" onclick="held(()=>{document.getElementById('status').textContent='Held timer ran, native '+heldLooksNative+', restored '+(held!==window.setTimeout)},20)">Use timer</button>
<button id="later" onclick="Promise.resolve().then(()=>setTimeout(()=>{document.getElementById('status').textContent='Deferred render'},300))">Defer</button>
<button id="save" onclick="fetch('/save').then(r=>r.text()).then(t=>{document.getElementById('status').textContent=t})">Save</button>
<button id="poll" onclick="this.dataset.n=Number(this.dataset.n||0)+1;document.getElementById('status').textContent='Polling '+this.dataset.n;fetch('/hang')">Poll</button>
<button id="post" onclick="fetch('/slow-post',{method:'POST'})">Post</button>
<a href="/next">Next page</a>
<div id="status"></div>
<div id="detail"></div>
<table>${rows}</table>
<script>function pick(n){document.getElementById('detail').textContent='Picked order '+n;}</script>`;

describe("browser tool page updates", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-browser-diff-"));
  const binary = resolvePreferredBrowserBinary(tmp).binary;
  let server: http.Server;
  let service: BrowserService;
  let call: (sessionId: string, args: Record<string, unknown>) => Promise<string>;
  let origin = "";
  let saves = 0;

  beforeAll(async () => {
    // Real delays: the server and page run against Chromium's clock, out of reach of fake timers.
    server = http.createServer((req, res) => {
      if (req.url === "/slow") {
        setTimeout(() => res.end("Loaded after delay"), 250);
        return;
      }
      if (req.url === "/save") {
        const n = ++saves;
        setTimeout(() => res.end(`Saved ${n}`), 800);
        return;
      }
      if (req.url === "/hang") return;
      if (req.url === "/slow-post") {
        setTimeout(() => res.end("Posted"), 2_500);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(req.url === "/next" ? "<!doctype html><title>Next</title><h1>Second page</h1>" : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${address.port}`;

    const kernel = createKernel();
    service = new BrowserService({
      kernel,
      miraHome: tmp,
      configService: new LayeredConfigService({
        globalConfigPath: path.join(tmp, "config.yml"),
        miraHomeDir: tmp,
        homeDir: tmp,
      }),
      getBinary: () => binary,
    });
    kernel.services.register("browser", service, "core");
    service.setGlobalRules([{ pattern: `127.0.0.1:${address.port}`, policy: "allow" }]);
    const tool = createCoreBrowserToolProvider(kernel);
    call = async (sessionId, args) => {
      const res = await tool.execute(
        { id: "t", name: "browser", arguments: args },
        { cwd: tmp, metadata: { sessionId } },
      );
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      if (res.isError) throw new Error(text);
      return text;
    };
  }, 60_000);

  afterAll(async () => {
    await service?.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(!binary)("reports additions, removals, no change, secrets redacted and navigation", async () => {
    const opened = await call("a", { action: "open", url: `${origin}/` });
    expect(opened).toContain("Steady paragraph");
    // Same-named buttons stay tellable apart and the rest is counted, not listed.
    expect(opened).toContain('[button] "View" x100, by row:');
    expect(opened).toMatch(/@e\d+ Order 1000/);
    expect(opened).toContain("88 more like this");

    const added = await call("a", { action: "click", target: "#add" });
    expect(added).toContain("+ Added one");
    expect(added).not.toContain("Steady paragraph");

    const removed = await call("a", { action: "click", target: "#drop" });
    expect(removed).toContain("- Added one");

    expect(await call("a", { action: "click", target: "#noop" })).toContain("No change");

    // As a password manager would: the agent itself may not type into the field.
    const filled = await call("a", { action: "click", target: "#autofill" });
    expect(filled).toContain("[REDACTED]");
    expect(filled).not.toContain("hunter2-secret");

    // An element left out of the list is found by filtering, and its ref works.
    const found = await call("a", { action: "snapshot", text: "Order 1077" });
    const ref = /(@e\d+) \[button\] "View" \[in: Order 1077\]/.exec(found)?.[1];
    expect(ref).toBeDefined();
    expect(await call("a", { action: "click", target: ref })).toContain("+ Picked order 1077");

    const next = await call("a", { action: "click", target: 'a[href="/next"]' });
    expect(next).toContain("Second page");
    expect(next).not.toContain("Changes since");
  }, 60_000);

  it.skipIf(!binary)("diffs each session against its own last view, including others' changes", async () => {
    const tabLine = await call("b", { action: "open", url: `${origin}/` });
    const tabId = /\[tab: (\S+)/.exec(tabLine)?.[1];
    expect(tabId).toBeDefined();
    await call("b", { action: "click", target: "#add" });
    // Changed behind the session's back, as a person using the page would.
    await service.performAction({ action: "click", tabId, target: "#drop" });
    const after = await call("b", { action: "click", target: "#noop" });
    expect(after).toContain("- Added one");
  }, 60_000);

  it.skipIf(!binary)("leaves timer references the page kept during an action working", async () => {
    await call("d", { action: "open", url: `${origin}/` });
    await call("d", { action: "click", target: "#keep" });
    expect(await call("d", { action: "click", target: "#use" })).toContain(
      "+ Held timer ran, native true, restored true",
    );
    expect(await call("d", { action: "click", target: "#later" })).toContain("+ Deferred render");
  }, 60_000);

  it.skipIf(!binary)("waits for a slow endpoint each time", async () => {
    await call("e", { action: "open", url: `${origin}/` });
    for (const n of [1, 2]) {
      const saved = await call("e", { action: "click", target: "#save" });
      expect(saved).toContain(`+ Saved ${n}`);
      expect(saved).not.toContain("have not returned");
    }
  }, 60_000);

  it.skipIf(!binary)("says once that it gave up on a request, then stops waiting for it", async () => {
    await call("f", { action: "open", url: `${origin}/` });
    expect(await call("f", { action: "click", target: "#poll" })).toContain("have not returned");
    const started = Date.now();
    const again = await call("f", { action: "click", target: "#poll" });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(again).toContain("+ Polling 2");
    expect(again).not.toContain("have not returned");
  }, 60_000);

  it.skipIf(!binary)("says so every time a write request has not returned", async () => {
    await call("g", { action: "open", url: `${origin}/` });
    for (let n = 0; n < 2; n += 1) {
      expect(await call("g", { action: "click", target: "#post" })).toContain("have not returned");
    }
  }, 60_000);

  it.skipIf(!binary)("waits for a delayed update and returns when the page stops painting", async () => {
    await call("c", { action: "open", url: `${origin}/` });
    expect(await call("c", { action: "click", target: "#slow" })).toContain("+ Loaded after delay");
    expect(await call("c", { action: "click", target: "#freeze" })).toContain("+ Frozen");
    const started = Date.now();
    await call("c", { action: "click", target: "#noop" });
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);
});
