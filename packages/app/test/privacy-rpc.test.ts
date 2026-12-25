import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { PRIVACY_DETECTOR_EXTENSION_POINT, type PrivacyDetector } from "@mira/privacy-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { privacyConfigSchema, type PrivacyConfig } from "../src/config/config-schema.ts";
import { PRIVACY_SERVICE_NAME, PrivacyService } from "../src/privacy/privacy-service.ts";
import {
  readPrivacyConfig,
  registerPrivacyRpcCommands,
  writePrivacyConfig,
} from "../src/rpc/privacy-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";

const FAKE_KEY = "sk-test-4f19ab77c2";
const FAKE_EMAIL = "someone@example.test";

const detector: PrivacyDetector = {
  id: "test-rules",
  kinds: [
    { kind: "API_KEY", category: "secret", label: { zh: "密钥", en: "API key" } },
    { kind: "EMAIL", category: "personal", label: { zh: "邮箱", en: "Email" } },
  ],
  detect({ text }) {
    const hits: { start: number; end: number; kind: string }[] = [];
    for (const [kind, needle] of [
      ["API_KEY", FAKE_KEY],
      ["EMAIL", FAKE_EMAIL],
    ] as const) {
      for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
        hits.push({ start: i, end: i + needle.length, kind });
      }
    }
    return hits;
  },
};

interface RecordPage {
  readonly records: readonly {
    readonly id: number;
    readonly held?: string;
    readonly values: readonly {
      readonly ref: string;
      readonly kind: string;
      readonly context?: string;
    }[];
  }[];
  readonly more: boolean;
}

interface Harness {
  readonly ctx: RpcContext;
  readonly commands: CoreCommandRegistry;
  readonly dir: string;
  readonly config: { current: PrivacyConfig };
  readonly events: { readonly type: string; readonly payload: unknown }[];
  readonly clock: { now: Date };
}

const dirs: string[] = [];

