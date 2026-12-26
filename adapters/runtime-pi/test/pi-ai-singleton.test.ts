import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import "../src/pi-runtime.ts";

function resolvePackageDir(fromDir: string, pkgName: string): string {
  let cursor = path.resolve(fromDir);
  while (true) {
    const candidate = path.join(cursor, "node_modules", pkgName);
    if (fs.existsSync(candidate)) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Unable to resolve ${pkgName} from ${fromDir}`);
    }
    cursor = parent;
  }
}

describe("pi-ai singleton resolution for bundled OAuth flows", () => {
  const runtimePiDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );

  it("resolves @earendil-works/pi-ai to a single physical instance across runtime-pi and pi-coding-agent", () => {
    const directPiAiDir = resolvePackageDir(
      runtimePiDir,
      "@earendil-works/pi-ai",
    );
    const codingAgentDir = resolvePackageDir(
      runtimePiDir,
      "@earendil-works/pi-coding-agent",
    );
    const codingAgentPiAiDir = resolvePackageDir(
      codingAgentDir,
      "@earendil-works/pi-ai",
    );
    const agentCoreDir = resolvePackageDir(
      codingAgentDir,
      "@earendil-works/pi-agent-core",
    );
    const agentCorePiAiDir = resolvePackageDir(
      agentCoreDir,
      "@earendil-works/pi-ai",
    );

    expect(codingAgentPiAiDir).toBe(directPiAiDir);
    expect(agentCorePiAiDir).toBe(directPiAiDir);
  });

  it("shares registerBunOAuthFlows() state with pi-coding-agent's pi-ai OAuth loader", async () => {
    const codingAgentDir = resolvePackageDir(
      runtimePiDir,
      "@earendil-works/pi-coding-agent",
    );
    const codingAgentPiAiDir = resolvePackageDir(
      codingAgentDir,
      "@earendil-works/pi-ai",
    );
    const loadModulePath = path.join(
      codingAgentPiAiDir,
      "dist",
      "auth",
      "oauth",
      "load.js",
    );

    const loadMod = (await import(pathToFileURL(loadModulePath).href)) as {
      loadGoogleAiUltraOAuth: () => Promise<{
        login?: unknown;
        refresh?: unknown;
      }>;
    };

    const flow = await loadMod.loadGoogleAiUltraOAuth();
    expect(typeof flow.login).toBe("function");
    expect(typeof flow.refresh).toBe("function");
  });

  it("resolves googleAiUltraProvider OAuth flow (login/refresh/toAuth) and googleInteractionsApi stream module", async () => {
    const { googleAiUltraProvider } = await import(
      "@earendil-works/pi-ai/providers/google-ai-ultra"
    );
    const provider = googleAiUltraProvider({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
    });
    expect(typeof provider.auth?.oauth?.login).toBe("function");
    expect(typeof provider.auth?.oauth?.refresh).toBe("function");
    expect(typeof provider.auth?.oauth?.toAuth).toBe("function");
    expect(typeof provider.stream).toBe("function");
    expect(typeof provider.streamSimple).toBe("function");

    const googleInteractionsApi = await import("@earendil-works/pi-ai/api/google-interactions");
    expect(typeof googleInteractionsApi.stream).toBe("function");
    expect(typeof googleInteractionsApi.streamSimple).toBe("function");
  });
});
