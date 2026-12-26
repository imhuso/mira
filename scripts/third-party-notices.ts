#!/usr/bin/env bun
/**
 * Writes `THIRD_PARTY_NOTICES.txt` into the desktop front-end build. It is shown on the About page
 * and shipped with every desktop package.
 * Covers the npm packages reachable from the workspaces' runtime dependencies, the Rust crates
 * linked into the desktop shell and the Bun runtime inside the `mira-core` sidecar, each for the
 * platform being built.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const outFile = path.join(repoRoot, "apps", "desktop", "dist", "THIRD_PARTY_NOTICES.txt");
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)/i;
/** Bun release the sidecar is compiled with; the workflows pin the same one. */
export const BUN_VERSION = "1.4.4";
/** Packages that publish a license file but no `license` field. */
const UNDECLARED_LICENSES: Readonly<Record<string, string>> = { khroma: "MIT" };

/** License files that are missing from the published package, or that need a choice or a source pointer. */
const REMARKS: Readonly<Record<string, string>> = {
  elkjs: "Used under EPL-2.0. Source: https://github.com/kieler/elkjs",
  dompurify: "Used under Apache-2.0. Source: https://github.com/cure53/DOMPurify",
};

export interface Component {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly source?: string;
  readonly texts: readonly string[];
}

export interface Section {
  readonly title: string;
  readonly text: string;
}

interface PackageJson {
  readonly name?: string;
  readonly version?: string;
  readonly license?: string | { readonly type?: string };
  readonly repository?: string | { readonly url?: string };
  readonly workspaces?: readonly string[];
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

function readPackage(dir: string): PackageJson {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as PackageJson;
}

function licenseTexts(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8").trim());
}

function resolvePackage(fromDir: string, name: string): string | undefined {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
    if (dir === path.dirname(dir)) return undefined;
  }
}

export function npmLicense(name: string, declared: PackageJson["license"]): string | undefined {
  return (typeof declared === "string" ? declared : declared?.type) ?? UNDECLARED_LICENSES[name];
}

function npmComponents(): Component[] {
  const seen = new Map<string, Component>();
  const queue = (readPackage(repoRoot).workspaces ?? []).flatMap((pattern) => {
    const parent = path.join(repoRoot, path.dirname(pattern));
    return fs
      .readdirSync(parent)
      .map((name) => path.join(parent, name))
      .filter((dir) => fs.existsSync(path.join(dir, "package.json")));
  });
  const visited = new Set(queue);
  for (let dir = queue.pop(); dir; dir = queue.pop()) {
    const pkg = readPackage(dir);
    if (dir.includes(`${path.sep}node_modules${path.sep}`) && pkg.name && pkg.version) {
      const license = npmLicense(pkg.name, pkg.license);
      const source = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      const texts = licenseTexts(dir);
      if (!license && texts.length === 0) throw new Error(`No license found for ${pkg.name}@${pkg.version}`);
      seen.set(`${pkg.name}@${pkg.version}`, {
        name: pkg.name,
        version: pkg.version,
        license: license ?? "see text",
        source: source ?? `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`,
        texts,
      });
    }
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      // Optional dependencies of other platforms are not installed.
      const next = resolvePackage(dir, name);
      if (next && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return [...seen.values()];
}

/** Rust target of the package being built; `tauri build` sets the variable for its build command. */
function targetTriple(): string {
  if (process.env.TAURI_ENV_TARGET_TRIPLE) return process.env.TAURI_ENV_TARGET_TRIPLE;
  const host = /^host:\s+(\S+)/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
  if (!host) throw new Error("Could not determine host target triple from `rustc -vV`");
  return host;
}

function cargoComponents(triple: string): Component[] {
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", "--locked", "--format-version", "1", "--filter-platform", triple],
      { cwd: path.join(repoRoot, "apps/desktop/src-tauri"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ),
  ) as {
    packages: { name: string; version: string; license: string | null; repository: string | null; source: string | null; manifest_path: string }[];
  };
  return metadata.packages
    .filter((crate) => crate.source !== null)
    .map((crate) => ({
      name: crate.name,
      version: crate.version,
      license: crate.license ?? "see text",
      source: crate.repository ?? `https://crates.io/crates/${crate.name}/${crate.version}`,
      texts: licenseTexts(path.dirname(crate.manifest_path)),
    }));
}

/** Code adapted into this repository, whose license text is kept next to it. */
function adaptedComponents(): Component[] {
  return [
    {
      name: "magpie (detection rules)",
      version: "adapted",
      license: "MIT",
      source: "https://github.com/yetone/magpie",
      texts: [fs.readFileSync(path.join(repoRoot, "plugins/privacy-rules/LICENSE-magpie"), "utf8").trim()],
    },
  ];
}

const BUN_LICENSE_URL = `https://github.com/oven-sh/bun/blob/bun-v${BUN_VERSION}/LICENSE.md`;

const BUILD_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS arm64",
  win32: "Windows x64",
  linux: "Linux x64",
};
const BUILD_REMARKS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: `The macOS build uses the system ICU and SQLite, which are not
part of the app. libuv is linked on Windows only.`,
  win32: "SQLite is linked in as well; it is in the public domain.",
  linux: `SQLite is linked in as well; it is in the public domain. libuv is linked
on Windows only.`,
};

