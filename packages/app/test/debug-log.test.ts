import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { isCommandAllowedForCaller } from "../src/devices/remote-scopes.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";

const routers: CoreRpcRouter[] = [];

function setup() {
  const kernel = createKernel();
  const router = new CoreRpcRouter(kernel);
  routers.push(router);
  const show = async () => ((await router.dispatch("debugLog.show")) as { text: string }).text;
  return { kernel, router, show };
}

afterEach(async () => {
  for (const router of routers.splice(0)) await router.dispose();
});

describe("debug log", () => {
  it("records nothing until it is turned on, and keeps the recording after it is turned off", async () => {
    const { kernel, router, show } = setup();
    kernel.events.emit("session.updated", { sessionId: "before" });
    expect(await show()).toBe("");

    await router.dispatch("debugLog.set", { state: "on" });
    kernel.events.emit("session.updated", { sessionId: "during", status: "running" });
    await router.dispatch("debugLog.record", { name: "composer.esc", detail: { confirmed: true } });
    await router.dispatch("debugLog.set", { state: "off" });
    kernel.events.emit("session.updated", { sessionId: "after" });

    const text = await show();
    expect(text).toContain("sessionId=during status=running");
    expect(text).toContain("composer.esc confirmed=true");
    expect(text).not.toContain("before");
    expect(text).not.toContain("after");
  });

  it("leaves out message text and records failed commands", async () => {
    const { kernel, router, show } = setup();
    await router.dispatch("debugLog.set", { state: "on" });
    kernel.events.emit("session.event", {
      sessionId: "s1",
      event: { type: "session.user_prompt", text: "my private words" },
    });
    kernel.events.emit("session.event", {
      sessionId: "s1",
      event: { type: "text.delta", text: "answer" },
    });
    // A field that normally holds an identifier may still carry prose.
    kernel.events.emit("x", { name: "my private words" });
    await expect(
      router.dispatch("session.abort", { sessionId: "missing", note: "my private words" }),
    ).rejects.toThrow();

    const text = await show();
    expect(text).toContain("type=session.user_prompt text.length=16");
    expect(text).toMatch(/\[failed\] session\.abort .*sessionId=missing/);
    expect(text).not.toContain("private");
    expect(text).not.toContain("text.delta");
  });

  it("keeps only the newest entries", async () => {
    const { kernel, router, show } = setup();
    await router.dispatch("debugLog.set", { state: "on" });
    for (let i = 0; i < 3100; i++) kernel.events.emit("tick", { value: i });
    const lines = (await show()).split("\n");
    expect(lines).toHaveLength(3000);
    expect(lines.at(-1)).toContain("value=3099");
  });

  it("is not available to remote devices", () => {
    const caller = { kind: "device", deviceId: "d1" } as never;
    expect(isCommandAllowedForCaller("debugLog.show", caller, "full")).toBe(false);
  });
});
