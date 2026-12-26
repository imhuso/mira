import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { killProcessGroup } from "../src/process-tree.ts";
import { LinuxSecretServiceBackend, WindowsDpapiBackend } from "../src/secret-backends.ts";
import { createSecretService } from "../src/secret-store.ts";
import { isPathInsideAllowedRoot, isSecretFilePath } from "../src/tool-permissions.ts";

/** Real OS secret storage is only touched on the disposable CI runner. */
const realStore = process.env.MIRA_PLATFORM_CI === "1" && process.platform !== "darwin";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("process tree termination", () => {
  // Real processes: the intervals only keep them alive until killed; fake timers cannot reach them.
  it("ends the grandchild together with the spawned child", async () => {
    const script = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "console.log(child.pid);",
      "setInterval(() => {}, 1000);",
    ].join("");
    const parent = spawn(process.execPath, ["-e", script], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const grandchild = await new Promise<number>((resolve) => {
      parent.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
    });
    expect(isAlive(grandchild)).toBe(true);

    killProcessGroup(parent.pid!, "SIGKILL");

    await vi.waitFor(() => expect(isAlive(grandchild)).toBe(false), { timeout: 5_000 });
  });
});

describe("Linux without a Secret Service", () => {
  it("keeps the key for this process and reports it as not persistent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const options = { service: "com.mira.test.no-secret-service", command: "mira-missing-secret-tool" };
    const secrets = createSecretService({ backend: new LinuxSecretServiceBackend(options), env: {} });

    await secrets.set("provider", "test-value");

    const other = createSecretService({ backend: new LinuxSecretServiceBackend(options), env: {} });
    expect(await other.get("provider")).toBe("test-value");
    expect(await other.isPersistent("provider")).toBe(false);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("test-value");
    warn.mockRestore();
  });
});

const dpapiFile = (home: string, id: string): string =>
  path.join(home, "secrets", `${Buffer.from(id, "utf8").toString("hex")}.dpapi`);

describe("Windows DPAPI that cannot run", () => {
  it("throws instead of reporting the key as absent", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dpapi-"));
    try {
      fs.mkdirSync(path.join(home, "secrets"));
      fs.writeFileSync(dpapiFile(home, "provider"), "AAAA");
      const backend = new WindowsDpapiBackend(home, "mira-missing-powershell");

      await expect(backend.get("provider")).rejects.toThrow("Windows DPAPI Unprotect failed");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.runIf(realStore && process.platform === "win32")("Windows DPAPI damaged secret", () => {
  it("loses only that key, warns with its id and recovers when it is entered again", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dpapi-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const writer = new WindowsDpapiBackend(home);
      await writer.set("damaged", "damaged-value");
      await writer.set("intact", "intact-value");

      for (const content of ["not base64 !", Buffer.from("foreign blob").toString("base64"), ""]) {
        fs.writeFileSync(dpapiFile(home, "damaged"), content);
        expect(await new WindowsDpapiBackend(home).get("damaged")).toBeUndefined();
      }
      const reader = new WindowsDpapiBackend(home);
      expect(await reader.get("intact")).toBe("intact-value");
      const warnings = warn.mock.calls.flat().join(" ");
      expect(warnings).toContain('"damaged"');
      expect(warnings).not.toContain("-value");

      await reader.set("damaged", "entered-again");
      expect(await new WindowsDpapiBackend(home).get("damaged")).toBe("entered-again");
    } finally {
      warn.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);
});

describe.runIf(realStore)("OS secret storage", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-secret-"));
  const storeUrl = fileURLToPath(new URL("../src/secret-store.ts", import.meta.url));
  const inNewProcess = (body: string): string =>
    execFileSync(
      "bun",
      ["-e", `import { createSecretService } from ${JSON.stringify(storeUrl)}; const s = createSecretService(); ${body}`],
      { env: { ...process.env, MIRA_HOME: home }, encoding: "utf8", cwd: path.dirname(fileURLToPath(import.meta.url)) },
    ).trim();

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("keeps a key across processes and never writes it in plain text", () => {
    const value = "throwaway value 中文 \"quoted\"";
    inNewProcess(`await s.set("ci-throwaway", ${JSON.stringify(value)});`);
    try {
      expect(
        JSON.parse(
          inNewProcess(
            `console.log(JSON.stringify([await s.get("ci-throwaway"), await s.isPersistent("ci-throwaway"), await s.list()]));`,
          ),
        ),
      ).toEqual([value, true, ["ci-throwaway"]]);
      for (const entry of fs.readdirSync(home, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        expect(fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")).not.toContain("throwaway value");
      }
    } finally {
      inNewProcess(`await s.delete("ci-throwaway");`);
    }
    expect(inNewProcess(`console.log(String(await s.get("ci-throwaway")));`)).toBe("undefined");
  }, 90_000);
});

describe.runIf(process.platform === "win32")("Windows path protection", () => {
  it("treats differently cased protected entries as protected", () => {
    const root = os.tmpdir();
    expect(isPathInsideAllowedRoot(root, path.join(root, ".GIT", "config"))).toBe(false);
    expect(isPathInsideAllowedRoot(root, path.join(root, ".ENV"))).toBe(false);
  });

  it("recognises Mira credentials written with backslashes under the user home", () => {
    expect(isSecretFilePath(`${os.homedir().toUpperCase()}\\.mira\\secrets\\6162.dpapi`)).toBe(true);
    expect(isSecretFilePath(path.join(os.homedir(), ".mira", "run", "core.json"))).toBe(true);
  });
});
