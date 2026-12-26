import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as https from "node:https";
import { promisify } from "node:util";
import type {
  BrowserEnvironmentCheck,
  BrowserEnvironmentView,
  BrowserExitView,
  BrowserFingerprintView,
  BrowserNetworkRoute,
} from "@mira/ui-api";
import type { DnsResolverFn } from "./egress-proxy.ts";

const CLOUDFLARE_HOST = "www.cloudflare.com";
const REQUEST_TIMEOUT_MS = 6_000;

/** Runs in the page. Gathers WebRTC candidates without contacting any STUN server. */
export const FINGERPRINT_EXPRESSION = `(async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 220; canvas.height = 40;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.font = "16px Arial";
    ctx.fillStyle = "#f60"; ctx.fillRect(90, 4, 60, 22);
    ctx.fillStyle = "#069"; ctx.fillText("Mira \u6d4f\u89c8\u5668 123", 4, 24);
  }
  const gl = document.createElement("canvas").getContext("webgl");
  const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
  const leaked = new Set();
  try {
    const pc = new RTCPeerConnection();
    pc.createDataChannel("probe");
    await new Promise((resolve) => {
      setTimeout(resolve, 800);
      pc.onicecandidate = (e) => {
        if (!e.candidate) return resolve();
        const address = e.candidate.address;
        if (address && !address.endsWith(".local")) leaked.add(address);
      };
      pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(resolve);
    });
    pc.close();
  } catch {}
  return JSON.stringify({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    languages: [...navigator.languages],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    webdriver: navigator.webdriver === true,
    cpuCores: navigator.hardwareConcurrency,
    screen: screen.width + "x" + screen.height + "@" + devicePixelRatio,
    renderer: info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "",
    webrtcAddresses: [...leaked],
    canvas: canvas.toDataURL(),
  });
})()`;

export function parseFingerprint(raw: string): BrowserFingerprintView {
  const { canvas, ...page } = JSON.parse(raw) as Omit<BrowserFingerprintView, "id"> & {
    readonly canvas: string;
  };
  const id = createHash("sha256")
    .update(
      JSON.stringify([
        page.userAgent,
        page.platform,
        page.languages,
        page.timezone,
        page.cpuCores,
        page.screen,
        page.renderer,
        canvas,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  return { id, ...page };
}

function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { agent: false, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("error", reject);
        res.on("end", () =>
          res.statusCode === 200 ? resolve(body) : reject(new Error(`HTTP ${res.statusCode}`)),
        );
      },
    );
    req.on("error", reject);
  });
}

async function readSystemProxy(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const { stdout } = await promisify(execFile)("/usr/sbin/scutil", ["--proxy"], { timeout: 2_000 });
  if (!/HTTPSEnable : 1/.test(stdout)) return undefined;
  const host = /HTTPSProxy : (\S+)/.exec(stdout)?.[1];
  const port = /HTTPSPort : (\d+)/.exec(stdout)?.[1];
  return host && port ? `${host}:${port}` : undefined;
}

export interface NetworkProbes {
  readonly resolve: DnsResolverFn;
  readonly fetchText?: (url: string) => Promise<string>;
  readonly readSystemProxy?: () => Promise<string | undefined>;
}

/**
 * Looks up exits from Core with direct connections, the way EgressProxy connects, so
 * the result matches the browser without marking its context as having visited the web.
 */
export async function inspectNetwork(
  probes: NetworkProbes,
): Promise<BrowserEnvironmentView["network"]> {
  const get = probes.fetchText ?? fetchText;
  const [exit, cloudflare, addresses, systemProxy] = await Promise.all([
    get("https://ipinfo.io/json")
      .then((body): BrowserExitView | undefined => {
        const d = JSON.parse(body) as Record<string, string | undefined>;
        if (!d.ip) return undefined;
        return {
          ip: d.ip,
          country: d.country,
          region: d.region,
          city: d.city,
          organization: d.org,
          timezone: d.timezone,
        };
      })
      .catch(() => undefined),
    get(`https://${CLOUDFLARE_HOST}/cdn-cgi/trace`)
      .then((body): BrowserExitView | undefined => {
        const d = new Map(
          body.split("\n").map((line) => {
            const at = line.indexOf("=");
            return [line.slice(0, at), line.slice(at + 1)] as const;
          }),
        );
        const ip = d.get("ip");
        return ip ? { ip, country: d.get("loc") } : undefined;
      })
      .catch(() => undefined),
    probes.resolve(CLOUDFLARE_HOST).catch((): readonly string[] => []),
    (probes.readSystemProxy ?? readSystemProxy)().catch(() => undefined),
  ]);
  // 198.18.0.0/15 is what local proxy tools hand out when they capture all traffic.
  const route: BrowserNetworkRoute = addresses.some((ip) => /^198\.1[89]\./.test(ip))
    ? "tunnel"
    : systemProxy
      ? "proxy-bypassed"
      : "direct";
  return { route, systemProxy, exit, cloudflare };
}

function utcOffset(timeZone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" })
      .formatToParts()
      .find((p) => p.type === "timeZoneName")?.value;
  } catch {
    return undefined;
  }
}

export function evaluateEnvironment(
  network: BrowserEnvironmentView["network"],
  fingerprint: BrowserFingerprintView | undefined,
): readonly BrowserEnvironmentCheck[] {
  const { exit, cloudflare, route } = network;
  const checks: BrowserEnvironmentCheck[] = [
    { id: "route", status: route === "proxy-bypassed" ? "warn" : "pass" },
    {
      id: "exit",
      status:
        !exit?.country || !cloudflare?.country
          ? "unknown"
          : exit.country === cloudflare.country
            ? "pass"
            : "warn",
    },
  ];
  if (!fingerprint) return checks;
  const exitOffset = exit?.timezone ? utcOffset(exit.timezone) : undefined;
  checks.push(
    {
      id: "timezone",
      status: !exitOffset
        ? "unknown"
        : exitOffset === utcOffset(fingerprint.timezone)
          ? "pass"
          : "warn",
    },
    { id: "automation", status: fingerprint.webdriver ? "warn" : "pass" },
    { id: "headless", status: /HeadlessChrome/.test(fingerprint.userAgent) ? "warn" : "pass" },
    {
      id: "graphics",
      status: !fingerprint.renderer
        ? "unknown"
        : /SwiftShader|llvmpipe/i.test(fingerprint.renderer)
          ? "warn"
          : "pass",
    },
    { id: "webrtc", status: fingerprint.webrtcAddresses.length > 0 ? "warn" : "pass" },
  );
  return checks;
}
