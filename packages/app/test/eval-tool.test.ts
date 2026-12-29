import type { ToolProgress } from "@mira/tool-api";
import { afterEach, describe, expect, it } from "vitest";
import { EvalKernelManager, wrapSpawnError } from "../src/tools/eval-tool.ts";

describe("WP-2 Core eval tool (persistent Python & Bun kernels + steps progress)", () => {
  const manager = new EvalKernelManager();

  afterEach(() => {
    manager.disposeAll();
  });

  it("runs a 3-step Bun script reporting live steps progress and persists state across cells", async () => {
    const reports: ToolProgress[] = [];
    const res1 = await manager.execute(
      {
        lang: "bun",
        title: "Run 3 verification steps",
        code: `
          state.counter = 10;
          sh("echo step-one", 30, "Step 1: echo");
          await step("Grouped checks", async () => {
            sh("echo step-two", 30, "Step 2: nested");
          });
          sh("echo step-three", 30, "Step 3: finish");
          console.log("counter=" + state.counter);
        `,
      },
      {
        cwd: process.cwd(),
        report: (p) => reports.push(p),
      },
    );

    expect(res1.isError).toBeFalsy();
    const stepReports = reports.filter((r) => r.kind === "steps");
    expect(stepReports.length).toBeGreaterThanOrEqual(6);

    const lastSteps = stepReports[stepReports.length - 1];
    expect(lastSteps?.kind).toBe("steps");
    if (lastSteps?.kind === "steps") {
      expect(lastSteps.steps).toHaveLength(4);
      expect(lastSteps.steps.every((s) => s.status === "ok")).toBe(true);
      // Nested step inside `step("Grouped checks", ...)` has depth 1
      expect(lastSteps.steps[2]?.depth).toBe(1);
    }

    // Second cell sees persistent `state.counter`
    const res2 = await manager.execute(
      { lang: "bun", code: `state.counter += 5; return state.counter;` },
      { cwd: process.cwd() },
    );
    expect(res2.isError).toBeFalsy();
    expect(res2.content[0]?.type === "text" && res2.content[0].text).toContain("15");
  });

  it("runs a persistent Python kernel with sh() and with step() nesting", async () => {
    const reports: ToolProgress[] = [];
    const res1 = await manager.execute(
      {
        lang: "python",
        code: `
x = 40
sh("echo py-step-1", timeout=30)
with step("py group"):
    sh("echo py-step-2", timeout=30)
print(x + 2)
`,
      },
      {
        cwd: process.cwd(),
        report: (p) => reports.push(p),
      },
    );

    expect(res1.isError).toBeFalsy();
    expect(res1.content[0]?.type === "text" && res1.content[0].text).toContain("42");
    const stepReports = reports.filter((r) => r.kind === "steps");
    expect(stepReports.length).toBeGreaterThanOrEqual(4);

    // Persistent Python variable across cells
    const res2 = await manager.execute(
      { lang: "python", code: `print(x * 2)` },
      { cwd: process.cwd() },
    );
    expect(res2.isError).toBeFalsy();
    expect(res2.content[0]?.type === "text" && res2.content[0].text).toContain("80");
  });

  it("enforces cell-level timeout and recovers cleanly", async () => {
    const res = await manager.execute(
      {
        lang: "bun",
        timeout: 0.4,
        code: `sh("sleep 5", 10);`,
      },
      { cwd: process.cwd() },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.type === "text" && res.content[0].text).toContain("timed out");

    // Subsequent cell starts a fresh kernel cleanly
    const next = await manager.execute(
      { lang: "bun", code: `return "recovered";` },
      { cwd: process.cwd() },
    );
    expect(next.isError).toBeFalsy();
    expect(next.content[0]?.type === "text" && next.content[0].text).toContain("recovered");
  });

  it("returns sh() stdout even without explicit print/console.log and handles Python SystemExit", async () => {
    const pySh = await manager.execute(
      { lang: "python", code: `sh("echo standalone-py-output")` },
      { cwd: process.cwd() },
    );
    expect(pySh.isError).toBeFalsy();
    expect(pySh.content[0]?.type === "text" && pySh.content[0].text).toContain(
      "standalone-py-output",
    );

    // SystemExit should be caught as a cell error without killing the persistent kernel
    const exitRes = await manager.execute(
      { lang: "python", code: `x_keep = 99\nimport sys\nsys.exit(1)` },
      { cwd: process.cwd() },
    );
    expect(exitRes.isError).toBe(true);

    const afterExit = await manager.execute(
      { lang: "python", code: `print(x_keep)` },
      { cwd: process.cwd() },
    );
    expect(afterExit.isError).toBeFalsy();
    expect(afterExit.content[0]?.type === "text" && afterExit.content[0].text).toContain("99");
  });

  it("aborts queued cells promptly when AbortSignal fires", async () => {
    const controller = new AbortController();
    const first = manager.execute(
      { lang: "python", timeout: 1.5, code: `sh("sleep 5", 10)` },
      { cwd: process.cwd() },
    );
    const second = manager.execute(
      { lang: "python", timeout: 5, code: `print("should-not-run")` },
      { cwd: process.cwd(), signal: controller.signal },
    );

    setTimeout(() => controller.abort(), 80);
    const secondRes = await second;
    expect(secondRes.isError).toBe(true);
    expect(secondRes.content[0]?.type === "text" && secondRes.content[0].text).toContain(
      "aborted",
    );

    const firstRes = await first;
    expect(firstRes.isError).toBe(true);
    expect(firstRes.content[0]?.type === "text" && firstRes.content[0].text).toContain(
      "timed out",
    );
  });

  it("wraps ENOENT spawn errors into actionable interpreter messages and preserves other errors", () => {
    const pyErr = Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" });
    const wrappedPy = wrapSpawnError(pyErr, "python3", "python");
    expect(wrappedPy.message).toContain('interpreter "python3" not found');
    expect(wrappedPy.message).toContain('lang: "bun"');

    const bunErr = Object.assign(new Error("spawn bun ENOENT"), { code: "ENOENT" });
    const wrappedBun = wrapSpawnError(bunErr, "bun", "bun");
    expect(wrappedBun.message).toContain('interpreter "bun" not found');
    expect(wrappedBun.message).toContain('lang: "python"');

    const otherErr = Object.assign(new Error("spawn python3 EACCES"), { code: "EACCES" });
    expect(wrapSpawnError(otherErr, "python3", "python")).toBe(otherErr);
  });
});
