/**
 * Static hosting of the desktop front-end build (`apps/desktop/dist`) on the
 * remote listener under `/app/*`, so the native iOS shell can load the same UI
 * inside a WKWebView. Assets are plain JS/CSS and require no token; all data
 * access still goes through the token-guarded `/ws` endpoint.
 */
import { existsSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { coreEntryPath } from "@mira/app";

const MAX_REAL_ROOT_CACHE_ENTRIES = 32;
const realRootCache = new Map<string, string>();

async function resolveCachedRealRoot(root: string): Promise<string | null> {
  const cached = realRootCache.get(root);
  if (cached !== undefined) return cached;
  try {
    const resolved = await realpath(root);
    if (realRootCache.size >= MAX_REAL_ROOT_CACHE_ENTRIES) {
      const oldest = realRootCache.keys().next().value;
      if (oldest !== undefined) realRootCache.delete(oldest);
    }
    realRootCache.set(root, resolved);
    return resolved;
  } catch {
    return null;
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

const DESKTOP_HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: http:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

export function mimeTypeFor(filePath: string): string {
  return MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the desktop front-end dist directory.
 * Order: `MIRA_DESKTOP_DIST` env > `desktop-dist/` next to the executable
 * (versioned Core directory) > repository `apps/desktop/dist` (development).
 */
export function resolveDesktopDistDir(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string | null {
  const fromEnv = env.MIRA_DESKTOP_DIST?.trim();
  if (fromEnv) {
    return isDir(fromEnv) ? path.resolve(fromEnv) : null;
  }
  const besideExe = path.join(path.dirname(coreEntryPath(execPath)), "desktop-dist");
  if (isDir(besideExe)) return besideExe;
  const repoDist = path.resolve(import.meta.dirname, "..", "..", "desktop", "dist");
  if (existsSync(path.join(repoDist, "index.html"))) return repoDist;
  return null;
}

/**
 * Handle `GET|HEAD /app` and `/app/*`. Returns `true` when the request was handled.
 */
export async function serveDesktopStatic(
  req: IncomingMessage,
  res: ServerResponse,
  distDir: string | null,
): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    return false;
  }
  const pathname = url.pathname;
  if (pathname !== "/app" && !pathname.startsWith("/app/")) return false;

  if (pathname === "/app") {
    res.writeHead(301, { location: `/app/${url.search}` });
    res.end();
    return true;
  }

  if (!distDir) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Front-end bundle not available");
    return true;
  }

  let rel: string;
  try {
    rel = decodeURIComponent(pathname.slice("/app/".length));
  } catch {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return true;
  }
  const root = path.resolve(distDir);
  const realRoot = await resolveCachedRealRoot(root);
  if (!realRoot) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Front-end bundle not available");
    return true;
  }

  let target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }

  let isFile = false;
  try {
    isFile = (await stat(target)).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    // Missing asset files are real 404s; other paths fall back to the SPA entry.
    if (rel.startsWith("assets/") || (path.extname(rel) !== "" && !rel.endsWith(".html"))) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return true;
    }
    target = path.join(root, "index.html");
  }

  let realTarget: string;
  try {
    realTarget = await realpath(target);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }

  let body: Buffer;
  try {
    body = await readFile(realTarget);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }
  const relTarget = path.relative(realRoot, realTarget).split(path.sep).join("/");
  const cacheControl = relTarget.startsWith("assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  const contentType = mimeTypeFor(realTarget);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "content-length": String(body.length),
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
  };
  if (contentType.startsWith("text/html")) {
    headers["content-security-policy"] = DESKTOP_HTML_CSP;
  }
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}
