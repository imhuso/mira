import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { InMemorySecretBackend, resolveKeychainServiceName, type SecretBackend } from "./secret-backend.ts";
import { LinuxSecretServiceBackend, WindowsDpapiBackend } from "./secret-backends.ts";

const execFileAsync = promisify(execFile);

// `scripts/dev-seed.ts` imports these from here.
export { resolveKeychainServiceName, type SecretBackend };

export const SECRET_REF_PREFIX = "secret://";

function createPlatformSecretBackend(): SecretBackend {
  switch (process.platform) {
    case "darwin":
      return new MacOsKeychainBackend();
    case "win32":
      return new WindowsDpapiBackend();
    case "linux":
      return new LinuxSecretServiceBackend();
    default:
      return new InMemorySecretBackend();
  }
}

/**
 * macOS Keychain backend using the system `/usr/bin/security` utility.
 * Falls back cleanly to undefined when a secret is not present.
 */
const KEYCHAIN_CACHE_TTL_MS = 30_000;

export class MacOsKeychainBackend implements SecretBackend {
  private readonly service: string;
  private readonly cache = new Map<
    string,
    { readonly value: string | undefined; readonly expiresAt: number }
  >();

  constructor(service = resolveKeychainServiceName()) {
    this.service = service;
  }

  async get(id: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.cache.get(id);
    if (cached && now < cached.expiresAt) {
      return cached.value;
    }
    try {
      const { stdout } = await execFileAsync("/usr/bin/security", [
        "find-generic-password",
        "-s",
        this.service,
        "-a",
        id,
        "-w",
      ]);
      const val = stdout.replace(/\r?\n$/, "");
      const result = val.length > 0 ? val : undefined;
      this.cache.set(id, { value: result, expiresAt: now + KEYCHAIN_CACHE_TTL_MS });
      return result;
    } catch {
      this.cache.set(id, { value: undefined, expiresAt: now + KEYCHAIN_CACHE_TTL_MS });
      return undefined;
    }
  }

  async set(id: string, value: string): Promise<void> {
    await execFileAsync("/usr/bin/security", [
      "add-generic-password",
      "-U",
      "-s",
      this.service,
      "-a",
      id,
      "-w",
      value,
    ]);
    this.cache.set(id, {
      value,
      expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS,
    });
  }

  async delete(id: string): Promise<void> {
    this.cache.delete(id);
    try {
      await execFileAsync("/usr/bin/security", [
        "delete-generic-password",
        "-s",
        this.service,
        "-a",
        id,
      ]);
    } catch {
      // Ignore if item does not exist.
    }
  }

  async list(): Promise<readonly string[]> {
    try {
      // `dump-keychain` without `-d` prints item attributes only, never secret values.
      const { stdout } = await execFileAsync("/usr/bin/security", ["dump-keychain"]);
      const ids = new Set<string>();
      const blocks = stdout.split(/\n(?=keychain: )/);
      const escapedSvc = this.service.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const svcRegex = new RegExp(`"svce"<blob>="${escapedSvc}"`);
      const acctRegex = /"acct"<blob>="([^"]+)"/;
      for (const block of blocks) {
        if (!svcRegex.test(block)) {
          continue;
        }
        const match = acctRegex.exec(block);
        if (match?.[1]) {
          ids.add(match[1]);
        }
      }
      return [...ids].sort();
    } catch {
      return [];
    }
  }
}

export function secretIdFromRef(refOrId: string): string {
  return refOrId.startsWith(SECRET_REF_PREFIX)
    ? refOrId.slice(SECRET_REF_PREFIX.length)
    : refOrId;
}

export function secretRefForId(id: string): string {
  const clean = secretIdFromRef(id).trim();
  if (!clean) {
    throw new Error("Secret id must be non-empty");
  }
  return `${SECRET_REF_PREFIX}${clean}`;
}

export function isSecretRef(value: string): boolean {
  return (
    value.startsWith(SECRET_REF_PREFIX) &&
    value.length > SECRET_REF_PREFIX.length
  );
}

export function secretEnvVarName(refOrId: string): string {
  const id = secretIdFromRef(refOrId);
  const normalized = id.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `MIRA_SECRET_${normalized}`;
}

export interface SecretServiceOptions {
  readonly backend?: SecretBackend;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface SecretService {
  get(refOrId: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<string>;
  delete(refOrId: string): Promise<void>;
  has(refOrId: string): Promise<boolean>;
  list(): Promise<readonly string[]>;
  /** False when the key is only held in memory and is lost on restart. */
  isPersistent(refOrId: string): Promise<boolean>;
  toRef(id: string): string;
  envVarName(refOrId: string): string;
}

export function createSecretService(
  options: SecretServiceOptions = {},
): SecretService {
  const backend: SecretBackend = options.backend ?? createPlatformSecretBackend();
  const env = options.env ?? process.env;

  return {
    async get(refOrId: string): Promise<string | undefined> {
      const id = secretIdFromRef(refOrId);
      if (!id) {
        return undefined;
      }
      const envName = secretEnvVarName(id);
      const fromEnv = env[envName];
      if (typeof fromEnv === "string" && fromEnv.length > 0) {
        return fromEnv;
      }
      return backend.get(id);
    },

    async set(id: string, value: string): Promise<string> {
      const cleanId = secretIdFromRef(id).trim();
      if (!cleanId) {
        throw new Error("Secret id must be non-empty");
      }
      await backend.set(cleanId, value);
      return secretRefForId(cleanId);
    },

    async delete(refOrId: string): Promise<void> {
      const id = secretIdFromRef(refOrId);
      if (!id) {
        return;
      }
      await backend.delete(id);
    },

    async has(refOrId: string): Promise<boolean> {
      const val = await this.get(refOrId);
      return val !== undefined && val.length > 0;
    },

    async list(): Promise<readonly string[]> {
      const ids = new Set<string>(await backend.list());
      for (const [k, v] of Object.entries(env)) {
        if (k.startsWith("MIRA_SECRET_") && typeof v === "string" && v.length > 0) {
          const derived = k.slice("MIRA_SECRET_".length).toLowerCase();
          if (derived) {
            ids.add(derived);
          }
        }
      }
      return [...ids].sort();
    },

    async isPersistent(refOrId: string): Promise<boolean> {
      return (await backend.isPersistent?.(secretIdFromRef(refOrId))) ?? true;
    },

    toRef(id: string): string {
      return secretRefForId(id);
    },

    envVarName(refOrId: string): string {
      return secretEnvVarName(refOrId);
    },
  };
}
