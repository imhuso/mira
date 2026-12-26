import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_CORE_HTTP_PORT = 43190;

export interface CoreRunInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly startedAt: string;
}

export function defaultRunFilePath(): string {
  const explicit = process.env.MIRA_RUN_FILE?.trim();
  if (explicit) {
    return explicit;
  }
  const miraHome = process.env.MIRA_HOME?.trim() || join(homedir(), ".mira");
  return join(miraHome, "run", "core.json");
}

export async function writeCoreRunFile(
  info: CoreRunInfo,
  filePath: string = defaultRunFilePath(),
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    // Ignore on platforms/filesystems that do not support POSIX chmod.
  }
  const content = `${JSON.stringify(info, null, 2)}\n`;
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(filePath, 0o600);
  } catch {
    // Ignore on platforms/filesystems that do not support POSIX chmod.
  }
}

export async function readCoreRunFile(
  filePath: string = defaultRunFilePath(),
): Promise<CoreRunInfo | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CoreRunInfo>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.host === "string" &&
      typeof parsed.port === "number" &&
      typeof parsed.url === "string" &&
      typeof parsed.wsUrl === "string" &&
      typeof parsed.token === "string" &&
      typeof parsed.startedAt === "string"
    ) {
      return parsed as CoreRunInfo;
    }
    return null;
  } catch {
    return null;
  }
}

export async function removeCoreRunFile(
  expectedToken: string,
  filePath: string = defaultRunFilePath(),
): Promise<void> {
  const current = await readCoreRunFile(filePath);
  if (!current || current.token !== expectedToken) {
    return;
  }
  try {
    await unlink(filePath);
  } catch {
    // Already removed.
  }
}

/**
 * Reads or creates a persistent 256-bit HMAC secret (`jump.key`, mode `0600`)
 * alongside `core.json` so signed `/open/...` deep-link jump URLs remain valid
 * across Mira / Core restarts while keeping the WebSocket RPC `token` ephemeral.
 */
export async function readOrCreateJumpSecret(
  runFilePath: string = defaultRunFilePath(),
): Promise<string> {
  const dir = dirname(runFilePath);
  const keyPath = join(dir, "jump.key");
  try {
    const existing = (await readFile(keyPath, "utf8")).trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return existing;
    }
  } catch {
    // Key file does not exist yet; create below.
  }

  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    // Ignore on platforms/filesystems without POSIX chmod.
  }

  const created = randomBytes(32).toString("hex");
  await writeFile(keyPath, `${created}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(keyPath, 0o600);
  } catch {
    // Ignore on platforms/filesystems without POSIX chmod.
  }
  return created;
}
