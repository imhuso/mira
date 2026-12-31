import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Cookie databases of the default session and of every persistent partition. */
function listCookieStores(userDataDir: string): string[] {
  const partitions = path.join(userDataDir, "Partitions");
  const sessionDirs = [
    userDataDir,
    ...(fs.existsSync(partitions)
      ? fs.readdirSync(partitions).map((name) => path.join(partitions, name))
      : []),
  ];
  return sessionDirs
    .flatMap((dir) => [path.join(dir, "Cookies"), path.join(dir, "Network", "Cookies")])
    .filter((file) => fs.existsSync(file));
}

/**
 * Deletes cookies that an earlier version stored encrypted. The macOS package no longer encrypts
 * cookies, and Chromium cannot use a store that still has encrypted rows. Must run before any
 * session opens its store. Returns the number of deleted cookies.
 */
export function removeEncryptedCookies(
  userDataDir: string,
  onError: (file: string, err: unknown) => void,
): number {
  let removed = 0;
  for (const file of listCookieStores(userDataDir)) {
    try {
      const db = new DatabaseSync(file);
      try {
        removed += Number(
          db.prepare("DELETE FROM cookies WHERE length(encrypted_value) > 0").run().changes,
        );
      } finally {
        db.close();
      }
    } catch (err) {
      onError(file, err);
    }
  }
  return removed;
}
