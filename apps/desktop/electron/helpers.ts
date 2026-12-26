import * as fs from "node:fs";
import * as path from "node:path";
import { PACKAGED_SCHEME, REPLACE_INSTANCE_ARG } from "./contracts.ts";

const MAX_DEEP_LINK_LEN = 4096;

export type ThemeMode = "light" | "dark" | "system";

export interface ParsedLaunchArgs {
  readonly replaceInstance: boolean;
  readonly deepLinks: string[];
  readonly focus: boolean;
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isSupportedDeepLink(uri: string): boolean {
  const lower = uri.toLowerCase();
  return lower.startsWith("mira://") || lower.startsWith("mira-dev://");
}

export function sanitizeDeepLinks(rawUrls: Iterable<string>): string[] {
  const valid: string[] = [];
  for (const raw of rawUrls) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= MAX_DEEP_LINK_LEN &&
      !hasControlChars(trimmed) &&
      isSupportedDeepLink(trimmed)
    ) {
      valid.push(trimmed);
    }
  }
  return valid;
}

/**
 * Matches `single_instance.rs::parse_launch_args`.
 */
export function parseLaunchArgs(args: Iterable<string>): ParsedLaunchArgs {
  let replaceInstance = false;
  let minimized = false;
  const deepLinks: string[] = [];

  for (const raw of args) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed === REPLACE_INSTANCE_ARG) {
      replaceInstance = true;
    } else if (trimmed === "--minimized" || trimmed === "--hidden") {
      minimized = true;
    } else if (
      trimmed.length <= MAX_DEEP_LINK_LEN &&
      !hasControlChars(trimmed) &&
      isSupportedDeepLink(trimmed)
    ) {
      deepLinks.push(trimmed);
    }
  }

  const focus = !minimized || deepLinks.length > 0;
  return { replaceInstance, deepLinks, focus };
}

/**
 * Matches `lib.rs::should_start_minimized_from_args`.
 */
export function shouldStartMinimizedFromArgs(args: Iterable<string>): boolean {
  let minimized = false;
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    const trimmed = arg.trim();
    if (trimmed === "--minimized" || trimmed === "--hidden") {
      minimized = true;
    } else if (
      trimmed.length > 0 &&
      trimmed.length <= MAX_DEEP_LINK_LEN &&
      !hasControlChars(trimmed) &&
      isSupportedDeepLink(trimmed)
    ) {
      return false;
    }
  }
  return minimized;
}

/**
 * Matches `lib.rs::parse_theme_mode_from_mira_config_yaml`.
 */
export function parseThemeModeFromMiraConfigYaml(raw: string): ThemeMode | null {
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0 || /^\s/.test(line)) {
      continue;
    }
    if (!line.startsWith("theme:")) {
      continue;
    }
    const rest = line.slice("theme:".length);
    let valueBuf = "";
    let inSingle = false;
    let inDouble = false;
    for (const ch of rest) {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        valueBuf += ch;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        valueBuf += ch;
      } else if (ch === "#" && !inSingle && !inDouble) {
        break;
      } else {
        valueBuf += ch;
      }
    }
    const trimmed = valueBuf.trim();
    const unquoted =
      trimmed.length >= 2 &&
      ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'")))
        ? trimmed.slice(1, -1)
        : trimmed;
    switch (unquoted.trim().toLowerCase()) {
      case "light":
        return "light";
      case "dark":
        return "dark";
      case "system":
        return "system";
      default:
        return null;
    }
  }
  return null;
}

export function formatBrowserPopoutTitle(title?: string | null): string {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return trimmed.length > 0 ? `Mira Browser — ${trimmed}` : "Mira Browser";
}

export function sanitizePopoutTabId(raw: string): string {
  let out = "";
  for (const ch of raw) {
    if (/[A-Za-z0-9\-_.]/.test(ch)) {
      out += ch;
    }
  }
  return out;
}

export function validateRevealPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || hasControlChars(trimmed)) {
    return { ok: false, error: "Invalid path" };
  }
  if (platform !== "darwin" && platform !== "win32") {
    if (trimmed.toLowerCase().includes("://") || !fs.existsSync(trimmed)) {
      return { ok: false, error: "Path does not exist" };
    }
  }
  return { ok: true, path: trimmed };
}

export function validateExternalUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    hasControlChars(trimmed) ||
    !(lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:"))
  ) {
    return { ok: false, error: "Unsupported or unsafe external URL" };
  }
  return { ok: true, url: trimmed };
}

export function escapeAppleScriptString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, " ").replace(/\n/g, " ");
}

/**
 * Extracts local file paths from an XML plist (`NSFilenamesPboardType`) or
 * `public.file-url` string read from the macOS pasteboard.
 */
export function parsePlistFilePaths(xml: string): string[] {
  const paths: string[] = [];
  const regex = /<string>([\s\S]*?)<\/string>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const raw = (match[1] ?? "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .trim();
    if (raw.length > 0) {
      paths.push(raw);
    }
  }
  return paths;
}

export function parseFileUrlToPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim().replace(/\0+$/, "");
  if (!trimmed.toLowerCase().startsWith("file://")) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "file:") {
      return null;
    }
    const decoded = decodeURIComponent(parsed.pathname);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function resolveUserHomeDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidate = env.HOME ?? env.USERPROFILE;
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves the OS app-data directory for packaged Electron. On macOS, Foundation's
 * `app.getPath("appData")` ignores an overridden `HOME` env var (reading `getpwuid()`),
 * so when `HOME` explicitly differs from the account home directory, honor
 * `$HOME/Library/Application Support` so isolated test runs never touch the real profile.
 */