const bunNotice = (platform: NodeJS.Platform) => `The mira-core program ${platform === "darwin" ? "inside Mira.app" : "shipped with Mira"} embeds the Bun ${BUN_VERSION} runtime.
Source: https://github.com/oven-sh/bun/tree/bun-v${BUN_VERSION}
License document: ${BUN_LICENSE_URL}

Bun itself is MIT-licensed. The license document gives no copyright line for Bun.

JavaScriptCore and WebKit
Bun statically links JavaScriptCore (and WebKit), which is LGPL-2 licensed. WebCore files
from WebKit are also licensed under LGPL-2. The LGPL texts from that source, and the LGPL
text of tinycc, are reproduced below.
Patched WebKit source used by Bun: https://github.com/oven-sh/WebKit
Commit pinned by Bun ${BUN_VERSION}: d6375c72affe0f70222cdcb45012b10f0bf3a9d5
To relink Bun with a modified JavaScriptCore, check out the Bun source above and run:
  git clone https://github.com/oven-sh/WebKit vendor/WebKit
  bun sync-webkit-source
  bun run build:local

The license texts of the libraries linked into the ${BUILD_NAMES[platform]} build follow, each with the
address it was taken from. ${BUILD_REMARKS[platform]}

The license document also lists code ported into Bun and the polyfill packages it includes.`;

const LICENSES_DIR = path.join(repoRoot, "scripts", "licenses");
const BUN_REF = `oven-sh/bun/bun-v${BUN_VERSION}`;
const WEBKIT_REF = "oven-sh/WebKit/d6375c72affe0f70222cdcb45012b10f0bf3a9d5";

export interface BunLibrary {
  readonly name: string;
  readonly license: string;
  /** Said when the exact revision in Bun's build could not be established, or a text is incomplete. */
  readonly remark?: string;
  /** File under `scripts/licenses/` and the `owner/repo/ref/path` it is a verbatim copy of. */
  readonly files: readonly (readonly [file: string, origin: string])[];
}

