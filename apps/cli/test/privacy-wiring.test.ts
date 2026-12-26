import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRIVACY_SERVICE_NAME, type PrivacyService } from "@mira/app";
import { RUNTIME_POINT } from "@mira/kernel";
import type { AgentRuntime, OutboundPrivacyFilter, RuntimeSession } from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { startCore } from "../src/index.ts";

interface PrivacyAwareRuntime extends AgentRuntime {
  readonly filters: (OutboundPrivacyFilter | undefined)[];
}

function createPrivacyRuntime(id: string): PrivacyAwareRuntime {
  const filters: (OutboundPrivacyFilter | undefined)[] = [];
  return {
    id,
    filters,
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
      outboundPrivacy: true,
    }),
    setOutboundPrivacyFilter(filter) {
      filters.push(filter);
    },
    async createSession(): Promise<RuntimeSession> {
      throw new Error("not exercised");
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not exercised");
    },
    async listModels() {
      return [];
    },
    supportedApis() {
      return [];
    },
  };
}

describe("runtime privacy filter wiring through the real rpc router", () => {
  it("attaches the privacy filter on start, on later runtime registration, and clears it on dispose", async () => {
    const runtimeA = createPrivacyRuntime("privacy-a");
    const runtimeB = createPrivacyRuntime("privacy-b");
    const core = await startCore({
      runtime: runtimeA,
      headless: true,
      listen: false,
      externalPluginDirs: false,
      runFilePath: false,
    });
    try {
      const privacy = core.kernel.services.get(PRIVACY_SERVICE_NAME);
      expect(privacy).toBeDefined();
      expect(runtimeA.filters).toHaveLength(1);
      expect(runtimeA.filters[0]).toBe(privacy);

      // A runtime registered after the router exists picks up the same filter synchronously.
      core.kernel.contributions.add(RUNTIME_POINT, runtimeB, "runtime-privacy-b");
      expect(runtimeB.filters).toHaveLength(1);
      expect(runtimeB.filters[0]).toBe(privacy);
    } finally {
      await core.dispose();
    }
    expect(runtimeA.filters.at(-1)).toBeUndefined();
    expect(runtimeB.filters.at(-1)).toBeUndefined();
  });

  it("keeps protection on when the config file only holds the settings the user changed", async () => {
    const home = await mkdtemp(join(tmpdir(), "mira-privacy-config-"));
    const previousHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = home;
    const configPath = join(home, "config.yml");
    const remote = { providerId: "acme", baseUrl: "https://api.acme.example/v1" };
    try {
      const core = await startCore({
        runtime: createPrivacyRuntime("privacy-config"),
        miraConfigPath: configPath,
        headless: true,
        listen: false,
        externalPluginDirs: false,
        runFilePath: false,
      });
      try {
        const privacy = core.kernel.services.get<PrivacyService>(PRIVACY_SERVICE_NAME);
        const changes: readonly (readonly [string, Record<string, unknown>])[] = [
          ["privacy.provider.set", { provider: "magpie", mode: "on" }],
          ["privacy.kind.set", { kind: "EMAIL", action: "block" }],
          ["privacy.set", { personal: true }],
        ];
        for (const [command, params] of changes) {
          expect(await core.router.dispatch(command, params)).toMatchObject({
            enabled: true,
            secrets: true,
          });
          expect(privacy.protects(remote)).toBe(true);
        }

        expect(await readFile(configPath, "utf8")).toContain("magpie");

        // A hand-edited file with malformed entries falls back per entry, never to "off".
        await writeFile(
          configPath,
          "privacy:\n  enabled: maybe\n  secrets:\n  kinds:\n    API_KEY: block\n    TOKEN: nonsense\n",
        );
        const status = await core.router.dispatch("privacy.status", {});
        expect(status).toMatchObject({
          enabled: true,
          secrets: true,
          kinds: expect.arrayContaining([
            expect.objectContaining({ kind: "API_KEY", action: "block" }),
            expect.objectContaining({ kind: "TOKEN", action: "mask" }),
          ]),
        });
        expect(privacy.protects(remote)).toBe(true);
      } finally {
        await core.dispose();
      }
    } finally {
      if (previousHome === undefined) delete process.env.MIRA_HOME;
      else process.env.MIRA_HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
});