export function resolvePackagedAppDataDir(
  systemAppDataDir: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly osHomeDir?: string;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === "darwin") {
    const envHome = env.HOME?.trim();
    const osHome = options.osHomeDir?.trim();
    if (envHome && osHome && path.resolve(envHome) !== path.resolve(osHome)) {
      return path.join(envHome, "Library", "Application Support");
    }
  }
  return systemAppDataDir;
}

export function resolveMiraHomeDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.MIRA_HOME?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const home = resolveUserHomeDir(env);
  return home ? path.join(home, ".mira") : null;
}

export function isDefaultMiraHome(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicitRun = env.MIRA_RUN_FILE?.trim();
  if (explicitRun && explicitRun.length > 0) {
    return false;
  }
  const userHome = resolveUserHomeDir(env);
  const miraHome = resolveMiraHomeDir(env);
  if (!userHome || !miraHome) {
    return false;
  }
  const defaultHome = path.join(userHome, ".mira");
  try {
    return fs.realpathSync(miraHome) === fs.realpathSync(defaultHome);
  } catch {
    return path.resolve(miraHome) === path.resolve(defaultHome);
  }
}

export function resolveCoreRunFilePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.MIRA_RUN_FILE?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const miraHome = resolveMiraHomeDir(env);
  return miraHome ? path.join(miraHome, "run", "core.json") : null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const PACKAGED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:* ws://localhost:* http://localhost:*; frame-src http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

export type PackagedAssetResolution =
  | { readonly ok: true; readonly filePath: string; readonly ext: string }
  | { readonly ok: false; readonly status: 400 | 403 | 404; readonly message: string };

/**
 * Resolves a `mira-app://localhost/...` request URL strictly inside `realDistRoot`,
 * rejecting wrong host/port, malformed percent-encoding, NUL bytes, path traversal,
 * and symlink escapes. Falls back to `index.html` only for extensionless SPA routes.
 */
export function resolvePackagedAssetPath(
  requestUrl: string,
  expectedHost: string,
  realDistRoot: string,
): PackagedAssetResolution {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return { ok: false, status: 400, message: "Bad Request" };
  }
  if (
    url.protocol !== `${PACKAGED_SCHEME}:` ||
    url.username !== "" ||
    url.password !== "" ||
    url.hostname !== expectedHost ||
    url.port !== ""
  ) {
    return { ok: false, status: 403, message: "Forbidden" };
  }

  // Inspect the raw path before WHATWG dot-segment normalization so `/../` and `/%2e%2e/`
  // are explicitly rejected with 403 instead of silently collapsing into an SPA route.
  const schemeSep = requestUrl.indexOf("://");
  if (schemeSep >= 0) {
    const afterHost = requestUrl.slice(schemeSep + 3);
    const pathStart = afterHost.search(/[/?#]/);
    if (pathStart >= 0 && afterHost[pathStart] === "/") {
      const rawTail = afterHost.slice(pathStart);
      const rawEnd = rawTail.search(/[?#]/);
      const rawPath = rawEnd >= 0 ? rawTail.slice(0, rawEnd) : rawTail;
      let decodedRawPath: string;
      try {
        decodedRawPath = decodeURIComponent(rawPath);
      } catch {
        return { ok: false, status: 400, message: "Bad Request" };
      }
      if (decodedRawPath.includes("\0")) {
        return { ok: false, status: 400, message: "Bad Request" };
      }
      if (decodedRawPath.replace(/\\/g, "/").split("/").includes("..")) {
        return { ok: false, status: 403, message: "Forbidden" };
      }
    }
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return { ok: false, status: 400, message: "Bad Request" };
  }
  if (decodedPath.includes("\0")) {
    return { ok: false, status: 400, message: "Bad Request" };
  }

  const normalizedRel = decodedPath.replace(/\\/g, "/");
  if (normalizedRel.split("/").includes("..")) {
    return { ok: false, status: 403, message: "Forbidden" };
  }
  const rel =
    normalizedRel === "/" || normalizedRel === "" ? "index.html" : normalizedRel.replace(/^\/+/, "");
  const candidate = path.resolve(realDistRoot, rel);
  if (candidate !== realDistRoot && !candidate.startsWith(`${realDistRoot}${path.sep}`)) {
    return { ok: false, status: 403, message: "Forbidden" };
  }

  let target = candidate;
  let isMissingOrDir = false;
  try {
    isMissingOrDir = fs.statSync(target).isDirectory();
  } catch {
    isMissingOrDir = true;
  }
  if (isMissingOrDir) {
    if (path.extname(rel) === "") {
      target = path.join(realDistRoot, "index.html");
    } else {
      return { ok: false, status: 404, message: "Not Found" };
    }
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    return { ok: false, status: 404, message: "Not Found" };
  }
  if (realTarget !== realDistRoot && !realTarget.startsWith(`${realDistRoot}${path.sep}`)) {
    return { ok: false, status: 403, message: "Forbidden" };
  }

  return {
    ok: true,
    filePath: realTarget,
    ext: path.extname(realTarget).toLowerCase(),
  };
}

/**
 * Strips the Electron main script path and Chromium flags when extracting
 * app-level launch arguments (`--replace-instance`, `--minimized`, `--hidden`, deep links).
 */
export function extractAppLaunchArgs(argv: readonly string[], isPackaged: boolean): string[] {
  // Packaged: [binary, ...args]. Unpackaged: [electron, entryScript, ...args].
  const startIdx = isPackaged ? 1 : 2;
  return argv.slice(startIdx).filter((arg) => !arg.startsWith("--type="));
}
