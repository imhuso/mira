import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import { EvalKernelManager } from "../src/tools/eval-tool.ts";
import { SessionFileLedger } from "../src/tools/file-ledger.ts";
import { TeamModeService } from "../src/team-mode-service.ts";

describe("Perf Batch 1: Core memory & subprocess hygiene", () => {
  it("EvalKernelManager sweeps idle kernels and enforces maxKernels LRU bound", async () => {
    const manager = new EvalKernelManager({
      idleTimeoutMs: 5_000,
      maxKernels: 2,
    });
    try {
      const r1 = await manager.execute({ lang: "bun", code: "console.log(1)" }, { cwd: process.cwd() });
      expect(r1.isError).not.toBe(true);
      expect(manager.kernelCount()).toBe(1);

      const r2 = await manager.execute(
        { lang: "bun", code: "console.log(2)" },
        { cwd: "/tmp" },
      );
      expect(r2.isError).not.toBe(true);
      expect(manager.kernelCount()).toBe(2);

      const r3 = await manager.execute(
        { lang: "bun", code: "console.log(3)" },
        { cwd: "/" },
      );
      expect(r3.isError).not.toBe(true);
      expect(manager.kernelCount()).toBe(2);

      // Fast-forward clock beyond idleTimeoutMs to verify sweep reclaims idle kernels.
      const disposed = manager.sweepIdleKernels(Date.now() + 10_000);
      expect(disposed).toBe(2);
      expect(manager.kernelCount()).toBe(0);
    } finally {
      manager.disposeAll();
    }
  });

  it("SessionFileLedger caps tracked sessions at 256 with LRU eviction", () => {
    const ledger = new SessionFileLedger();
    for (let i = 0; i < 300; i += 1) {
      ledger.recordSeen({
        sessionId: `sess-${i}`,
        absPath: "/tmp/file.ts",
        tag: "ABCD",
        totalLines: 10,
        ranges: [{ start: 1, end: 10 }],
      });
    }
    // Oldest session should be evicted, newest retained
    expect(
      ledger.hasSeenExactSlice("sess-0", "/tmp/file.ts", "ABCD", [
        { start: 1, end: 10 },
      ]),
    ).toBe(false);
    expect(
      ledger.hasSeenExactSlice("sess-299", "/tmp/file.ts", "ABCD", [
        { start: 1, end: 10 },
      ]),
    ).toBe(true);
  });

  it("TeamModeService evicts per-session state on archived/disposed session.updated", () => {
    const kernel = createKernel();
    const svc = new TeamModeService(kernel);
    try {
      kernel.events.emit("session.event", {
        sessionId: "sess-team-1",
        event: {
          type: "usage",
          tokens: { inputTokens: 1000, outputTokens: 200 },
        },
      });
      expect(
        (svc as unknown as { contextTokensBySession: Map<string, number> })
          .contextTokensBySession.has("sess-team-1"),
      ).toBe(true);

      kernel.events.emit("session.updated", {
        id: "sess-team-1",
        archived: true,
        status: "idle",
      });
      expect(
        (svc as unknown as { contextTokensBySession: Map<string, number> })
          .contextTokensBySession.has("sess-team-1"),
      ).toBe(false);
    } finally {
      svc.dispose();
    }
  });
});
