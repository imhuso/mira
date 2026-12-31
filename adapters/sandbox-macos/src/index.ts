/** macOS sandbox provider: runs a command under a generated Seatbelt profile. */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { SandboxCommand, SandboxProvider, SandboxRequest } from "@mira/sandbox-api";
import { REAPER_SCRIPT } from "./reaper.ts";

const execFileAsync = promisify(execFile);
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const OSASCRIPT = "/usr/bin/osascript";
const REAP_TIMEOUT_MS = 20_000;

/** Programs, libraries and data that belong to the system or to the Homebrew installation. */
const SYSTEM_READ_DIRS = [
  "/bin",
  "/sbin",
  "/usr/bin",
  "/usr/sbin",
  "/usr/lib",
  "/usr/libexec",
  "/usr/share",
  "/System/Library",
  "/System/Volumes/Preboot/Cryptexes",
  "/Library/Developer/CommandLineTools",
  "/private/var/db/timezone",
  "/dev/fd",
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/opt/homebrew/lib",
  "/opt/homebrew/opt",
  "/opt/homebrew/Cellar",
  "/opt/homebrew/share",
  "/usr/local/bin",
  "/usr/local/lib",
  "/usr/local/opt",
  "/usr/local/Cellar",
  "/usr/local/share",
];

const SYSTEM_READ_FILES = [
  "/",
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/private/etc/localtime",
  "/private/etc/shells",
  "/private/var/select/developer_dir",
  "/private/var/select/sh",
  "/private/var/db/xcode_select_link",
];

/** Symlinks that must resolve; their targets stay subject to the other rules. */
const SYSTEM_LINKS = ["/etc", "/tmp", "/var"];

/** Programs that ask a service outside the sandbox to act; the denied services stop them as well. */
const DENIED_PROGRAMS = [
  "/bin/launchctl",
  "/usr/bin/open",
  "/usr/bin/osascript",
  "/usr/bin/security",
  "/usr/bin/shortcuts",
  "/usr/bin/automator",
  "/usr/bin/ssh-add",
  "/usr/bin/ssh-agent",
];

/**
 * Process listings are left out. The kernel does not check `kern.procargs2` against the profile, so
 * a command can still read the arguments and environment of a same-user process by guessing its id.
 */
const SYSCTL_NAMES = [
  "kern.argmax",
  "kern.bootargs",
  "kern.hostname",
  "kern.iossupportversion",
  "kern.maxfilesperproc",
  "kern.maxproc",
  "kern.ngroups",
  "kern.osproductversion",
  "kern.osrelease",
  "kern.ostype",
  "kern.osvariant_status",
  "kern.osversion",
  "kern.secure_kernel",
  "kern.usrstack64",
  "kern.version",
  "sysctl.name2oid",
  "sysctl.proc_cputype",
  "sysctl.proc_native",
  "sysctl.proc_translated",
  "vm.loadavg",
  "vm.pagesize",
];

// The control characters are what this rejects.
// biome-ignore lint/suspicious/noControlCharactersInRegex: see above
const UNSAFE_PATH = /["\\\u0000-\u001f\u007f]/;

function resolveSafePath(raw: string): string {
  if (!path.isAbsolute(raw)) throw new Error("Sandbox paths must be absolute.");
  const real = fs.realpathSync.native(raw);
  if (UNSAFE_PATH.test(raw) || UNSAFE_PATH.test(real)) {
    throw new Error("The path contains a quote, a backslash or a control character.");
  }
  if (real === "/") throw new Error("The file system root cannot be granted.");
  return real;
}

function buildProfile(input: {
  readonly writable: readonly { path: string; protectedNames: readonly string[] }[];
  readonly readOnly: readonly string[];
  readonly marker: string;
}): string {
  const subpaths = (paths: readonly string[]) => paths.map((p) => `(subpath "${p}")`).join(" ");
  const literals = (paths: readonly string[]) => paths.map((p) => `(literal "${p}")`).join(" ");
  const writable = input.writable.map((dir) => dir.path);
  const ancestors = new Set<string>();
  for (const granted of [...writable, ...input.readOnly, ...SYSTEM_READ_DIRS]) {
    for (let dir = path.dirname(granted); dir !== "/"; dir = path.dirname(dir)) ancestors.add(dir);
  }
  const readable = `${subpaths([...SYSTEM_READ_DIRS, ...input.readOnly, ...writable])}`;
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    `(allow process-exec* ${readable})`,
    `(deny process-exec* ${literals(DENIED_PROGRAMS)})`,
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    `(allow file-read* ${readable} ${literals(SYSTEM_READ_FILES)})`,
    `(allow file-read-metadata ${literals([...SYSTEM_LINKS, ...ancestors])})`,
    `(allow file-map-executable ${readable})`,
    `(allow file-write* ${subpaths(writable)})`,
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (subpath "/dev/fd"))',
    '(allow file-ioctl (literal "/dev/null"))',
    // Replacing a granted directory by a link would redirect whoever opens it next.
    `(deny file-write-create file-write-unlink ${literals(writable)})`,
    `(allow sysctl-read (sysctl-name-prefix "hw.") ${SYSCTL_NAMES.map((name) => `(sysctl-name "${name}")`).join(" ")})`,
    `(allow mach-lookup (global-name "${input.marker}"))`,
  ];
  for (const dir of input.writable) {
    if (dir.protectedNames.length === 0) continue;
    const root = dir.path.replace(/[.*+?^${}()|[\]]/g, "[$&]").replaceAll("[^]", "\\^");
    const names = dir.protectedNames.map((name) =>
      [...name]
        .map((char) =>
          /[a-z]/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : `[${char}]`,
        )
        .join(""),
    );
    rules.push(`(deny file-write* (regex #"^${root}/(.*/)?(${names.join("|")})(/|$)"))`);
  }
  return rules.join("\n");
}

/** Finds the processes of one sandbox by a service name only its profile allows. */
async function terminateSandbox(marker: string): Promise<void> {
  const { stdout } = await execFileAsync(
    OSASCRIPT,
    ["-l", "JavaScript", "-e", REAPER_SCRIPT, marker, `${marker}.control`],
    { timeout: REAP_TIMEOUT_MS, encoding: "utf8", env: {} },
  );
  if (stdout.trim() !== "clean") throw new Error("Some sandboxed processes are still running.");
}

export function createMacosSandboxProvider(): SandboxProvider {
  const usable =
    process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC) && fs.existsSync(OSASCRIPT);
  return {
    id: "macos",
    capabilities: {
      fileConfinement: usable,
      networkOff: usable,
      processConfinement: usable,
      // No profile rule stops `kern.procargs2`, see SYSCTL_NAMES.
      processDetailsHidden: false,
    },
    async prepare(request: SandboxRequest): Promise<SandboxCommand> {
      const [program, ...args] = request.argv;
      if (!path.isAbsolute(program)) throw new Error("The sandboxed program must be absolute.");
      for (const dir of request.writableDirs) {
        for (const name of dir.protectedNames ?? []) {
          if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error("Unsupported protected name.");
        }
      }
      const marker = `mira.sandbox.${randomUUID()}`;
      const profile = buildProfile({
        writable: request.writableDirs.map((dir) => ({
          path: resolveSafePath(dir.path),
          protectedNames: dir.protectedNames ?? [],
        })),
        readOnly: request.readOnlyPaths.map(resolveSafePath),
        marker,
      });
      return {
        argv: [SANDBOX_EXEC, "-p", profile, program, ...args],
        env: request.env,
        terminate: () => terminateSandbox(marker),
      };
    },
  };
}
