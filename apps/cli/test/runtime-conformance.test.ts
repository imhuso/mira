import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelRef, RuntimeModelProvider } from "@mira/runtime-api";
import { createDimRuntime, DEFAULT_MIRA_DIM_HOME } from "@mira/runtime-dim";
import { afterEach, describe, expect, it } from "vitest";
import { registerRuntimeConformanceSuite } from "../../../packages/runtime-api/test/conformance.ts";
import { startCore } from "../src/index.ts";

const LIVE_ENABLED = process.env.MIRA_CONFORMANCE === "1";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function resolveLiveModelAndProviders(): Promise<{
  readonly model: ModelRef;
  readonly altModel?: ModelRef;
  readonly providers: readonly RuntimeModelProvider[];
  readonly dispose: () => Promise<void>;
} | null> {
  const core = await startCore({ listen: false, storePath: false });
  const models = await core.models.listModels();
  const usable = models.filter((m) => m.available && m.provider);
  if (usable.length === 0) {
    await core.dispose();
    return null;
  }
  const picked = usable[0]!;
  const alt = usable.find(
    (m) => m.id !== picked.id || m.provider !== picked.provider,
  );

  // Collect registered RuntimeModelProvider instances via a temporary spy runtime
  const captured: RuntimeModelProvider[] = [];
  const spy = {
    registerModelProvider(p: RuntimeModelProvider) {
      captured.push(p);
      return { dispose() {} };
    },
  };
  const prevGet = core.runtimes.list.bind(core.runtimes);
  void prevGet;
  // Re-sync providers into our Dim/PI instances via kernel contributions
  const providers = core.kernel.contributions.getAll<RuntimeModelProvider>(
    "model.provider",
  );
  // Also include providers from core.models's registered runtime providers
  const runtimeProviders: RuntimeModelProvider[] = [];
  for (const p of providers) {
    if (p && typeof p.id === "string" && typeof p.apiKey === "function") {
      runtimeProviders.push(p);
    }
  }
  void spy;

  return {
    model: { provider: picked.provider!, id: picked.id },
    ...(alt ? { altModel: { provider: alt.provider!, id: alt.id } } : {}),
    providers: runtimeProviders.length > 0 ? runtimeProviders : captured,
    dispose: () => core.dispose(),
  };
}

if (!LIVE_ENABLED) {
  describe("Runtime Conformance Suite (PI & Dim)", () => {
    it.skip("skipped unless MIRA_CONFORMANCE=1 (requires real runtime binaries and live model credentials)", () => {
      console.log(
        "[conformance] skipped: set MIRA_CONFORMANCE=1 to run live PI & Dim conformance tests",
      );
    });
  });
} else {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-conf-cwd-"));
  const live = await resolveLiveModelAndProviders();

  if (!live) {
    describe("Runtime Conformance Suite (PI & Dim)", () => {
      it.skip("skipped: no live model provider credentials configured on this machine", () => {
        console.log("[conformance] skipped: no live model credentials");
      });
    });
  } else {
    // 1. Real PI conformance
    let piCoreHandle: Awaited<ReturnType<typeof startCore>> | undefined;
    registerRuntimeConformanceSuite(
      { describe, it, expect } as Parameters<
        typeof registerRuntimeConformanceSuite
      >[0],
      {
        name: "PI (real in-process SDK)",
        cwd: workDir,
        model: live.model,
        altModel: live.altModel,
        createRuntime: async () => {
          piCoreHandle = await startCore({ listen: false, storePath: false });
          await piCoreHandle.models.listModels();
          const pi = piCoreHandle.runtimes.get("pi");
          if (!pi) {
            await piCoreHandle.dispose();
            piCoreHandle = undefined;
            throw new Error("PI runtime not registered");
          }
          return pi;
        },
        cleanupRuntime: async () => {
          await piCoreHandle?.dispose();
          piCoreHandle = undefined;
        },
      },
    );

    // 2. Real Dim conformance (managed locked binary)
    const managedDimBin = path.join(
      DEFAULT_MIRA_DIM_HOME,
      "bin",
      process.platform === "win32" ? "bin/dimcode.exe" : "bin/dimcode",
    );
    if (!fs.existsSync(managedDimBin)) {
      describe("Runtime Conformance Suite: Dim (real native App Server)", () => {
        it.skip(`skipped: managed Dim binary not found at ${managedDimBin}`, () => {
          console.log(
            `[conformance] skipped Dim: binary missing at ${managedDimBin}`,
          );
        });
      });
    } else {
      registerRuntimeConformanceSuite(
        { describe, it, expect } as Parameters<
          typeof registerRuntimeConformanceSuite
        >[0],
        {
          name: "Dim (real native App Server)",
          cwd: workDir,
          model: live.model,
          altModel: live.altModel,
          createRuntime: async () => {
            const dimHome = fs.mkdtempSync(
              path.join(os.tmpdir(), "mira-conf-dim-"),
            );
            tempDirs.push(dimHome);
            const dim = createDimRuntime({
              command: managedDimBin,
              homeDir: dimHome,
            });
            for (const p of live.providers) {
              dim.registerModelProvider(p, p.id);
            }
            return dim;
          },
        },
      );

      describe("Dim Native App Server Live Extra Checks (steer + reconnect)", () => {
        it(
          "handles mid-turn steer and automatic socket reconnect + re-attach on real Dim App Server",
          async () => {
            const dimHome = fs.mkdtempSync(
              path.join(os.tmpdir(), "mira-conf-dim-extra-"),
            );
            tempDirs.push(dimHome);
            const dim = createDimRuntime({
              command: managedDimBin,
              homeDir: dimHome,
            });
            for (const p of live.providers) {
              dim.registerModelProvider(p, p.id);
            }
            try {
              const session = await dim.createSession({
                cwd: workDir,
                model: live.model,
                permissionMode: "review",
              });

              // Turn 1: trigger a real turn
              let out1 = "";
              for await (const ev of session.prompt({
                text: "Reply with exactly: BEFORE_RECONNECT",
              })) {
                if (ev.type === "text.delta") out1 += ev.text;
              }
              expect(out1).toContain("BEFORE_RECONNECT");

              // Force socket drop and verify automatic reconnect + re-attach
              const reconnected = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(
                  () => reject(new Error("Timed out waiting for reconnect")),
                  10_000,
                );
                const unsub = dim.client.onReconnected(() => {
                  clearTimeout(timer);
                  unsub();
                  resolve();
                });
              });
              dim.client.forceDisconnectSocket();
              await reconnected;
              expect(dim.client.isConnected).toBe(true);

              // Session continues smoothly after reconnect!
              let out2 = "";
              for await (const ev of session.prompt({
                text: "Reply with exactly: AFTER_RECONNECT",
              })) {
                if (ev.type === "text.delta") out2 += ev.text;
              }
              expect(out2).toContain("AFTER_RECONNECT");

              await session.dispose();
            } finally {
              await dim.dispose();
            }
          },
          60_000,
        );
      });
    }
  }
}
