/**
 * Agent browser action benchmark: what the model receives (characters), how long each
 * action takes, CDP round trips and whether the result reflects the action.
 *
 *   bun packages/app/test/browser-actions.bench.ts [--runs 5] [--out temp/bench.json]
 *
 * Drives the `browser` tool against local fixture pages with a real headless Chromium
 * and a temporary data directory. Set MIRA_BENCH_BROWSER to pick the binary.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { CdpPipeConnection, CdpWebSocketConnection } from "../src/browser/cdp-pipe.ts";
import {
  BrowserService,
  createCoreBrowserToolProvider,
  LayeredConfigService,
  resolvePreferredBrowserBinary,
} from "../src/index.ts";

interface Step {
  readonly args: Readonly<Record<string, unknown>>;
  /** The tool result must contain one of these for the step to count as successful. */
  readonly expect?: string | readonly string[];
}

interface Fixture {
  readonly name: string;
  readonly route: string;
  readonly steps: readonly Step[];
}

interface Sample {
  readonly fixture: string;
  readonly step: number;
  readonly action: string;
  readonly chars: number;
  readonly ms: number;
  readonly cdp: number;
  readonly ok: boolean;
}

const page = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:sans-serif">${body}</body></html>`;

const paragraph = (i: number) =>
  `<p>Section ${i}. The quarterly report describes how the team handled incoming requests, which parts of the pipeline were slow, and what was changed to reduce the turnaround time. See <a href="/ref/${i}">reference ${i}</a>.</p>`;

const orderRows = Array.from(
  { length: 100 },
  (_, i) =>
    `<tr id="row-${i + 1}"><td>Order #${1000 + i + 1}</td><td>Customer ${i + 1}</td><td>pending</td><td><button onclick="view(${i + 1})">查看</button></td></tr>`,
).join("");

const ordersTable = `
<div id="detail">No order selected</div>
<table><tbody>${orderRows}</tbody></table>
<script>function view(n){document.getElementById('detail').textContent='Detail of order '+n;}</script>`;

const profileForm = (endpoint = "/api/save") => `
<form id="f" onsubmit="saveProfile(event)">
  <label>Name <input id="name" aria-label="Name"></label>
  <label>Email <input id="email" type="email" aria-label="Email"></label>
  <label>Password <input id="secret" type="password" aria-label="Password"></label>
  <label>Plan <select id="plan" aria-label="Plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
  <label><input id="news" type="checkbox" aria-label="Newsletter"> Newsletter</label>
  <button id="save" type="submit">Save profile</button>
</form>
<div id="status"></div>
<script>
async function saveProfile(e){
  e.preventDefault();
  document.getElementById('status').textContent='Saving';
  const res = await fetch('${endpoint}?name='+encodeURIComponent(document.getElementById('name').value));
  document.getElementById('status').textContent = await res.text();
}
</script>`;

/** A button whose click updates the page at once and runs `then`. */
const startButton = (then: string) =>
  `<button id="go" onclick="this.dataset.n=Number(this.dataset.n||0)+1;document.getElementById('out').textContent='Started '+this.dataset.n;${then}">Start</button><div id="out">Idle</div>`;

/** Changes its own text and style every 100ms, forever. */
const ticker = `<div id="clock">tick 0</div>
<script>let t=0;(function tick(){const c=document.getElementById('clock');c.textContent='tick '+(++t);c.style.opacity=t%2?'1':'.9';setTimeout(tick,100);})();</script>`;

const poller = `<div id="feed"></div>
<script>setInterval(async()=>{const r=await fetch('/api/poll');document.getElementById('feed').textContent=await r.text();},1000);</script>`;