/** Libraries inside the Bun runtime, at the revisions Bun's build scripts pin. */
export const BUN_LIBRARIES: readonly BunLibrary[] = [
  {
    name: "JavaScriptCore and WebKit",
    license: "LGPL-2 and LGPL-2.1, with BSD-licensed files",
    files: [
      ["webkit-COPYING.LIB.txt", `${WEBKIT_REF}/Source/JavaScriptCore/COPYING.LIB`],
      ["webkit-LICENSE-LGPL-2.txt", `${WEBKIT_REF}/Source/WebCore/LICENSE-LGPL-2`],
      ["webkit-LICENSE-LGPL-2.1.txt", `${WEBKIT_REF}/Source/WebCore/LICENSE-LGPL-2.1`],
      ["webkit-LICENSE-APPLE.txt", `${WEBKIT_REF}/Source/WebCore/LICENSE-APPLE`],
    ],
  },
  {
    name: "tinycc",
    license: "LGPL-2.1",
    files: [
      ["tinycc-COPYING.txt", "oven-sh/tinycc/05f0fafaa3be31e31d7b4b5c17dc60f62c991171/COPYING"],
      ["tinycc-RELICENSING.txt", "oven-sh/tinycc/05f0fafaa3be31e31d7b4b5c17dc60f62c991171/RELICENSING"],
    ],
  },
  {
    name: "boringssl",
    license: "Apache-2.0 and others",
    files: [["boringssl.txt", "oven-sh/boringssl/41bf9b59c2ebf277a7aa427e1ecad5cc80dd4d4f/LICENSE"]],
  },
  {
    name: "brotli",
    license: "MIT",
    files: [["brotli.txt", "google/brotli/db24a98aed38a16de78cc05ca15cdd8dc2a0d92d/LICENSE"]],
  },
  {
    name: "c-ares",
    license: "MIT",
    files: [["c-ares.txt", "c-ares/c-ares/c7a3138dcfe3bb0eaaf10c0c24c36dc66dc790ab/LICENSE.md"]],
  },
  {
    name: "HdrHistogram_c",
    license: "CC0-1.0 or BSD 2-Clause",
    files: [
      ["hdrhistogram-LICENSE.txt", "HdrHistogram/HdrHistogram_c/18c7a324383dded1451d15621cd018b0048057d0/LICENSE.txt"],
      ["hdrhistogram-COPYING.txt", "HdrHistogram/HdrHistogram_c/18c7a324383dded1451d15621cd018b0048057d0/COPYING.txt"],
    ],
  },
  {
    name: "highway",
    license: "Apache-2.0 or BSD 3-Clause",
    files: [["highway-LICENSE.txt", "google/highway/2607d3b5b0113992fe84d3848859eae13b3b52c1/LICENSE"]],
  },
  {
    name: "libarchive",
    license: "several licenses",
    files: [["libarchive.txt", "libarchive/libarchive/27cbc7827172698143e440801fc0ba39ccb4f1f5/COPYING"]],
  },
  {
    name: "libdeflate",
    license: "MIT",
    files: [["libdeflate.txt", "ebiggers/libdeflate/92e6a0db9fa848d742f9eb286c92afc60f2c3dda/COPYING"]],
  },
  {
    name: "libjpeg-turbo",
    license: "BSD 3-Clause, IJG and zlib",
    files: [
      ["libjpeg-turbo-LICENSE.txt", "libjpeg-turbo/libjpeg-turbo/c85e6b905bf237038faa936dab160ebfc5da0344/LICENSE.md"],
      ["libjpeg-turbo-README-ijg.txt", "libjpeg-turbo/libjpeg-turbo/c85e6b905bf237038faa936dab160ebfc5da0344/README.ijg"],
    ],
  },
  {
    name: "libspng",
    license: "BSD 2-Clause",
    files: [["libspng.txt", "randy408/libspng/fb768002d4288590083a476af628e51c3f1d47cd/LICENSE"]],
  },
  {
    name: "libwebp",
    license: "BSD 3-Clause",
    // Bun pins the v1.6.0 tag object; this is the commit it points to.
    files: [
      ["libwebp-COPYING.txt", "webmproject/libwebp/4fa21912338357f89e4fd51cf2368325b59e9bd9/COPYING"],
      ["libwebp-PATENTS.txt", "webmproject/libwebp/4fa21912338357f89e4fd51cf2368325b59e9bd9/PATENTS"],
    ],
  },
  {
    name: "lol-html",
    license: "BSD 3-Clause",
    files: [["lol-html.txt", "oven-sh/lol-html/725ce499aa9b71e38b7a2d0a9fbb6d7294a4079e/LICENSE"]],
  },
  {
    name: "ls-hpack",
    license: "MIT",
    files: [["ls-hpack.txt", "litespeedtech/ls-hpack/cf0f70dd10b352194c97448eb5d00b4aa484f531/LICENSE"]],
  },
  {
    name: "ls-qpack",
    license: "MIT",
    files: [["ls-qpack.txt", "litespeedtech/ls-qpack/91567706c41c0d97ab8dc576873ecd472d7869fa/LICENSE"]],
  },
  {
    name: "lsquic",
    license: "MIT, with portions under BSD 3-Clause",
    files: [
      ["lsquic-LICENSE.txt", "litespeedtech/lsquic/f812ceb9529e26717df78c6064a2ff648b949f3e/LICENSE"],
      ["lsquic-LICENSE-chrome.txt", "litespeedtech/lsquic/f812ceb9529e26717df78c6064a2ff648b949f3e/LICENSE.chrome"],
    ],
  },
  {
    name: "mimalloc",
    license: "MIT",
    files: [["mimalloc.txt", "oven-sh/mimalloc/92ef6587c57b262f6e6abf513f7776a2f8d12aeb/LICENSE"]],
  },
  {
    name: "picohttpparser",
    license: "MIT or Perl License",
    remark: "The repository has no license file; this is the notice at the top of its source file.",
    files: [["picohttpparser.c.txt", "h2o/picohttpparser/f4d94b48b31e0abae029ebeafcfd9ca0680ede58/picohttpparser.c"]],
  },
  {
    name: "rust-argon2",
    license: "Apache-2.0",
    remark: "No MIT license file or copyright line was found at this revision.",
    files: [["rust-argon2-LICENSE-APACHE.txt", "sru-systems/rust-argon2/ed81866f163f0c7026aa6fd8388adf37242eb32a/LICENSE-APACHE"]],
  },
  {
    name: "zlib-ng",
    license: "zlib",
    files: [["zlib-ng.txt", "zlib-ng/zlib-ng/12731092979c6d07f42da27da673a9f6c7b13586/LICENSE.md"]],
  },
  {
    name: "zstd",
    license: "BSD (chosen over GPLv2)",
    files: [["zstd-LICENSE.txt", "facebook/zstd/f8745da6ff1ad1e7bab384bd1f9d742439278e99/LICENSE"]],
  },
  {
    name: "simdutf 9.0.0",
    license: "MIT or Apache-2.0",
    files: [
      ["simdutf-LICENSE-MIT.txt", "simdutf/simdutf/v9.0.0/LICENSE-MIT"],
      ["simdutf-LICENSE-APACHE.txt", "simdutf/simdutf/v9.0.0/LICENSE-APACHE"],
    ],
  },
  {
    name: "uSockets",
    license: "Apache-2.0",
    files: [["usockets.txt", `${BUN_REF}/packages/bun-usockets/LICENSE`]],
  },
  {
    name: "uWebSockets (Bun fork)",
    license: "Apache-2.0",
    files: [["uwebsockets.txt", `${BUN_REF}/packages/bun-uws/LICENSE`]],
  },
  {
    name: "libbase64",
    license: "BSD 2-Clause",
    remark: "The revision Bun uses could not be established.",
    files: [["libbase64.txt", "aklomp/base64/096abd8427f802643a700abd0c578b682d8c64b2/LICENSE"]],
  },
  {
    name: "uucode",
    license: "MIT",
    remark: "The revision Bun uses could not be established.",
    files: [
      ["uucode.txt", "jacobsandlund/uucode/d35f9d03a37a6f8085bd70c2b1e714aa00322aee/LICENSE.md"],
      ["uucode-LICENSE-unicode.txt", "jacobsandlund/uucode/d35f9d03a37a6f8085bd70c2b1e714aa00322aee/licenses/LICENSE_unicode"],
    ],
  },
  {
    name: "TigerBeetle IO code (parts)",
    license: "Apache-2.0",
    files: [["tigerbeetle.txt", "tigerbeetle/tigerbeetle/532c8b70b9142c17e07737ab6d3da68d7500cbca/LICENSE"]],
  },
  {
    name: "libc++abi __cxa_thread_atexit",
    license: "Apache-2.0 with LLVM exception",
    files: [["llvm-libcxxabi.txt", "llvm/llvm-project/llvmorg-19.1.0/libcxxabi/LICENSE.TXT"]],
  },
];

