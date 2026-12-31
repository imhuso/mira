#!/usr/bin/env bun
/**
 * Builds installable Electron packages for the current host platform
 * (or `--platform mac|win|linux`), outputting artifacts under
 * `apps/desktop/dist/electron-release/` by default.
 *
 * macOS arm64: `mac-arm64/Mira.app` + `Mira-v<version>-macos-arm64.zip` (ad-hoc signed unless `MIRA_CODESIGN_IDENTITY` is set)
 * Windows x64: `Mira-v<version>-windows-x64.exe` (NSIS)
 * Linux x64:   `Mira-v<version>-linux-x64.AppImage` + `Mira-v<version>-linux-x64.deb`
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DESKTOP_DIR = path.join(REPO_ROOT, "apps", "desktop");
const ELECTRON_SRC_DIR = path.join(DESKTOP_DIR, "electron");
const DESKTOP_PKG_PATH = path.join(DESKTOP_DIR, "package.json");
const BINARIES_DIR = path.join(DESKTOP_DIR, "binaries");
const BUILDER_CONFIG_PATH = path.join(DESKTOP_DIR, "electron-builder.yml");
const DEFAULT_OUT_DIR = path.join(DESKTOP_DIR, "dist", "electron-release");

type TargetPlatform = "mac" | "win" | "linux";

function parseArgs(argv: readonly string[]): {
  platform: TargetPlatform;
  outDir: string;
  skipSidecar: boolean;
} {
  let platform: TargetPlatform | undefined;
  let outDir = DEFAULT_OUT_DIR;
  let skipSidecar = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--skip-sidecar") {
      skipSidecar = true;
    } else if (arg === "--platform" && argv[i + 1]) {
      platform = normalizePlatform(argv[++i]!);
    } else if (arg.startsWith("--platform=")) {
      platform = normalizePlatform(arg.slice("--platform=".length));
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = path.resolve(argv[++i]!);
    } else if (arg.startsWith("--out=")) {
      outDir = path.resolve(arg.slice("--out=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!platform) {
    platform =
      process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";
  }
  return { platform, outDir, skipSidecar };
}

function normalizePlatform(raw: string): TargetPlatform {
  const lower = raw.trim().toLowerCase();
  if (lower === "mac" || lower === "darwin" || lower === "macos") return "mac";
  if (lower === "win" || lower === "win32" || lower === "windows") return "win";
  if (lower === "linux") return "linux";
  throw new Error(`Unsupported target platform: ${raw}`);
}

function resolveElectronVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(DESKTOP_PKG_PATH, "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const raw = pkg.devDependencies?.electron?.trim();
  if (!raw) throw new Error("electron devDependency missing in apps/desktop/package.json");
  return raw.replace(/^[\^~]/, "");
}

function resolveAppVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(DESKTOP_PKG_PATH, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version.trim().length === 0) {
    throw new Error(`Invalid version in ${DESKTOP_PKG_PATH}`);
  }
  return pkg.version.trim();
}

function resolveElectronDistDir(): string {
  const electronDir = path.join(DESKTOP_DIR, "node_modules", "electron");
  // The electron package has no postinstall script; its installer exits early when up to date.
  run(process.execPath, [path.join(electronDir, "install.js")], DESKTOP_DIR);
  return path.join(electronDir, "dist");
}

function resolveElectronBuilderCli(): string {
  // Run the entry file directly: the `.bin` shim has a different name and format on Windows.
  const candidate = path.join(DESKTOP_DIR, "node_modules", "electron-builder", "cli.js");
  if (fs.existsSync(candidate)) return candidate;
  throw new Error(`electron-builder not found at ${candidate}; run bun install first`);
}

function run(cmd: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): void {
  execFileSync(cmd, [...args], {
    cwd,
    env: env ?? process.env,
    stdio: "inherit",
  });
}

function buildElectronEntries(stageAppDir: string): void {
  fs.mkdirSync(stageAppDir, { recursive: true });
  run(
    "bun",
    [
      "build",
      path.join(ELECTRON_SRC_DIR, "main.ts"),
      "--target=node",
      "--format=esm",
      "--external=electron",
      `--outfile=${path.join(stageAppDir, "main.js")}`,
    ],
    DESKTOP_DIR,
  );
  run(
    "bun",
    [
      "build",
      path.join(ELECTRON_SRC_DIR, "preload.ts"),
      "--target=node",
      "--format=cjs",
      "--external=electron",
      `--outfile=${path.join(stageAppDir, "preload.cjs")}`,
    ],
    DESKTOP_DIR,
  );
}

/**
 * Moves Core into a helper app, so system settings show a name and icon for it, and leaves a link
 * at `Contents/MacOS/mira-core`, the path that updates, the CLI and older versions use.
 */
