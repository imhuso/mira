import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime } from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { mimeTypeFor, resolveDesktopDistDir } from "../src/desktop-static.ts";
import { startCore } from "../src/index.ts";
import { buildRemoteSelfOrigin, isAllowedOrigin } from "../src/ws-server.ts";

function stubRuntime(): AgentRuntime {
  return {
    id: "stub",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
    supportedApis() {
      return [];
    },
  };
}

async function pickFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function wsUpgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error("unexpected open"));
    });
    ws.once("error", () => {});
  });
}

function wsConnectOpens(url: string, headers?: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => {
      ws.close();
      resolve(true);
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(false);
    });
    ws.once("error", () => {
      resolve(false);
    });
  });
}

describe("remote listener /app/* static hosting", () => {
  it("maps MIME types", () => {
    expect(mimeTypeFor("a.html")).toMatch(/^text\/html/);
    expect(mimeTypeFor("a.js")).toMatch(/^text\/javascript/);
    expect(mimeTypeFor("a.css")).toMatch(/^text\/css/);
    expect(mimeTypeFor("a.svg")).toBe("image/svg+xml");
    expect(mimeTypeFor("a.png")).toBe("image/png");
    expect(mimeTypeFor("a.woff2")).toBe("font/woff2");
    expect(mimeTypeFor("a.json")).toMatch(/^application\/json/);
    expect(mimeTypeFor("a.ico")).toBe("image/x-icon");
  });

  it("prefers MIRA_DESKTOP_DIST and returns null when it is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-dist-"));
    try {
      expect(resolveDesktopDistDir({ MIRA_DESKTOP_DIST: dir }, "/nope/mira-core")).toBe(dir);
      expect(
        resolveDesktopDistDir({ MIRA_DESKTOP_DIST: join(dir, "missing") }, "/nope/mira-core"),
      ).toBeNull();
      await mkdir(join(dir, "v1", "desktop-dist"), { recursive: true });
      expect(resolveDesktopDistDir({}, join(dir, "v1", "mira-core"))).toBe(
        join(dir, "v1", "desktop-dist"),
      );
      if (process.platform !== "win32") {
        const helperCore = join(dir, "v1", "Mira Core.app", "Contents", "MacOS", "mira-core");
        expect(resolveDesktopDistDir({}, helperCore)).toBe(join(dir, "v1", "desktop-dist"));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("computes same-origin allowlist for Tailscale IPv4 and IPv6 remote listeners", () => {
    const v4Origin = buildRemoteSelfOrigin("100.100.1.10", 43191);
    expect(v4Origin).toBe("http://100.100.1.10:43191");
    expect(isAllowedOrigin(v4Origin)).toBe(false);
    expect(isAllowedOrigin(v4Origin, [v4Origin])).toBe(true);
    expect(isAllowedOrigin("https://evil.example", [v4Origin])).toBe(false);

    const v6Origin = buildRemoteSelfOrigin("fd7a:115c:a1e0::9a01:64b", 43191);
    expect(v6Origin).toBe("http://[fd7a:115c:a1e0::9a01:64b]:43191");
    expect(isAllowedOrigin(v6Origin)).toBe(false);
    expect(isAllowedOrigin(v6Origin, [v6Origin])).toBe(true);
    expect(isAllowedOrigin("http://[fd7a:115c:a1e0::9a01:64b]:9999", [v6Origin])).toBe(false);
  });

  it("allows Electron packaged and dev origins only for contract hosts", () => {
    expect(isAllowedOrigin("mira-app://localhost")).toBe(true);
    expect(isAllowedOrigin("http://localhost:1520")).toBe(true);
    expect(isAllowedOrigin("mira-app://evil.example")).toBe(false);
    expect(isAllowedOrigin("mira-app://localhost:1234")).toBe(false);
    expect(isAllowedOrigin("mira-app://localhost.evil")).toBe(false);
  });

  it("serves index/assets without token, enforces CSP & realpath, and checks /ws Origin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-remote-app-"));
    const dist = join(dir, "dist");
    const outsideSecret = join(dir, "outside-secret.txt");
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(outsideSecret, "top-secret");
    await writeFile(
      join(dist, "index.html"),
      [
        "<!doctype html>",
        '<html lang="en"><head>',
        '<link rel="icon" type="image/svg+xml" href="./favicon.svg" />',
        '<link rel="stylesheet" crossorigin href="./assets/index-abc123.css" />',
        '<script type="module" crossorigin src="./assets/index-abc123.js"></script>',
        '<title>Mira</title></head><body><div id="root"></div></body></html>',
      ].join(""),
    );
    await writeFile(join(dist, "assets", "index-abc123.js"), "console.log(1)");
    await writeFile(join(dist, "assets", "index-abc123.css"), "body{}");
    await writeFile(join(dist, "favicon.svg"), "<svg/>");
    await symlink(outsideSecret, join(dist, "assets", "leak.txt"));

    const prevHome = process.env.MIRA_HOME;
    const prevDist = process.env.MIRA_DESKTOP_DIST;
    process.env.MIRA_HOME = dir;
    process.env.MIRA_DESKTOP_DIST = dist;

    const handle = await startCore({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      runFilePath: join(dir, "run", "core.json"),
      storePath: join(dir, "state.sqlite"),
      miraConfigPath: join(dir, "config.yml"),
      configPath: join(dir, "plugins.yml"),
      runtime: stubRuntime(),
    });

    try {
      let status = (await handle.router.dispatch("remote.enable", {
        bind: "127.0.0.1",
        port: await pickFreePort(),
      })) as { listening: boolean; listeningPort: number | null };
      if (!status.listening) {
        status = (await handle.router.dispatch("remote.enable", {
          bind: "127.0.0.1",
          port: await pickFreePort(),
        })) as typeof status;
      }
      expect(status.listening).toBe(true);
      const base = `http://127.0.0.1:${status.listeningPort}`;

      const redirect = await fetch(`${base}/app`, { redirect: "manual" });
      expect(redirect.status).toBe(301);
      expect(redirect.headers.get("location")).toBe("/app/");

      const appPageUrl = `${base}/app/?client=ios`;
      const index = await fetch(appPageUrl);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toMatch(/^text\/html/);
      expect(index.headers.get("cache-control")).toBe("no-cache");
      const csp = index.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("connect-src 'self' ws: http:");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      const html = await index.text();
      expect(html).toContain("<title>Mira</title>");

      // Verify relative asset URLs from Vite `base: "./"` resolve cleanly under `/app/`.
      const refs = [...html.matchAll(/(?:src|href)="(\.\/[^"]+)"/g)].map((m) => m[1]!);
      expect(refs).toEqual([
        "./favicon.svg",
        "./assets/index-abc123.css",
        "./assets/index-abc123.js",
      ]);
      for (const ref of refs) {
        const assetRes = await fetch(new URL(ref, appPageUrl));
        expect(assetRes.status).toBe(200);
      }

      const frame = await fetch(`${base}/artifact-frame`);
      expect(frame.status).toBe(200);
      const frameCsp = frame.headers.get("content-security-policy") ?? "";
      expect(frameCsp).toContain("sandbox allow-scripts;");
      expect(frameCsp).toContain("default-src 'none'");
      expect(frameCsp).not.toContain("allow-same-origin");

      const js = await fetch(`${base}/app/assets/index-abc123.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(js.headers.get("cache-control")).toContain("immutable");

      const css = await fetch(`${base}/app/assets/index-abc123.css`);
      expect(css.headers.get("content-type")).toMatch(/^text\/css/);

      const svg = await fetch(`${base}/app/favicon.svg`);
      expect(svg.headers.get("content-type")).toBe("image/svg+xml");

      const spa = await fetch(`${base}/app/sessions/abc`);
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("<title>Mira</title>");

      expect((await fetch(`${base}/app/assets/missing.js`)).status).toBe(404);
      expect((await fetch(`${base}/app/..%2f..%2fetc%2fpasswd`)).status).not.toBe(200);
      // Symlink escaping dist root must be rejected (P2-6).
      expect((await fetch(`${base}/app/assets/leak.txt`)).status).toBe(404);

      const wsUrl = `ws://127.0.0.1:${status.listeningPort}/ws`;
      expect(await wsUpgradeStatus(wsUrl)).toBe(401);

      // Pair a device so we can verify /ws Origin checks end-to-end.
      const pairStart = (await handle.router.dispatch("device.pair.begin", {})) as {
        code: string;
      };
      const pairRes = await fetch(`${base}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pairStart.code, name: "Test iPhone", platform: "ios" }),
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as { token: string };

      // Same-origin WS upgrade succeeds; third-party Origin is rejected with 403.
      expect(
        await wsConnectOpens(`${wsUrl}?token=${encodeURIComponent(paired.token)}`, {
          Origin: base,
        }),
      ).toBe(true);
      expect(
        await wsUpgradeStatus(`${wsUrl}?token=${encodeURIComponent(paired.token)}`, {
          Origin: "https://evil.example",
        }),
      ).toBe(403);
    } finally {
      await handle.dispose();
      if (prevHome === undefined) delete process.env.MIRA_HOME;
      else process.env.MIRA_HOME = prevHome;
      if (prevDist === undefined) delete process.env.MIRA_DESKTOP_DIST;
      else process.env.MIRA_DESKTOP_DIST = prevDist;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
