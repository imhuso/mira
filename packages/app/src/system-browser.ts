import { spawn } from "node:child_process";

/**
 * Opens an `http(s)` URL in the system default browser. Never throws; other
 * protocols are ignored.
 */
export function openSystemBrowserUrl(rawUrl: string): Promise<void> {
  // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
  return new Promise<void>((resolve) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        resolve();
        return;
      }
      const normalized = parsed.toString();
      const bin =
        process.platform === "darwin"
          ? "open"
          : process.platform === "win32"
            ? "rundll32"
            : "xdg-open";
      const args =
        process.platform === "win32"
          ? ["url.dll,FileProtocolHandler", normalized]
          : [normalized];
      const child = spawn(bin, args, { stdio: "ignore", detached: true });
      child.unref();
      child.on("error", () => resolve());
      child.on("spawn", () => resolve());
    } catch {
      resolve();
    }
  });
}