const ICU: BunLibrary = {
  name: "ICU 78",
  license: "Unicode License V3",
  files: [["icu-LICENSE.txt", "unicode-org/icu/release-78.1/LICENSE"]],
};

/** Libraries Bun links only on some platforms; macOS provides its own ICU. */
const PLATFORM_BUN_LIBRARIES: Partial<Record<NodeJS.Platform, readonly BunLibrary[]>> = {
  linux: [ICU],
  win32: [
    ICU,
    {
      name: "libuv",
      license: "MIT",
      files: [["libuv-LICENSE.txt", "oven-sh/libuv/8023581113b276e7c1aee3f82da57ca0893faab1/LICENSE"]],
    },
  ],
};

/** One section per Bun library; a missing license file fails the build. */
function bunLibrarySections(dir: string, platform: NodeJS.Platform): Section[] {
  return [...BUN_LIBRARIES, ...(PLATFORM_BUN_LIBRARIES[platform] ?? [])].map((library) => ({
    title: `Bun runtime library: ${library.name} (${library.license})`,
    text: [
      ...(library.remark ? [library.remark, ""] : []),
      ...library.files.flatMap(([file, origin]) => {
        const content = fs.readFileSync(path.join(dir, file), "utf8");
        // A source file stands in for a license file: keep its leading comment only.
        const text = origin.endsWith(".c") ? content.slice(0, content.indexOf("*/") + 2) : content;
        return [`Source: https://raw.githubusercontent.com/${origin}`, "", text.trim(), ""];
      }),
    ]
      .join("\n")
      .trim(),
  }));
}

const LOGO_NOTICE = `Model provider logos come from the @lobehub/icons-static-svg package.
Product names and logos are trademarks of their respective owners. Mira uses them only to
identify the providers; this implies no affiliation with or endorsement by those owners.`;

