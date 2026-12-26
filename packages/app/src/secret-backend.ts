import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_KEYCHAIN_SERVICE = "com.mira.desktop";

export function resolveKeychainServiceName(miraHomeDir?: string): string {
  const defaultHome = path.resolve(path.join(os.homedir(), ".mira"));
  const effectiveHome = path.resolve(
    miraHomeDir?.trim() || process.env.MIRA_HOME?.trim() || defaultHome,
  );
  if (effectiveHome === defaultHome) {
    return DEFAULT_KEYCHAIN_SERVICE;
  }
  const base = path
    .basename(effectiveHome)
    .replace(/^\.+/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${DEFAULT_KEYCHAIN_SERVICE}.${base || "custom"}`;
}

export interface SecretBackend {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
  list(): Promise<readonly string[]>;
  /** False when the stored value will not survive this process. Absent means always persistent. */
  isPersistent?(id: string): Promise<boolean>;
}

/**
 * In-memory secret backend for unit tests and ephemeral headless runs.
 */
export class InMemorySecretBackend implements SecretBackend {
  private readonly store = new Map<string, string>();

  async get(id: string): Promise<string | undefined> {
    return this.store.get(id);
  }

  async set(id: string, value: string): Promise<void> {
    this.store.set(id, value);
  }

  async delete(id: string): Promise<void> {
    this.store.delete(id);
  }

  async list(): Promise<readonly string[]> {
    return [...this.store.keys()].sort();
  }

  async isPersistent(_id: string): Promise<boolean> {
    return false;
  }
}
