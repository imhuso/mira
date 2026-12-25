import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InMemorySecretBackend, resolveKeychainServiceName, type SecretBackend } from "./secret-backend.ts";

const CACHE_TTL_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs a helper with secrets passed on stdin only, never argv. Output may hold secret
 * material, so failures are reported through the exit code and never embedded in errors.
 */
function run(
  command: string,
  args: readonly string[],
  input?: string,
  env?: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, timeout: COMMAND_TIMEOUT_MS, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", () => resolve({ code: null, stdout: "", stderr: "" }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

/** Keys that could not reach a Secret Service, shared by every backend instance of this process. */
const unpersisted = new Map<string, InMemorySecretBackend>();

/**
 * Linux Secret Service through libsecret's `secret-tool`. Without a reachable service the
 * key stays in memory and `isPersistent` reports it.
 */
export class LinuxSecretServiceBackend implements SecretBackend {
  private readonly service: string;
  private readonly command: string;
  private readonly memory: InMemorySecretBackend;

  constructor(options: { readonly service?: string; readonly command?: string } = {}) {
    this.service = options.service ?? resolveKeychainServiceName();
    this.command = options.command ?? "secret-tool";
    let memory = unpersisted.get(this.service);
    if (!memory) {
      memory = new InMemorySecretBackend();
      unpersisted.set(this.service, memory);
    }
    this.memory = memory;
  }

  private attributes(id: string): string[] {
    return ["service", this.service, "account", id];
  }

  async get(id: string): Promise<string | undefined> {
    const held = await this.memory.get(id);
    if (held !== undefined) return held;
    const result = await run(this.command, ["lookup", ...this.attributes(id)]);
    return result.code === 0 && result.stdout ? result.stdout : undefined;
  }

  async set(id: string, value: string): Promise<void> {
    const result = await run(
      this.command,
      ["store", `--label=Mira: ${id}`, ...this.attributes(id)],
      value,
    );
    if (result.code === 0) {
      await this.memory.delete(id);
      return;
    }
    await this.memory.set(id, value);
    console.warn(
      `[mira:secrets] No Secret Service available; "${id}" is kept in memory only and will be lost on restart.`,
    );
  }

  async delete(id: string): Promise<void> {
    await this.memory.delete(id);
    await run(this.command, ["clear", ...this.attributes(id)]);
  }

  async list(): Promise<readonly string[]> {
    const result = await run(this.command, ["search", "--all", "service", this.service]);
    const ids = new Set(await this.memory.list());
    // `search` splits attributes and values between stdout and stderr depending on the version.
    for (const match of `${result.stdout}\n${result.stderr}`.matchAll(/^attribute\.account = (.+)$/gm)) {
      ids.add(match[1]!);
    }
    return [...ids].sort();
  }

  async isPersistent(id: string): Promise<boolean> {
    return (await this.memory.get(id)) === undefined;
  }
}

/** Exit code of the script when this one input cannot be transformed. */
const BAD_DATA_EXIT = 3;

/** DPAPI bound to the current Windows user; base64 on stdin and stdout keeps any value intact. */
function dpapiScript(operation: "Protect" | "Unprotect"): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$raw = [Console]::In.ReadToEnd().Trim()",
    `try { $in = [Convert]::FromBase64String($raw); $out = [Security.Cryptography.ProtectedData]::${operation}($in, $null, 'CurrentUser') } catch { exit ${BAD_DATA_EXIT} }`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("; ");
}

/**
 * `undefined` means DPAPI rejected this input. Anything else that goes wrong (no
 * PowerShell, a timeout) affects every secret and throws.
 */
async function dpapi(
  powershell: string,
  operation: "Protect" | "Unprotect",
  base64: string,
): Promise<string | undefined> {
  // A PSModulePath inherited from PowerShell 7 stops 5.1 from loading its own modules.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
  );
  const result = await run(
    powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", dpapiScript(operation)],
    base64,
    env,
  );
  if (result.code === BAD_DATA_EXIT) return undefined;
  if (result.code !== 0 || !result.stdout) {
    throw new Error(`Windows DPAPI ${operation} failed (exit ${result.code ?? "unavailable"})`);
  }
  return result.stdout.trim();
}

/** Windows: one DPAPI-encrypted file per secret under `<MIRA_HOME>/secrets`. */
export class WindowsDpapiBackend implements SecretBackend {
  private readonly directory: string;
  private readonly powershell: string;
  private readonly cache = new Map<string, { readonly value: string; readonly expiresAt: number }>();

  constructor(
    miraHomeDir = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira"),
    powershell = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
  ) {
    this.directory = path.join(miraHomeDir, "secrets");
    this.powershell = powershell;
  }

  /** Hex names stay distinct on case-insensitive file systems and hold any id. */
  private file(id: string): string {
    return path.join(this.directory, `${Buffer.from(id, "utf8").toString("hex")}.dpapi`);
  }

  async get(id: string): Promise<string | undefined> {
    const cached = this.cache.get(id);
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    let encrypted: string;
    try {
      encrypted = await fs.readFile(this.file(id), "utf8");
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return undefined;
      // A file owned by another user concerns this secret only.
      if (code === "EACCES" || code === "EPERM") return this.unreadable(id);
      throw error;
    }
    const decrypted = await dpapi(this.powershell, "Unprotect", encrypted);
    if (decrypted === undefined) return this.unreadable(id);
    const value = Buffer.from(decrypted, "base64").toString("utf8");
    this.cache.set(id, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  }

  private unreadable(id: string): undefined {
    console.warn(`[mira:secrets] "${id}" cannot be decrypted; enter the key again to replace it.`);
    return undefined;
  }

  async set(id: string, value: string): Promise<void> {
    const encrypted = await dpapi(this.powershell, "Protect", Buffer.from(value, "utf8").toString("base64"));
    if (encrypted === undefined) throw new Error("Windows DPAPI Protect failed");
    await fs.mkdir(this.directory, { recursive: true });
    const target = this.file(id);
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temporary, encrypted, { mode: 0o600 });
    await fs.rename(temporary, target);
    this.cache.set(id, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  async delete(id: string): Promise<void> {
    this.cache.delete(id);
    await fs.rm(this.file(id), { force: true });
  }

  async list(): Promise<readonly string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.directory);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith(".dpapi"))
      .map((name) => Buffer.from(name.slice(0, -".dpapi".length), "hex").toString("utf8"))
      .sort();
  }
}
