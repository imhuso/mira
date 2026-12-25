import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretService, InMemorySecretBackend } from "@mira/app";
import type { AgentRuntime } from "@mira/runtime-api";
import { SECRETARY_CONTRIBUTION_POINT } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { executeCli, startCore } from "../src/index.ts";

const runtime = {
  id: "stub",
  capabilities: () => ({ listModels: false, modelProviders: false }),
  supportedApis: () => [],
  async listModels() {
    return [];
  },
} as unknown as AgentRuntime;

describe("mira secretary set", () => {
  it("stores and clears --driverModel through the CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mira-cli-secretary-"));
    const runFile = join(dir, "core.json");
    const miraConfigPath = join(dir, "config.yml");
    const core = await startCore({
      runtime,
      miraConfigPath,
      configPath: join(dir, "plugins.yml"),
      secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      storePath: false,
      externalPluginDirs: false,
      headless: true,
      listen: true,
      port: 0,
      runFilePath: runFile,
    });
    core.kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "test-secretary");

    const set = async (driverModel: string): Promise<number> =>
      executeCli(["secretary", "set", "--driverModel", driverModel, "--json"], {
        runFilePath: runFile,
        io: { stdout: () => {}, stderr: () => {} },
      });

    try {
      expect(await set("stub/driver-1:low")).toBe(0);
      expect(await readFile(miraConfigPath, "utf8")).toContain("driverModel: stub/driver-1:low");

      expect(await set("")).toBe(0);
      expect(await readFile(miraConfigPath, "utf8")).not.toContain("driverModel");
    } finally {
      await core.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
