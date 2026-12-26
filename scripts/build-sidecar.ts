#!/usr/bin/env bun
/**
 * Compiles `@mira/cli` (`apps/cli/src/index.ts`) into a standalone Tauri sidecar
 * executable (`apps/desktop/src-tauri/binaries/mira-core-<target-triple>`),
 * embedding build version and short Git commit SHA for self-upgrade tracking.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BunPlugin } from "bun";

const repoRoot = path.resolve(import.meta.dirname, "..");

function resolvePackageDir(fromDir: string, pkgName: string): string {
  let cursor = path.resolve(fromDir);
  while (true) {
    const candidate = path.join(cursor, "node_modules", pkgName);
    if (fs.existsSync(candidate)) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(
        `[build:sidecar] Unable to resolve ${pkgName} from ${fromDir}`,
      );
    }
    cursor = parent;
  }
}

/**
 * Ensures `@mira/runtime-pi` and `@earendil-works/pi-coding-agent` resolve to
 * the exact same physical `@earendil-works/pi-ai` package. If Bun's isolated
 * install splits `pi-ai` into two peer-hash copies, `registerBunOAuthFlows()`
 * only populates one copy while `pi-coding-agent` runs against the other,
 * causing OAuth login/refresh to fail inside the compiled `$bunfs` binary.
 */
function assertSinglePiAiInstance(): void {
  const runtimePiDir = path.join(repoRoot, "adapters", "runtime-pi");
  const directPiAi = resolvePackageDir(runtimePiDir, "@earendil-works/pi-ai");
  const codingAgentDir = resolvePackageDir(
    runtimePiDir,
    "@earendil-works/pi-coding-agent",
  );
  const codingAgentPiAi = resolvePackageDir(
    codingAgentDir,
    "@earendil-works/pi-ai",
  );
  if (directPiAi !== codingAgentPiAi) {
    throw new Error(
      [
        "[build:sidecar] Detected duplicate @earendil-works/pi-ai instances:",
        `  runtime-pi:      ${directPiAi}`,
        `  pi-coding-agent: ${codingAgentPiAi}`,
        "Unify the divergent peer dependency in root package.json overrides and run `bun install`.",
      ].join("\n"),
    );
  }
}
const entry = path.join(repoRoot, "apps", "cli", "src", "index.ts");
const outDir = path.join(repoRoot, "apps", "desktop", "src-tauri", "binaries");
const tauriConfPath = path.join(
  repoRoot,
  "apps",
  "desktop",
  "src-tauri",
  "tauri.conf.json",
);

function detectRustTargetTriple(): string {
  try {
    const rustcOut = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
    const match = /^host:\s+(\S+)/m.exec(rustcOut);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // Fall back to Node platform/arch mapping when Rust is not installed.
  }
  const host = `${process.platform}-${process.arch}`;
  const fallback: Readonly<Record<string, string>> = {
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "win32-x64": "x86_64-pc-windows-msvc",
  };
  const triple = fallback[host];
  if (!triple) {
    throw new Error(`Could not determine target triple for ${host}`);
  }
  return triple;
}

function resolveBuildVersion(): string {
  const fromEnv = process.env.MIRA_BUILD_VERSION?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  try {
    const conf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8")) as {
      version?: unknown;
    };
    if (typeof conf.version === "string" && conf.version.trim().length > 0) {
      return conf.version.trim();
    }
  } catch {
    // Fall back to default version below.
  }
  return "0.0.1";
}

function resolveBuildCommit(): string {
  const fromEnv = process.env.MIRA_BUILD_SHA?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  try {
    return execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "local";
  }
}

assertSinglePiAiInstance();

const triple = process.env.TAURI_ENV_TARGET_TRIPLE || detectRustTargetTriple();
const buildVersion = resolveBuildVersion();
const buildCommit = resolveBuildCommit();
const ext = process.platform === "win32" ? ".exe" : "";
fs.mkdirSync(outDir, { recursive: true });

const tripleOutfile = path.join(outDir, `mira-core-${triple}${ext}`);
const plainOutfile = path.join(outDir, `mira-core${ext}`);

