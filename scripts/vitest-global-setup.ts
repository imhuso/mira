import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Isolates Vitest unit tests from the developer's real `~/.mira/` directory so
 * tests that instantiate default services/routers can never mutate `~/.mira/config.yml`,
 * `~/.mira/plugins.yml`, or `~/.mira/state.sqlite`.
 */
export default function globalSetup(): () => void {
  const tempHome = mkdtempSync(path.join(os.tmpdir(), "mira-vitest-home-"));
  process.env.MIRA_HOME = tempHome;
  process.env.MIRA_CONFIG_PATH = path.join(tempHome, "config.yml");
  process.env.MIRA_PLUGINS_PATH = path.join(tempHome, "plugins.yml");
  process.env.MIRA_STORE_PATH = path.join(tempHome, "state.sqlite");
  // Tests may launch real Chrome under a temporary HOME, where macOS would pop a "Keychain Not Found" dialog.
  process.env.MIRA_BROWSER_MOCK_KEYCHAIN = "1";
  process.env.LANG = "en_US.UTF-8";
  process.env.LC_ALL = "en_US.UTF-8";
  process.env.LC_MESSAGES = "en_US.UTF-8";
  process.env.LANGUAGE = "en_US:en";

  return () => {
    try {
      rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on exit
    }
  };
}
