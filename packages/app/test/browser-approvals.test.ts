import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserService, LayeredConfigService } from "../src/index.ts";

interface Card {
  readonly sessionId: string;
  readonly origins: readonly string[];
  readonly answer: (kind: "allow" | "deny", scope?: "always") => void;
  readonly expire: () => void;
}

interface Verdict {
  readonly allow: boolean;
  readonly reason?: string;
}

type Proxy = {
  bindings: Map<string, unknown>;
  adjudicate: (...args: unknown[]) => Promise<Verdict>;
};

describe("browser site approvals", () => {
  let tmpDir: string;
  let svc: BrowserService;
  let kernel: ReturnType<typeof createKernel>;
  let cards: Card[];

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "mira-browser-approvals-"));
    kernel = createKernel();
    cards = [];
    const miraHome = path.join(tmpDir, ".mira");
    svc = new BrowserService({
      kernel,
      miraHome,
      configService: new LayeredConfigService({
        globalConfigPath: path.join(miraHome, "config.yml"),
        miraHomeDir: miraHome,
        homeDir: tmpDir,
      }),
      sessions: () =>
        ({
          getSession: (id: string) => ({
            id,
            permissionMode: "default",
            ...(id === "child" ? { parentSessionId: "root" } : {}),
          }),
          requestInteractiveApproval: (
            sessionId: string,
            req: { detail: { origin: string; origins?: string[] } },
          ) => {
            // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
            return new Promise<unknown>((resolve) => {
              cards.push({
                sessionId,
                origins: req.detail.origins ?? [req.detail.origin],
                answer: (kind, scope) => resolve({ kind, ...(scope ? { scope } : {}) }),
                expire: () => resolve({ kind: "deny", reason: "timed out", automatic: true }),
              });
            });
          },
        }) as never,
      dnsResolver: async () => ["198.18.0.10"],
    });
  });

  afterEach(async () => {
    await svc.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function visit(
    url: string,
    sessionId = "root",
    contextId = `ctx-${sessionId}`,
  ): Promise<Verdict> {
    await svc.egressProxy.ensureContextProxy({
      contextId,
      holderKind: "agent",
      ownerSessionId: sessionId,
    });
    svc.egressProxy.activateContextNavigation(contextId);
    const proxy = svc.egressProxy as unknown as Proxy;
    const parsed = new URL(url);
    const scheme = parsed.protocol.slice(0, -1);
    return proxy.adjudicate(
      proxy.bindings.get(contextId),
      "GET",
      scheme,
      parsed.hostname,
      Number(parsed.port) || (scheme === "https" ? 443 : 80),
      url,
    );
  }

  const nextCard = async (count = 1) => {
    await vi.waitFor(() => expect(cards.length).toBeGreaterThanOrEqual(count), { timeout: 4000 });
    return cards[count - 1]!;
  };

  const activity = (state: string, sessionId = "root") =>
    kernel.events.emit("session.activity.changed", { sessionId, activity: { state } });

  it("neither asks nor allows nor records a refusal while the session is idle, and asks on the next run", async () => {
    const blocked: string[] = [];
    kernel.events.on("browser.event", (raw) => {
      const ev = raw as { readonly kind: string; readonly category: string };
      if (ev.kind === "blocked") blocked.push(ev.category);
    });
    activity("idle");
    expect((await visit("https://late.test/")).allow).toBe(false);
    expect(cards).toHaveLength(0);
    expect(blocked).toEqual(["rule_deny"]);

    activity("thinking");
    const again = visit("https://late.test/");
    (await nextCard()).answer("allow");
    expect((await again).allow).toBe(true);
  });

  it("asks once for concurrent requests to one origin and remembers it across contexts and subagents", async () => {
    const requests = Array.from({ length: 6 }, () => visit("https://a.test/"));
    (await nextCard()).answer("allow");
    expect((await Promise.all(requests)).every((v) => v.allow)).toBe(true);
    expect((await visit("https://a.test/x", "root", "other-tab")).allow).toBe(true);
    expect((await visit("https://a.test/y", "child")).allow).toBe(true);
    expect(cards).toHaveLength(1);

    const other = visit("https://a.test/", "another");
    const card = await nextCard(2);
    expect(card.sessionId).toBe("another");
    card.answer("deny");
    expect((await other).allow).toBe(false);
    expect((await visit("https://a.test/", "another")).allow).toBe(false);
    expect(cards).toHaveLength(2);
  });

  it("does not ask again for the origin the user approved opening, but does for redirects", async () => {
    kernel.events.emit("session.approval.userAllowed", {
      sessionId: "root",
      detail: { toolName: "browser", input: { action: "open", url: "https://a.test/page" } },
    });
    expect((await visit("https://a.test/page")).allow).toBe(true);
    expect(cards).toHaveLength(0);
    const redirected = visit("https://elsewhere.test/");
    const card = await nextCard();
    expect(card.origins).toEqual(["https://elsewhere.test:443"]);
    card.answer("deny");
    expect((await redirected).allow).toBe(false);
  });

  it("merges origins into one card and puts later ones on the next card", async () => {
    const first = ["https://a.test/", "https://cdn.test/", "https://img.test/"].map((u) => visit(u));
    const card = await nextCard();
    expect([...card.origins].sort()).toEqual([
      "https://a.test:443",
      "https://cdn.test:443",
      "https://img.test:443",
    ]);
    const late = visit("https://late.test/");
    const second = await nextCard(2);
    expect(card.origins).toHaveLength(3);
    expect(second.origins).toEqual(["https://late.test:443"]);
    card.answer("allow", "always");
    second.answer("deny");
    expect((await Promise.all(first)).every((v) => v.allow)).toBe(true);
    expect((await late).allow).toBe(false);
    expect(svc.listRules().map((r) => r.pattern).sort()).toEqual(["a.test", "cdn.test", "img.test"]);
  });

  it("still asks after the user visited the site by hand and handed the tab back", async () => {
    const owner = { contextId: "ctx-root", ownerSessionId: "root" };
    await svc.egressProxy.ensureContextProxy({ ...owner, holderKind: "human" });
    svc.egressProxy.activateContextNavigation(owner.contextId);
    const proxy = svc.egressProxy as unknown as Proxy;
    const byHand = await proxy.adjudicate(
      proxy.bindings.get(owner.contextId),
      "GET",
      "https",
      "a.test",
      443,
      "https://a.test/",
    );
    expect(byHand.allow).toBe(true);
    svc.egressProxy.updateContextOwner(owner.contextId, "root", undefined, "agent");

    const request = visit("https://a.test/");
    (await nextCard()).answer("deny");
    expect((await request).allow).toBe(false);
  });

  it("fails a timed-out card's requests together and asks again next time", async () => {
    const requests = [visit("https://a.test/"), visit("https://a.test/x")];
    // What the session service returns when nobody answers in time.
    (await nextCard()).expire();
    expect((await Promise.all(requests)).map((v) => v.allow)).toEqual([false, false]);
    expect(cards).toHaveLength(1);

    const retry = visit("https://a.test/");
    (await nextCard(2)).answer("allow");
    expect((await retry).allow).toBe(true);
  });

  it("does not count a card cancelled by an interrupted run as a refusal", async () => {
    const request = visit("https://a.test/");
    const card = await nextCard();
    kernel.events.emit("session.activity.changed", {
      sessionId: "root",
      activity: { state: "interrupted" },
    });
    card.answer("deny");
    expect((await request).allow).toBe(false);

    activity("thinking");
    const retry = visit("https://a.test/");
    (await nextCard(2)).answer("allow");
    expect((await retry).allow).toBe(true);
  });

  it("blocks an origin that gained a deny rule while the card was open", async () => {
    const request = visit("https://a.test/");
    const card = await nextCard();
    svc.setGlobalRules([{ pattern: "a.test", policy: "deny" }]);
    card.answer("allow");
    expect((await request).allow).toBe(false);
  });
});