const PAGES: Record<string, string> = {
  "/long-poll": page("Long poll", `<h1>Long poll</h1>${startButton("fetch('/api/hang')")}`),
  "/streaming": page(
    "Streaming",
    `<h1>Streaming</h1>${startButton("fetch('/api/stream').then(r=>r.text())")}`,
  ),
  "/plain-stream": page(
    "Plain stream",
    `<h1>Plain stream</h1>${startButton("fetch('/api/plain-stream').then(r=>r.text())")}`,
  ),
  "/slow-save": page("Slow save", `<h1>Slow save</h1>${profileForm("/api/slow-save")}`),
  "/mutating": page("Mutating", `<h1>Mutating</h1>${startButton("")}<input aria-label="Name" id="name">${ticker}`),
  "/polling": page("Polling", `<h1>Polling</h1>${startButton("")}<input aria-label="Name" id="name">${poller}`),
  "/active-save": page("Active save", `<h1>Active</h1>${profileForm()}${ticker}${poller}`),
  "/append": page(
    "Long page",
    `<h1>Log</h1><button id="append" onclick="const p=document.createElement('p');p.textContent='Appended entry '+(document.querySelectorAll('.added').length+1);p.className='added';document.body.append(p)">Add entry</button>${Array.from({ length: 120 }, (_, i) => paragraph(i + 1)).join("")}`,
  ),
  "/form": page("Profile form", `<h1>Edit profile</h1>${profileForm()}`),
  "/table": page("Orders", `<h1>Orders</h1>${ordersTable}`),
  "/article": page(
    "Long article",
    `<h1>Quarterly report</h1><button id="expand" onclick="document.getElementById('more').textContent='Appendix is now expanded'">Show appendix</button><div id="more"></div>${Array.from({ length: 60 }, (_, i) => paragraph(i + 1)).join("")}`,
  ),
  "/spa": page(
    "SPA",
    `<nav>${["home", "reports", "settings", "team"].map((v) => `<a id="nav-${v}" href="/spa/${v}" onclick="go(event,'${v}')">${v} tab</a>`).join(" ")}</nav>
<main id="view">Welcome home</main>
<script>
function go(e, v){
  e.preventDefault();
  history.pushState({}, '', '/spa/' + v);
  document.getElementById('view').textContent = 'Loading';
  setTimeout(() => {
    document.getElementById('view').innerHTML = '<h2>' + v + ' view rendered</h2><button id="act-' + v + '" onclick="this.textContent=\\'' + v + ' done\\'">Run ' + v + '</button>';
  }, 80);
}
</script>`,
  ),
  "/dialog": page(
    "Dialogs",
    `<h1>Dialogs</h1>
<button id="confirm" onclick="document.getElementById('out').textContent = confirm('Delete item?') ? 'Item deleted' : 'Kept'">Delete</button>
<button id="open-modal" onclick="openModal()">Open modal</button>
<div id="out">Nothing yet</div>
<div id="modal" role="dialog" style="display:none;position:fixed;top:40px;left:40px;background:#fff;border:1px solid #000;padding:24px;transition:opacity .15s;opacity:0">
  <p>Modal is open</p><button id="close-modal" onclick="closeModal()">Close modal</button>
</div>
<script>
function openModal(){const m=document.getElementById('modal');m.style.display='block';requestAnimationFrame(()=>m.style.opacity='1');}
function closeModal(){document.getElementById('modal').style.display='none';document.getElementById('out').textContent='Modal dismissed';}
</script>`,
  ),
  "/workbench": page(
    "Workbench",
    `<h1>Workbench</h1>${profileForm()}
<button id="help" onmouseover="document.getElementById('tip').textContent='Tooltip: orders refresh hourly'">Help</button><div id="tip"></div>
${ordersTable}${Array.from({ length: 12 }, (_, i) => paragraph(i + 1)).join("")}`,
  ),
};

const click = (target: string, expect?: string): Step => ({
  args: { action: "click", target },
  ...(expect ? { expect } : {}),
});
const fill = (target: string, value: string, expect: string = value): Step => ({
  args: { action: "fill", target, value },
  expect,
});

const starts: readonly Step[] = [1, 2, 3, 4].map((n) => click("#go", `Started ${n}`));
const activeSteps: readonly Step[] = [
  click("#go", "Started 1"),
  fill("#name", "Ada"),
  click("#go", "Started 2"),
  fill("#name", "Grace"),
  click("#go", "Started 3"),
  { args: { action: "press", key: "Tab" } },
];