console.log(
  `[build:sidecar] Compiling ${entry} (v${buildVersion}, ${buildCommit}) -> ${tripleOutfile}`,
);

// Deduplicate `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` across
// peer-hashed Bun store copies so module-level singletons (such as `bundledLoaders`
// populated by `registerBunOAuthFlows()` and `setBedrockProviderModule()`) are
// shared between `@mira/runtime-pi` and `@earendil-works/pi-coding-agent` inside `$bunfs`.
const piCodingAgentDir = path.dirname(
  Bun.resolveSync(
    "@earendil-works/pi-coding-agent",
    path.join(repoRoot, "adapters", "runtime-pi", "src"),
  ),
);
const dedupePiPackagesPlugin: BunPlugin = {
  name: "dedupe-pi-packages",
  setup(build) {
    build.onResolve(
      { filter: /^@earendil-works\/(pi-ai|pi-agent-core)(\/.*)?$/ },
      (args) => ({
        path: Bun.resolveSync(args.path, piCodingAgentDir),
      }),
    );
  },
};

// photon-node reads its WASM from `__dirname`, which does not exist inside the compiled binary.
// Without it PI cannot resize images and drops every image a user attaches, so embed the bytes.
const PHOTON_WASM_READ = "require('fs').readFileSync(path)";
let photonEmbedded = false;
const embedPhotonWasmPlugin: BunPlugin = {
  name: "embed-photon-wasm",
  setup(build) {
    build.onLoad({ filter: /[\\/]photon-node[\\/]photon_rs\.js$/ }, (args) => {
      const source = fs.readFileSync(args.path, "utf8");
      if (!source.includes(PHOTON_WASM_READ)) {
        throw new Error(`[build:sidecar] ${args.path} no longer loads its WASM as expected`);
      }
      const wasm = fs.readFileSync(path.join(path.dirname(args.path), "photon_rs_bg.wasm"));
      photonEmbedded = true;
      return {
        contents: source.replace(
          PHOTON_WASM_READ,
          `Buffer.from("${wasm.toString("base64")}", "base64")`,
        ),
        loader: "js",
      };
    });
  },
};

const buildResult = await Bun.build({
  entrypoints: [entry],
  compile: {
    outfile: tripleOutfile,
  },
  define: {
    __MIRA_BUILD_VERSION__: JSON.stringify(buildVersion),
    __MIRA_BUILD_COMMIT__: JSON.stringify(buildCommit),
  },
  plugins: [dedupePiPackagesPlugin, embedPhotonWasmPlugin],
});

if (!buildResult.success) {
  for (const log of buildResult.logs) {
    console.error(log);
  }
  throw new Error("[build:sidecar] Bun.build --compile failed");
}
if (!photonEmbedded) {
  throw new Error("[build:sidecar] photon-node was not bundled; image resizing would fail");
}

// Guard against duplicate `@earendil-works/pi-ai` OAuth loader instances (`bundledLoaders2`)
const compiledBytes = fs.readFileSync(tripleOutfile);
if (compiledBytes.includes(Buffer.from("bundledLoaders2"))) {
  throw new Error(
    "[build:sidecar] Duplicate @earendil-works/pi-ai OAuth loader detected in compiled binary (bundledLoaders2). OAuth token refresh would fail inside $bunfs.",
  );
}

// macOS privacy grants (TCC) for ad-hoc binaries are keyed by cdhash, so every
// rebuild invalidates them. Signing with a stable identity + identifier keeps
// grants across upgrades. The identity is local-only (env / untracked .env.local).
if (process.platform === "darwin") {
  const identity = process.env.MIRA_CODESIGN_IDENTITY?.trim() || "-";
  execFileSync(
    "/usr/bin/codesign",
    ["--force", "--identifier", "dev.mira.core", "--sign", identity, tripleOutfile],
    { stdio: "inherit" },
  );
}

fs.copyFileSync(tripleOutfile, plainOutfile);
console.log(`[build:sidecar] Ready: ${tripleOutfile}`);