function wrapMacCore(appPath: string, version: string): string {
  const contents = path.join(appPath, "Contents");
  const coreBin = path.join(contents, "MacOS", "mira-core");
  const helper = path.join(contents, "Helpers", "Mira Core.app");
  const helperContents = path.join(helper, "Contents");
  const resources = path.join(helperContents, "Resources");
  fs.mkdirSync(path.join(helperContents, "MacOS"), { recursive: true });
  fs.renameSync(coreBin, path.join(helperContents, "MacOS", "mira-core"));
  fs.symlinkSync("../Helpers/Mira Core.app/Contents/MacOS/mira-core", coreBin);
  for (const [locale, name] of [
    ["en", "Mira Background Service"],
    ["zh-Hans", "Mira 后台服务"],
  ] as const) {
    const dir = path.join(resources, `${locale}.lproj`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "InfoPlist.strings"),
      `CFBundleDisplayName = "${name}";\nCFBundleName = "${name}";\n`,
    );
  }
  fs.copyFileSync(path.join(DESKTOP_DIR, "icons", "icon.icns"), path.join(resources, "icon.icns"));
  fs.writeFileSync(
    path.join(helperContents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.mira.core</string>
  <key>CFBundleExecutable</key><string>mira-core</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleName</key><string>Mira Background Service</string>
  <key>CFBundleDisplayName</key><string>Mira Background Service</string>
  <key>LSHasLocalizedDisplayName</key><true/>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`,
  );
  return helper;
}

function finalizeMacPackage(outDir: string, version: string): void {
  const macOutDir = path.join(outDir, "mac-arm64");
  const appPath = path.join(macOutDir, "Mira.app");
  // Setting top-level `executableName: mira-desktop` makes electron-builder emit `mira-desktop.app`.
  // Rename the outer bundle to `Mira.app` while keeping `Contents/MacOS/mira-desktop`.
  const execNamedApp = path.join(macOutDir, "mira-desktop.app");
  if (!fs.existsSync(appPath) && fs.existsSync(execNamedApp)) {
    fs.renameSync(execNamedApp, appPath);
  }
  if (!fs.existsSync(appPath)) {
    throw new Error(`[build:electron] Expected macOS app bundle at ${appPath}`);
  }
  const coreBin = path.join(appPath, "Contents", "MacOS", "mira-core");
  const desktopBin = path.join(appPath, "Contents", "MacOS", "mira-desktop");
  const indexHtml = path.join(appPath, "Contents", "MacOS", "desktop-dist", "index.html");
  const notices = path.join(appPath, "Contents", "Resources", "THIRD_PARTY_NOTICES.txt");
  for (const required of [coreBin, desktopBin, indexHtml, notices]) {
    if (!fs.existsSync(required)) {
      throw new Error(`[build:electron] Missing required bundle file: ${required}`);
    }
  }
  fs.chmodSync(coreBin, 0o755);
  fs.chmodSync(desktopBin, 0o755);

  const helper = wrapMacCore(appPath, version);
  const identity = process.env.MIRA_CODESIGN_IDENTITY?.trim() || "-";
  // The identity can carry a personal name, so it stays out of the log.
  console.log(`[build:electron] Signing ${appPath} (${identity === "-" ? "ad-hoc" : "certificate"})`);
  run("/usr/bin/codesign", ["--force", "--sign", identity, helper], REPO_ROOT);
  run(
    "/usr/bin/codesign",
    ["--force", "--deep", "--preserve-metadata=identifier", "--sign", identity, appPath],
    REPO_ROOT,
  );
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], REPO_ROOT);

  const zipPath = path.join(outDir, `Mira-v${version}-macos-arm64.zip`);
  fs.rmSync(zipPath, { force: true });
  run("/usr/bin/ditto", ["-c", "-k", "--keepParent", appPath, zipPath], REPO_ROOT);
  console.log(`[build:electron] Ready: ${appPath}`);
  console.log(`[build:electron] Ready: ${zipPath}`);
}

function verifyExpectedArtifacts(outDir: string, platform: TargetPlatform, version: string): void {
  const expected: string[] =
    platform === "mac"
      ? [path.join(outDir, "mac-arm64", "Mira.app"), path.join(outDir, `Mira-v${version}-macos-arm64.zip`)]
      : platform === "win"
        ? [path.join(outDir, `Mira-v${version}-windows-x64.exe`)]
        : [
            path.join(outDir, `Mira-v${version}-linux-x64.AppImage`),
            path.join(outDir, `Mira-v${version}-linux-x64.deb`),
          ];
  for (const file of expected) {
    if (!fs.existsSync(file)) {
      throw new Error(`[build:electron] Missing expected artifact: ${file}`);
    }
  }
}

const { platform, outDir, skipSidecar } = parseArgs(process.argv.slice(2));
const version = resolveAppVersion();
const electronVersion = resolveElectronVersion();
const electronDistDir = resolveElectronDistDir();
const builderCli = resolveElectronBuilderCli();

console.log(`[build:electron] Building Mira v${version} for ${platform} (Electron ${electronVersion})`);

if (!skipSidecar) {
  run("bun", [path.join(REPO_ROOT, "scripts", "build-sidecar.ts")], REPO_ROOT);
}

const sidecarName = platform === "win" ? "mira-core.exe" : "mira-core";
const sidecarSrc = path.join(BINARIES_DIR, sidecarName);
if (!fs.existsSync(sidecarSrc)) {
  throw new Error(`[build:electron] Sidecar binary missing at ${sidecarSrc}`);
}

// Build frontend into a clean dist directory, then copy it BEFORE any electron artifacts land in dist/.
const viteDist = path.join(DESKTOP_DIR, "dist");
run("bun", ["run", "--cwd", DESKTOP_DIR, "vite", "build"], REPO_ROOT);
run("bun", [path.join(REPO_ROOT, "scripts", "third-party-notices.ts")], REPO_ROOT);

const stageRoot = path.join(viteDist, ".electron-stage");
fs.rmSync(stageRoot, { recursive: true, force: true });
fs.mkdirSync(stageRoot, { recursive: true });
try {
  const stageAppDir = path.join(stageRoot, "app");
  const stageDesktopDist = path.join(stageRoot, "desktop-dist");
  const stageNotices = path.join(stageRoot, "THIRD_PARTY_NOTICES.txt");
  const stageSidecar = path.join(stageRoot, sidecarName);
  const chromiumLicenses = path.join(electronDistDir, "LICENSES.chromium.html");
  if (!fs.existsSync(chromiumLicenses)) {
    throw new Error(`[build:electron] Missing ${chromiumLicenses}`);
  }

  fs.mkdirSync(stageDesktopDist, { recursive: true });
  for (const entry of fs.readdirSync(viteDist)) {
    if (entry === ".electron-stage" || entry === "electron" || entry === "electron-release") {
      continue;
    }
    fs.cpSync(path.join(viteDist, entry), path.join(stageDesktopDist, entry), { recursive: true });
  }
  fs.copyFileSync(path.join(viteDist, "THIRD_PARTY_NOTICES.txt"), stageNotices);
  fs.copyFileSync(sidecarSrc, stageSidecar);
  if (platform !== "win") {
    fs.chmodSync(stageSidecar, 0o755);
  }

  buildElectronEntries(stageAppDir);
  fs.writeFileSync(
    path.join(stageAppDir, "package.json"),
    `${JSON.stringify(
      {
        name: "mira-desktop",
        productName: "Mira",
        // Linux matches running windows to the launcher entry by this name.
        desktopName: "mira-desktop.desktop",
        version,
        type: "module",
        main: "main.js",
        description: "Cross-platform desktop workspace for coding agents",
        author: "The Mira authors",
        license: "MIT",
        homepage: "https://github.com/imhuso/mira",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const platformFlags =
    platform === "mac"
      ? ["--mac", "--arm64"]
      : platform === "win"
        ? ["--win", "--x64"]
        : ["--linux", "--x64"];

  // Not on macOS: the key would be in the login keychain, which identifies an app without an Apple
  // team ID by its exact build, so every update would ask for the keychain password again.
  const fuseFlags = platform === "mac" ? [] : ["-c.electronFuses.enableCookieEncryption=true"];

  run(
    "node",
    [
      builderCli,
      "--config",
      BUILDER_CONFIG_PATH,
      "--projectDir",
      REPO_ROOT,
      "--publish",
      "never",
      ...platformFlags,
      ...fuseFlags,
      `-c.directories.app=${stageAppDir}`,
      `-c.directories.output=${outDir}`,
      `-c.electronVersion=${electronVersion}`,
      `-c.electronDist=${electronDistDir}`,
      `-c.extraMetadata.version=${version}`,
    ],
    REPO_ROOT,
  );

  if (platform === "mac") {
    finalizeMacPackage(outDir, version);
  }
  verifyExpectedArtifacts(outDir, platform, version);
  console.log(`[build:electron] Done (${platform}): ${outDir}`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