function setup(
  options: {
    readonly detector?: boolean;
    readonly storedSecrets?: readonly string[];
    readonly config?: Partial<PrivacyConfig>;
  } = {},
): Harness {
  const kernel = createKernel();
  if (options.detector !== false) {
    kernel.contributions.add(PRIVACY_DETECTOR_EXTENSION_POINT, detector, "test");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-rpc-"));
  dirs.push(dir);
  const config = { current: privacyConfigSchema.parse(options.config ?? {}) };
  const events: { type: string; payload: unknown }[] = [];
  kernel.events.on("*", (payload, type) => events.push({ type, payload }));
  const clock = { now: new Date(2026, 0, 5, 10, 0, 0) };

  const service = new PrivacyService(kernel, {
    dataDir: dir,
    readConfig: () => config.current,
    storedSecrets: async () => options.storedSecrets ?? [FAKE_KEY],
    now: () => clock.now,
  });
  kernel.services.register(PRIVACY_SERVICE_NAME, service, "test");

  const configService = {
    set: vi.fn((key: string, value: unknown, opts: { scope?: string } = {}) => {
      const field = key.replace(/^privacy\./, "");
      config.current = { ...config.current, [field]: value } as PrivacyConfig;
      return {
        ok: true,
        key,
        scope: opts.scope ?? "global",
        value,
        filePath: path.join(dir, "config.yml"),
      };
    }),
  };
  const commands = new CoreCommandRegistry(kernel);
  const ctx = {
    kernel,
    commands,
    privacy: service,
    configService,
    getConfigStore: () => ({ read: () => ({ privacy: config.current }) }),
    models: {
      listProviders: vi.fn(async () => [
        { id: "acme", label: "Acme", baseUrl: "https://api.acme.test/v1", enabled: true },
        { id: "magpie", label: "magpie", baseUrl: "http://127.0.0.1:8123/v1", enabled: true },
      ]),
    },
    runtimes: {
      list: () => [{ id: "pi", capabilities: () => ({ outboundPrivacy: true }) }],
      getConfiguredRuntimeId: () => "pi",
    },
  } as unknown as RpcContext;
  registerPrivacyRpcCommands(ctx);
  return { ctx, commands, dir, config, events, clock };
}

async function call(h: Harness, id: string, params: Record<string, unknown> = {}) {
  const command = h.commands.get(id);
  if (!command) throw new Error(`missing command ${id}`);
  return command.handler(params);
}

async function records(h: Harness, params: Record<string, unknown> = {}): Promise<RecordPage> {
  return (await call(h, "privacy.records", params)) as RecordPage;
}

async function mask(h: Harness, cwd: string, text: string): Promise<void> {
  const pass = h.ctx.privacy.begin({
    providerId: "acme",
    modelId: "m1",
    baseUrl: "https://api.acme.test/v1",
    cwd,
  });
  if (!pass) throw new Error("expected the request to be protected");
  await pass.mask([{ text }]);
}

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("privacy rpc commands", () => {
  it("registers the full contract so the CLI exposes `mira privacy <action>`", () => {
    const h = setup();
    const ids = h.commands.list().map((c) => c.id);
    for (const id of [
      "privacy.status",
      "privacy.set",
      "privacy.kind.set",
      "privacy.provider.set",
      "privacy.list",
      "privacy.list.reveal",
      "privacy.list.add",
      "privacy.list.remove",
      "privacy.preview",
      "privacy.stats",
      "privacy.records",
      "privacy.record.reveal",
      "privacy.record.allow",
      "privacy.record.clear",
    ]) {
      expect(ids).toContain(id);
    }
  });

  it("returns the complete status from every setter", async () => {
    const h = setup({ config: { personal: true } });
    const status = (await call(h, "privacy.set", { secrets: false })) as Record<string, unknown>;
    expect(status).toMatchObject({ enabled: true, secrets: false, personal: true, detectorReady: true });
    expect(status.kinds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "API_KEY", category: "secret", action: "off" }),
        expect.objectContaining({ kind: "EMAIL", category: "personal", action: "mask" }),
      ]),
    );
    expect(status.providers).toEqual([
      expect.objectContaining({ id: "acme", mode: "auto", protected: true, reason: "masked" }),
      expect.objectContaining({ id: "magpie", mode: "auto", protected: false, reason: "local" }),
    ]);

    const kind = (await call(h, "privacy.kind.set", { kind: "EMAIL", action: "block" })) as {
      kinds: { kind: string; action: string }[];
    };
    expect(kind.kinds.find((k) => k.kind === "EMAIL")?.action).toBe("block");
    expect(h.config.current.kinds).toEqual({ EMAIL: "block" });

    const provider = (await call(h, "privacy.provider.set", {
      provider: "magpie",
      mode: "on",
    })) as { providers: { id: string; mode: string; protected: boolean; reason: string }[] };
    expect(provider.providers.find((p) => p.id === "magpie")).toMatchObject({
      mode: "on",
      protected: true,
      reason: "masked",
    });
    expect(h.config.current.providers).toEqual({ magpie: "on" });
  });

  it("never puts word values in list results or change events", async () => {
    const h = setup();
    const added = await call(h, "privacy.list.add", {
      list: "terms",
      values: ["Project Falcon", "   ", "Project Falcon"],
    });
    expect(added).toEqual({ added: 1 });

    const listed = (await call(h, "privacy.list", { list: "terms" })) as {
      id: string;
      length: number;
      createdAt: string;
    }[];
    expect(listed).toHaveLength(1);
    expect(listed[0]!.length).toBe("Project Falcon".length);
    expect(JSON.stringify(listed)).not.toContain("Project Falcon");

    const update = h.events.find((e) => e.type === "privacy.updated");
    expect(update?.payload).toEqual({ list: "terms", terms: 1, allow: 0 });
    expect(JSON.stringify(update)).not.toContain("Project Falcon");

    const revealed = (await call(h, "privacy.list.reveal", { list: "terms" })) as {
      value: string;
    }[];
    expect(revealed[0]!.value).toBe("Project Falcon");
    expect(await call(h, "privacy.list.remove", { list: "terms", id: listed[0]!.id })).toEqual({
      removed: true,
    });
  });

  it("rejects invalid actions and kinds without writing", async () => {
    const h = setup();
    await expect(call(h, "privacy.kind.set", { kind: "EMAIL", action: "relax" })).rejects.toThrow(
      /action/,
    );
    await expect(call(h, "privacy.kind.set", { kind: "NOPE", action: "mask" })).rejects.toMatchObject({
      message: expect.stringContaining("Unknown privacy kind"),
    });
    await expect(call(h, "privacy.provider.set", { provider: "acme", mode: "never" })).rejects.toMatchObject({
      message: expect.stringContaining("Invalid \"mode\""),
    });
    expect(h.config.current.kinds).toEqual({});
  });

  it("surfaces hold failures as AppError with the documented code", async () => {
    const h = setup({ detector: false });
    await expect(call(h, "privacy.preview", { text: "hello" })).rejects.toMatchObject({
      code: "PRIVACY_NO_DETECTOR",
      rpcCode: -32090,
    });
  });

  it("previews masking without echoing secrets and reports hit ranges", async () => {
    const h = setup({ config: { personal: true } });
    const text = `key ${FAKE_KEY} mail ${FAKE_EMAIL}`;
    const result = (await call(h, "privacy.preview", { text })) as {
      masked: string;
      hits: { kind: string; action: string; start: number; end: number }[];
    };
    expect(result.masked).not.toContain(FAKE_KEY);
    expect(result.masked).not.toContain(FAKE_EMAIL);
    expect(result.hits.map((hit) => hit.kind).sort()).toEqual(["API_KEY", "EMAIL"]);
    const apiKeyHit = result.hits.find((hit) => hit.kind === "API_KEY")!;
    expect(text.slice(apiKeyHit.start, apiKeyHit.end)).toBe(FAKE_KEY);
    expect(result.masked).toContain("{{API_KEY_");
  });

  it("sorts stats by local day ascending and counts descending with absolute project roots", async () => {
    const h = setup({ storedSecrets: [], config: { personal: true } });
    const projectA = "/tmp/privacy-project-a";
    const projectB = "/tmp/privacy-project-b";
    await mask(h, projectA, `one ${FAKE_KEY} two ${FAKE_KEY} mail ${FAKE_EMAIL}`);
    h.clock.now = new Date(2026, 0, 6, 9, 0, 0);
    await mask(h, projectB, `mail ${FAKE_EMAIL}`);

    const stats = (await call(h, "privacy.stats", { days: 7 })) as {
      total: number;
      byDay: { key: string; count: number }[];
      byKind: { key: string; count: number }[];
      byProvider: { key: string; count: number }[];
      byProject: { key: string; count: number }[];
    };
    expect(stats.total).toBe(4);
    expect(stats.byDay).toEqual([
      { key: "2026-01-05", count: 3 },
      { key: "2026-01-06", count: 1 },
    ]);
    expect(stats.byKind[0]).toEqual({ key: "API_KEY", count: 2 });
    expect(stats.byKind[1]).toEqual({ key: "EMAIL", count: 2 });
    expect(stats.byProvider).toEqual([{ key: "acme", count: 4 }]);
    expect(stats.byProject).toEqual([
      { key: projectA, count: 3 },
      { key: projectB, count: 1 },
    ]);
    expect(JSON.stringify(stats)).not.toContain(FAKE_KEY);
  });

  it("records each request without writing the real value or its surroundings to disk", async () => {
    const h = setup();
    await mask(h, h.dir, `deploy with ${FAKE_KEY} tonight`);
    await mask(h, h.dir, "nothing sensitive here");

    const page = await records(h);
    expect(page.records).toHaveLength(1);
    const value = page.records[0]!.values[0]!;
    expect(value).toMatchObject({ kind: "API_KEY", action: "mask", count: 1, known: true });
    expect(value.context).toBe(`deploy with ${value.ref} tonight`);
    expect(JSON.stringify(page)).not.toContain(FAKE_KEY);

    const dir = path.join(h.dir, "records");
    const saved = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("");
    expect(saved).toContain("API_KEY");
    expect(saved).not.toContain(FAKE_KEY);
    expect(saved).not.toContain("tonight");

    expect(await call(h, "privacy.record.reveal", { ref: value.ref })).toEqual({ value: FAKE_KEY });
    await expect(
      (async () => call(h, "privacy.record.reveal", { ref: "{{API_KEY_aaaaaaaa}}" }))(),
    ).rejects.toMatchObject({ code: "PRIVACY_VALUE_FORGOTTEN" });
  });

  it("records a request that was held back", async () => {
    const h = setup({ config: { kinds: { API_KEY: "block" } } });
    await expect(mask(h, h.dir, `use ${FAKE_KEY}`)).rejects.toThrow("Request held back");
    const page = await records(h, { held: true });
    expect(page.records[0]).toMatchObject({
      held: "PRIVACY_BLOCKED",
      values: [{ kind: "API_KEY", action: "block" }],
    });
  });

  it("pages newest first, filters by kind and clears", async () => {
    const h = setup({ config: { personal: true } });
    await mask(h, h.dir, FAKE_KEY);
    await mask(h, h.dir, FAKE_EMAIL);
    await mask(h, h.dir, FAKE_KEY);
    const first = await records(h, { limit: 2 });
    expect(first.records.map((r) => r.values[0]!.kind)).toEqual(["API_KEY", "EMAIL"]);
    expect(first.more).toBe(true);
    const rest = await records(h, {
      limit: 2,
      before: first.records[1]!.id,
    });
    expect(rest.records).toHaveLength(1);
    expect(rest.more).toBe(false);
    const emails = await records(h, { kind: "EMAIL" });
    expect(emails.records).toHaveLength(1);

    await call(h, "privacy.record.clear");
    expect((await records(h)).records).toEqual([]);
    expect(await call(h, "privacy.stats")).toMatchObject({ total: 2 });
  });

  it("drops records older than 30 days", async () => {
    const h = setup();
    await mask(h, h.dir, FAKE_KEY);
    h.clock.now = new Date(2026, 1, 4, 10, 0, 0);
    await mask(h, h.dir, FAKE_KEY);
    expect(fs.readdirSync(path.join(h.dir, "records"))).toEqual(["2026-02-04.jsonl"]);
  });

  it("stops masking a recorded value once it is allowed", async () => {
    const h = setup({ config: { personal: true } });
    await mask(h, h.dir, FAKE_EMAIL);
    const page = await records(h);
    await call(h, "privacy.record.allow", { ref: page.records[0]!.values[0]!.ref });
    await mask(h, h.dir, FAKE_EMAIL);
    expect((await records(h)).records).toHaveLength(1);
  });

  it("reads and writes settings through the unified privacy config keys", async () => {
    const h = setup();
    writePrivacyConfig(h.ctx, "privacy.enabled", false);
    expect(readPrivacyConfig(h.ctx).enabled).toBe(false);
    expect(h.config.current.enabled).toBe(false);
    expect(h.events.some((e) => e.type === "config.updated")).toBe(true);
  });
});
