import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { LayeredConfigService } from "../src/config/index.ts";
import type { SessionService } from "../src/session-service.ts";
import { UNATTENDED_PAGE_ID, UnattendedService } from "../src/unattended-service.ts";

interface PageLike {
  readonly id: string;
  render(ctx: { filter?: string; query?: string }): Promise<{
    filters?: { tabs?: { value: string; count?: number }[] };
    blocks: { type: string; items?: { id: string }[] }[];
  }>;
}

describe("unattended ledger page batches", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("shows only the current batch by default, older settled entries under history, open blockers across batches", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ledger-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ledger-repo-"));
    dirs.push(miraHome, repoDir);

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");
    const sessions = {
      getSession: () => undefined,
      listSessions: () => [],
    } as unknown as SessionService;
    const svc = new UnattendedService(kernel, sessions, { configService: layered });

    const base = { sessionId: "cli", repoRoot: repoDir } as const;
    const oldDecision = await svc.logEntry({
      ...base, kind: "decision", topic: "旧", choice: "a", basis: "b", batchId: "batch_old",
    });
    const oldBlocker = await svc.logEntry({
      ...base, kind: "blocker", point: "p", question: "旧未决", recommend: "x", resume: "y",
      options: [{ label: "x" }, { label: "z" }], batchId: "batch_old",
    });
    const oldResolved = await svc.logEntry({
      ...base, kind: "blocker", point: "p", question: "旧已解", recommend: "x", resume: "y",
      options: [{ label: "x" }, { label: "z" }], batchId: "batch_old",
    });
    await svc.resolveBlocker(oldResolved.id, { choice: "x" });

    await svc.set({ scope: "all", on: true, cwd: repoDir });
    const newDecision = await svc.logEntry({
      ...base, kind: "decision", topic: "新", choice: "a", basis: "b",
    });

    const page = kernel.contributions
      .getAll<PageLike>("ui.page")
      .find((p) => p.id === UNATTENDED_PAGE_ID);
    expect(page).toBeDefined();
    const ids = async (filter: string) =>
      (await page!.render({ filter })).blocks.flatMap((b) => b.items ?? []).map((i) => i.id);

    expect(await ids("blockers")).toEqual([oldBlocker.id]);
    expect(await ids("decisions")).toEqual([newDecision.id]);
    expect(await ids("resolved")).toEqual([]);
    expect((await ids("history")).sort()).toEqual([oldDecision.id, oldResolved.id].sort());
    expect((await ids("all")).sort()).toEqual([oldBlocker.id, newDecision.id].sort());
  });
});