const FIXTURES: readonly Fixture[] = [
  { name: "long-poll", route: "/long-poll", steps: starts },
  { name: "streaming", route: "/streaming", steps: starts },
  // A stream its content type does not give away.
  { name: "plain-stream", route: "/plain-stream", steps: starts },
  {
    name: "slow-save",
    route: "/slow-save",
    steps: [fill("#name", "Ada"), click("#save", "Saved Ada"), fill("#name", "Bo"), click("#save", "Saved Bo")],
  },
  { name: "mutating", route: "/mutating", steps: activeSteps },
  { name: "polling", route: "/polling", steps: activeSteps },
  {
    name: "active-save",
    route: "/active-save",
    steps: [fill("#name", "Ada"), click("#save", "Saved Ada"), fill("#name", "Bo"), click("#save", "Saved Bo")],
  },
  {
    // Changes past the cut of the full view must be shown or announced.
    name: "long-append",
    route: "/append",
    steps: [1, 2, 3].map((n): Step => ({
      args: { action: "click", target: "#append" },
      expect: [`Appended entry ${n}`, "not shown"],
    })),
  },
  {
    name: "form",
    route: "/form",
    steps: [
      fill("#name", "Ada Lovelace"),
      fill("#email", "ada@example.com"),
      { args: { action: "select", target: "#plan", value: "pro" }, expect: "pro" },
      click("#news"),
      click("#save", "Saved Ada Lovelace"),
    ],
  },
  {
    name: "table",
    route: "/table",
    steps: [
      click("#row-3 button", "Detail of order 3"),
      click("#row-57 button", "Detail of order 57"),
      click("#row-99 button", "Detail of order 99"),
    ],
  },
  {
    name: "article",
    route: "/article",
    steps: [
      { args: { action: "scroll", deltaY: 800 } },
      click("#expand", "Appendix is now expanded"),
      { args: { action: "scroll", deltaY: 800 } },
    ],
  },
  {
    name: "spa",
    route: "/spa",
    steps: [
      click("#nav-reports", "reports view rendered"),
      click("#act-reports", "reports done"),
      click("#nav-settings", "settings view rendered"),
      click("#nav-team", "team view rendered"),
    ],
  },
  {
    name: "dialog",
    route: "/dialog",
    steps: [
      click("#confirm", "Item deleted"),
      click("#open-modal", "Modal is open"),
      click("#close-modal", "Modal dismissed"),
    ],
  },
  {
    // 20 actions on one page, the case that makes repeated full snapshots expensive.
    name: "same-page-20",
    route: "/workbench",
    steps: [
      fill("#name", "Grace Hopper"),
      fill("#email", "grace@example.com"),
      { args: { action: "select", target: "#plan", value: "pro" }, expect: "pro" },
      click("#news"),
      click("#save", "Saved Grace Hopper"),
      { args: { action: "hover", target: "#help" }, expect: "Tooltip: orders refresh hourly" },
      click("#row-1 button", "Detail of order 1"),
      click("#row-2 button", "Detail of order 2"),
      click("#row-10 button", "Detail of order 10"),
      { args: { action: "scroll", deltaY: 600 } },
      click("#row-25 button", "Detail of order 25"),
      click("#row-40 button", "Detail of order 40"),
      { args: { action: "scroll", deltaY: -600 } },
      fill("#name", "Katherine Johnson"),
      click("#save", "Saved Katherine Johnson"),
      { args: { action: "press", key: "Tab" } },
      { args: { action: "select", target: "#plan", value: "free" }, expect: "free" },
      click("#row-77 button", "Detail of order 77"),
      fill("#email", "kj@example.com"),
      click("#row-100 button", "Detail of order 100"),
    ],
  },
];

let cdpCalls = 0;
for (const proto of [CdpPipeConnection.prototype, CdpWebSocketConnection.prototype]) {
  const send = proto.send;
  proto.send = function (this: unknown, ...args: Parameters<typeof send>) {
    cdpCalls += 1;
    return send.apply(this as never, args);
  } as typeof send;
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (rank - low);
}