/** Notices that are not a property of one installed package. */
export function fixedSections(
  licensesDir: string = LICENSES_DIR,
  platform: NodeJS.Platform = process.platform,
): Section[] {
  return [
    { title: "Bun runtime", text: bunNotice(platform) },
    ...bunLibrarySections(licensesDir, platform),
    { title: "Provider logos", text: LOGO_NOTICE },
    {
      title: "Privacy model plugin",
      text: fs.readFileSync(path.join(repoRoot, "plugins/privacy-model/THIRD_PARTY_NOTICES.txt"), "utf8").trim(),
    },
  ];
}

export function renderNotices(input: readonly Component[], sections: readonly Section[]): string {
  const components = [...input].sort(
    (a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"),
  );
  // Many packages ship the same text; print each once and list who uses it.
  const users = new Map<string, string[]>();
  for (const component of components) {
    for (const text of component.texts) {
      const id = `${component.name} ${component.version}`;
      const list = users.get(text);
      if (list) list.push(id);
      else users.set(text, [id]);
    }
  }
  const line = (c: Component) =>
    [`${c.name} ${c.version}`, c.license, c.source, REMARKS[c.name]].filter(Boolean).join(" | ");
  const untexted = components.filter((c) => c.texts.length === 0);
  const rule = "=".repeat(80);
  const heading = (title: string, text: string) => ["", rule, title, rule, "", text];
  return [
    "Mira includes the third-party components listed below. Each keeps its own license.",
    "The other notices and the published license texts follow the list. Components under",
    "MPL-2.0 and EPL-2.0 are unmodified; their source code is available at the address shown.",
    "",
    ...components.map(line),
    ...sections.flatMap((section) => heading(section.title, section.text)),
    ...(untexted.length
      ? heading(
          "Components published without a license text",
          [
            "These packages contain no license file. The declared license and source address are given.",
            "",
            ...untexted.map(line),
          ].join("\n"),
        )
      : []),
    ...[...users].flatMap(([text, names]) => heading(names.join(", "), text)),
    "",
  ].join("\n");
}

function electronSection(): Section {
  const desktopPkg = readPackage(path.join(repoRoot, "apps", "desktop")) as PackageJson & {
    readonly devDependencies?: Readonly<Record<string, string>>;
  };
  const electronVersion = desktopPkg.devDependencies?.electron ?? "unknown";
  return {
    title: "Electron and Chromium",
    text: [
      `This desktop build uses Electron ${electronVersion} (MIT License).`,
      "Source: https://github.com/electron/electron",
      "",
      "Chromium and bundled third-party notices are shipped alongside this file as",
      "LICENSES.chromium.html in the application Resources directory.",
    ].join("\n"),
  };
}

function resolveShellKind(argv: readonly string[]): "tauri" | "electron" {
  const flagIdx = argv.indexOf("--shell");
  const raw =
    (flagIdx >= 0 ? argv[flagIdx + 1] : undefined) ??
    argv.find((a) => a.startsWith("--shell="))?.slice("--shell=".length) ??
    process.env.MIRA_SHELL;
  return raw?.trim().toLowerCase() === "electron" ? "electron" : "tauri";
}

function hostTargetTriple(): string {
  if (process.env.TAURI_ENV_TARGET_TRIPLE) return process.env.TAURI_ENV_TARGET_TRIPLE;
  if (process.platform === "win32") return "x86_64-pc-windows-msvc";
  if (process.platform === "linux") {
    return process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
  }
  return process.arch === "x64" ? "x86_64-apple-darwin" : "aarch64-apple-darwin";
}

function main(): void {
  const shellKind = resolveShellKind(process.argv.slice(2));
  const triple = shellKind === "electron" ? hostTargetTriple() : targetTriple();
  const platform = triple.includes("windows") ? "win32" : triple.includes("linux") ? "linux" : "darwin";
  const components =
    shellKind === "electron"
      ? [...adaptedComponents(), ...npmComponents()]
      : [...adaptedComponents(), ...npmComponents(), ...cargoComponents(triple)];
  const sections =
    shellKind === "electron"
      ? [...fixedSections(LICENSES_DIR, platform), electronSection()]
      : fixedSections(LICENSES_DIR, platform);
  const body = renderNotices(components, sections);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, body);
  console.log(
    `[notices] ${components.length} components (${shellKind}) -> ${path.relative(repoRoot, outFile)}`,
  );
}

if (import.meta.main) main();
