import { createKernel } from "@mira/kernel";
import { describe, expect, it, vi } from "vitest";
import { CAPABILITY_UPDATED_TOPIC } from "../src/capability-service.ts";
import { AskManager } from "../src/tools/ask-tool.ts";
import { createCoreMcpSignInToolProvider } from "../src/tools/mcp-sign-in-tool.ts";

function setup(options: { state?: string; unattended?: boolean; login?: () => Promise<void> } = {}) {
  const kernel = createKernel();
  const asks = new AskManager(kernel);
  const server = { state: options.state ?? "needs-auth" };
  const login = vi.fn(async () => {
    await options.login?.();
    server.state = "connected";
  });
  const reconnect = vi.fn(async () => ["mcp__cloud__whoami"]);
  kernel.services.register("asks", asks);
  kernel.services.register("sessions", { reconnectMcpServer: reconnect });
  kernel.services.register("unattended", {
    shouldInterceptAsk: () => options.unattended === true,
  });
  kernel.services.register("capabilities", {
    listMcpServers: () => [
      { name: "cloud", enabled: true, supportsOAuth: true, trustState: "not_required" },
      { name: "off", enabled: false, supportsOAuth: true, trustState: "not_required" },
    ],
    probeMcpServer: async () => ({
      name: "cloud",
      state: server.state,
      toolNames: [],
      ...(server.state === "failed" ? { error: "ECONNREFUSED" } : {}),
    }),
    loginMcpServer: login,
  });
  const provider = createCoreMcpSignInToolProvider(kernel);
  const call = async (name = "cloud", sessionId = "s1", signal?: AbortSignal) => {
    const res = await provider.callTool(
      { id: "c", name: "mcp_sign_in", arguments: { server: name, reason: "Check DNS" } },
      { cwd: "/repo", metadata: { sessionId }, ...(signal ? { signal } : {}) },
    );
    const block = res.content[0];
    return { text: block?.type === "text" ? block.text : "", isError: res.isError === true };
  };
  const connect = () => {
    server.state = "connected";
    kernel.events.emit(CAPABILITY_UPDATED_TOPIC, {});
  };
  return { kernel, asks, login, reconnect, call, connect };
}

const pendingCard = (asks: AskManager, sessionId = "s1") =>
  vi.waitFor(() => {
    const [view] = asks.listPending(sessionId);
    if (!view) throw new Error("no card yet");
    return view;
  });

describe("mcp_sign_in tool", () => {
  it("waits on a user-only card and mounts the tools once the server connects", async () => {
    const h = setup();
    const result = h.call();
    const card = await pendingCard(h.asks);
    expect(card).toMatchObject({
      userOnly: true,
      description: "Check DNS",
      mcpSignIn: { server: "cloud", cwd: "/repo" },
    });
    h.connect();
    expect((await result).text).toContain("mcp__cloud__whoami");
    expect(h.reconnect).toHaveBeenCalledWith("s1", "cloud");
    expect(h.asks.listPending()).toEqual([]);
  });

  it("releases every session waiting for the same server with one sign-in", async () => {
    const h = setup();
    const results = [h.call("cloud", "s1"), h.call("cloud", "s2")];
    await pendingCard(h.asks, "s1");
    await pendingCard(h.asks, "s2");
    h.connect();
    for (const r of await Promise.all(results)) expect(r.text).toContain("Signed in");
    expect(h.asks.listPending()).toEqual([]);
  });

  it("keeps the card while an unrelated capability change leaves the server signed out", async () => {
    const h = setup();
    const result = h.call();
    const card = await pendingCard(h.asks);
    h.kernel.events.emit(CAPABILITY_UPDATED_TOPIC, {});
    await new Promise((r) => setTimeout(r, 10));
    expect(h.asks.hasPending(card.askId)).toBe(true);
    h.asks.answer("s1", card.askId, { cancelled: true });
    const res = await result;
    expect(res.isError).toBe(false);
    expect(res.text).toContain("it did not fail");
    expect(h.reconnect).not.toHaveBeenCalled();
  });

  it("runs the sign-in itself when answered from the inbox, and asks again after a failure", async () => {
    let attempts = 0;
    const h = setup({
      login: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("timed out");
      },
    });
    const result = h.call();
    const first = await pendingCard(h.asks);
    h.asks.answer("s1", first.askId, { answers: { action: "sign_in" } });
    const second = await vi.waitFor(() => {
      const [view] = h.asks.listPending("s1");
      if (!view || view.askId === first.askId) throw new Error("no second card");
      return view;
    });
    expect(second.description).not.toContain("timed out");
    h.asks.answer("s1", second.askId, { answers: { action: "sign_in" } });
    expect((await result).text).toContain("Signed in");
    expect(h.login).toHaveBeenCalledTimes(2);
  });

  it("closes the card when the turn is aborted", async () => {
    const h = setup();
    const abort = new AbortController();
    const result = h.call("cloud", "s1", abort.signal);
    await pendingCard(h.asks);
    abort.abort();
    await result;
    expect(h.asks.listPending()).toEqual([]);
  });

  it("opens no card when signing in cannot help", async () => {
    const down = setup({ state: "failed" });
    expect(await down.call()).toMatchObject({ isError: true });
    const ready = setup({ state: "connected" });
    expect((await ready.call()).text).toContain("mcp__cloud__whoami");
    expect(await ready.call("off")).toMatchObject({ isError: true });
    const away = setup({ unattended: true });
    expect((await away.call()).text).toContain("unattended_log");
    for (const h of [down, ready, away]) expect(h.asks.listPending()).toEqual([]);
  });
});