function summarize(samples: readonly Sample[]) {
  const actions = samples.filter((s) => s.action !== "open");
  const ms = actions.map((s) => s.ms);
  return {
    actions: actions.length,
    medianMs: Math.round(percentile(ms, 50) * 10) / 10,
    p95Ms: Math.round(percentile(ms, 95) * 10) / 10,
    charsPerAction: Math.round(actions.reduce((n, s) => n + s.chars, 0) / (actions.length || 1)),
    totalChars: samples.reduce((n, s) => n + s.chars, 0),
    cdpPerAction: Math.round((actions.reduce((n, s) => n + s.cdp, 0) / (actions.length || 1)) * 10) / 10,
    success: samples.filter((s) => s.ok).length / (samples.length || 1),
  };
}

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const runs = Number(option("--runs") ?? 5);
  const out = option("--out");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-browser-bench-"));
  const miraHome = path.join(tmp, "mira-home");
  const projectDir = path.join(tmp, "project");
  fs.mkdirSync(miraHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const binary = process.env.MIRA_BENCH_BROWSER ?? resolvePreferredBrowserBinary(miraHome).binary;
  if (!binary) throw new Error("No Chromium binary found; set MIRA_BENCH_BROWSER.");

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Never answered, and answered but never finished.
    if (url.pathname === "/api/hang") return;
    if (url.pathname === "/api/stream" || url.pathname === "/api/plain-stream") {
      const type = url.pathname === "/api/stream" ? "text/event-stream" : "text/plain";
      res.writeHead(200, { "Content-Type": type });
      res.write("first chunk\n");
      return;
    }
    if (url.pathname === "/api/poll") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("feed steady");
      }, 100);
      return;
    }
    if (url.pathname === "/api/save" || url.pathname === "/api/slow-save") {
      setTimeout(
        () => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end(`Saved ${url.searchParams.get("name")}`);
        },
        url.pathname === "/api/save" ? 200 : 800,
      );
      return;
    }
    const body = PAGES[url.pathname];
    res.writeHead(body ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const kernel = createKernel();
  const service = new BrowserService({
    kernel,
    miraHome,
    configService: new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      miraHomeDir: miraHome,
      homeDir: tmp,
    }),
    getBinary: () => binary,
  });
  kernel.services.register("browser", service, "core");
  service.setGlobalRules([{ pattern: new URL(origin).host, policy: "allow" }]);
  const tool = createCoreBrowserToolProvider(kernel);

  const call = async (sessionId: string, args: Readonly<Record<string, unknown>>) => {
    const before = cdpCalls;
    const started = performance.now();
    const res = await tool.execute(
      { id: `bench-${sessionId}`, name: "browser", arguments: args },
      { cwd: projectDir, metadata: { sessionId } },
    );
    const ms = performance.now() - started;
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    return { text, ms, cdp: cdpCalls - before, error: Boolean(res.isError) };
  };

  const runFixture = async (fixture: Fixture, sessionId: string): Promise<Sample[]> => {
    const samples: Sample[] = [];
    const steps: readonly Step[] = [
      { args: { action: "open", url: `${origin}${fixture.route}` } },
      ...fixture.steps,
    ];
    for (const [index, step] of steps.entries()) {
      const r = await call(sessionId, step.args);
      const wanted = typeof step.expect === "string" ? [step.expect] : step.expect;
      const ok = !r.error && (!wanted || wanted.some((text) => r.text.includes(text)));
      if (r.error) console.error(`${fixture.name} step ${index}: ${r.text}`);
      samples.push({
        fixture: fixture.name,
        step: index,
        action: String(step.args.action),
        chars: r.text.length,
        ms: r.ms,
        cdp: r.cdp,
        ok,
      });
    }
    await service.closeTabsForSession(sessionId);
    return samples;
  };

  try {
    // One discarded pass so browser start-up is not charged to the first fixture.
    await runFixture(FIXTURES.find((f) => f.name === "form")!, "warmup");
    const samples: Sample[] = [];
    for (let run = 0; run < runs; run += 1) {
      for (const fixture of FIXTURES) {
        samples.push(...(await runFixture(fixture, `${fixture.name}-${run}`)));
      }
    }

    // The pointer glide only waits while someone watches the panel; it is measured on its own.
    const hub = service.frameHub;
    const viewers = hub.getViewerCount.bind(hub);
    hub.getViewerCount = () => 1;
    const watched = await runFixture(FIXTURES.find((f) => f.name === "table")!, "watched");
    hub.getViewerCount = viewers;

    const report = {
      runs,
      browser: binary,
      overall: summarize(samples),
      fixtures: Object.fromEntries(
        FIXTURES.map((f) => [f.name, summarize(samples.filter((s) => s.fixture === f.name))]),
      ),
      samePageFlowChars: Math.round(
        samples
          .filter((s) => s.fixture === "same-page-20" && s.action !== "open")
          .reduce((n, s) => n + s.chars, 0) / runs,
      ),
      watchedPanelTable: summarize(watched),
      failures: samples.filter((s) => !s.ok).map((s) => `${s.fixture}#${s.step} ${s.action}`),
      samples,
    };
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    }
    const { samples: _raw, ...summary } = report;
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await service.dispose();
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
