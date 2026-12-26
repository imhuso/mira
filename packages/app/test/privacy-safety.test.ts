import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  PRIVACY_DETECTOR_EXTENSION_POINT,
  type PrivacyDetector,
  type PrivacyFinding,
} from "@mira/privacy-api";
import { TOOL_EXTENSION_POINT, type ToolProvider } from "@mira/tool-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PrivacyConfig, privacyConfigSchema } from "../src/config/config-schema.ts";
import { PRIVACY_SERVICE_NAME, PrivacyService } from "../src/privacy/privacy-service.ts";
import { classifyModelError, isPermanentModelError } from "../src/rate-limit-retry.ts";
import { SessionService } from "../src/session-service.ts";
import {
  isDangerousApprovalRequest,
  requiresApprovalForToolClass,
} from "../src/tool-permissions.ts";
import { registerCorePrivacyTools } from "../src/tools/privacy-tool.ts";

const FAKE_KEY = "{{API_KEY_w3p6b7ts}}";
const FAKE_EMAIL = "consistent@example.test";
const OTHER_EMAIL = "other@example.test";
const FAKE_TERM = "Project Falcon";

function detector(behaviour: "ok" | "throw"): PrivacyDetector {
  return {
    id: `test-${behaviour}`,
    kinds: [
      { kind: "API_KEY", category: "secret", label: { zh: "密钥", en: "API key" } },
      { kind: "EMAIL", category: "personal", label: { zh: "邮箱", en: "Email" } },
      { kind: "PHONE", category: "personal", label: { zh: "手机号", en: "Phone number" } },
    ],
    detect({ text }) {
      if (behaviour === "throw") {
        throw new Error(`boom ${text}`);
      }
      const hits: PrivacyFinding[] = [];
      for (const [kind, needle] of [
        ["API_KEY", FAKE_KEY],
        ["EMAIL", FAKE_EMAIL],
        ["EMAIL", OTHER_EMAIL],
      ] as const) {
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
          hits.push({ start: i, end: i + needle.length, kind });
        }
      }
      return hits;
    },
  };
}

interface Harness {
  readonly kernel: ReturnType<typeof createKernel>;
  readonly service: PrivacyService;
  readonly dir: string;
  readonly config: { current: PrivacyConfig };
  readonly events: { readonly type: string; readonly payload: unknown }[];
  readonly provider: () => ToolProvider;
  readonly asks: { view?: Record<string, unknown>; answer: (v: string) => void };
}

const dirs: string[] = [];

function setup(
  options: {
    readonly detector?: "ok" | "throw" | "none";
    readonly storedSecrets?: () => Promise<readonly string[]>;
    readonly lists?: string;
  } = {},
): Harness {
  const kernel = createKernel();
  if (options.detector !== "none") {
    kernel.contributions.add(
      PRIVACY_DETECTOR_EXTENSION_POINT,
      detector(options.detector ?? "ok"),
      "test",
    );
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-safety-"));
  dirs.push(dir);
  if (options.lists !== undefined) fs.writeFileSync(path.join(dir, "lists.json"), options.lists);
  const config = { current: privacyConfigSchema.parse({ personal: true }) };
  const events: { type: string; payload: unknown }[] = [];
  kernel.events.on("*", (payload, type) => events.push({ type, payload }));

  const service = new PrivacyService(kernel, {
    dataDir: dir,
    readConfig: () => config.current,
    storedSecrets: options.storedSecrets ?? (async () => []),
    now: () => new Date(2026, 0, 5, 10),
  });
  kernel.services.register(PRIVACY_SERVICE_NAME, service, "test");
  kernel.services.register(
    "config.layered",
    {
      set: (key: string, value: unknown) => {
        const field = key.replace(/^privacy\./, "");
        config.current = { ...config.current, [field]: value } as PrivacyConfig;
        return { ok: true, key, scope: "global", value, filePath: "" };
      },
    },
    "test",
  );
  const configStore = { read: () => ({ privacy: config.current }) };
  kernel.services.register("mira.config.store", configStore, "test");

  let resolveAsk: ((v: string) => void) | undefined;
  const asks = {
    view: undefined as Record<string, unknown> | undefined,
    answer(v: string) {
      resolveAsk?.(v);
    },
    openDecision(view: Record<string, unknown>, resolve: (v: unknown) => void) {
      asks.view = view;
      resolveAsk = (v: string) => resolve({ cancelled: false, answers: { terms: v } });
      return view;
    },
  };
  kernel.services.register("asks", asks, "test");
  registerCorePrivacyTools(kernel);
  const provider = () =>
    kernel.contributions
      .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
      .find((p) => p.id === "mira.core.privacy")!;
  return { kernel, service, dir, config, events, provider, asks };
}

function pass(h: Harness) {
  const target = { providerId: "acme", modelId: "m1", baseUrl: "https://api.acme.test/v1" };
  const created = h.service.begin(target);
  if (!created) throw new Error("expected a privacy pass");
  return created;
}

function tool(h: Harness, args: Record<string, unknown>, sessionId = "session-1", cwd?: string) {
  return h
    .provider()
    .callTool(
      { name: "privacy", arguments: args } as never,
      { metadata: { sessionId }, ...(cwd ? { cwd } : {}) } as never,
    );
}

const texts = (result: { readonly content: readonly unknown[] }) =>
  result.content
    .map((c) =>
      typeof c === "object" && c && "text" in c ? String(c.text ?? "") : JSON.stringify(c),
    )
    .join("\n");

const perm = (overrides: Record<string, unknown>) =>
  ({
    toolName: "privacy",
    toolClass: "read-only",
    input: {},
    cwd: "/tmp",
    allowedWriteRoots: [],
    ...overrides,
  }) as never;

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("privacy safety", () => {
  it("holds every request when no detection plugin is enabled", async () => {
    const h = setup({ detector: "none" });
    await expect(pass(h).mask([{ text: `mail ${FAKE_EMAIL}` }])).rejects.toMatchObject({
      code: "PRIVACY_NO_DETECTOR",
    });
    const preview = await tool(h, { action: "preview", text: `mail ${FAKE_EMAIL}` });
    expect(preview.isError).toBe(true);
    expect(texts(preview)).toContain("no detection plugin");
  });

  it("holds every request when a detector throws without leaking its message", async () => {
    const h = setup({ detector: "throw" });
    const error = await pass(h)
      .mask([{ text: `mail ${FAKE_EMAIL}` }])
      .then(
        () => undefined,
        (err: Error) => err,
      );
    expect(error).toMatchObject({ code: "PRIVACY_DETECT_FAILED" });
    expect(error?.message).not.toContain(FAKE_EMAIL);
    const preview = await tool(h, { action: "preview", text: `mail ${FAKE_EMAIL}` });
    expect(texts(preview)).toContain("privacy detection");
    expect(texts(preview)).not.toContain(FAKE_EMAIL);
  });

  it("uses the on-device model once it is ready and holds the request when it fails", async () => {
    const h = setup();
    h.config.current = { ...h.config.current, personal: true, model: true };
    let ready = false;
    let broken = false;
    const model: PrivacyDetector = {
      id: "privacy-model",
      kinds: [{ kind: "PERSON", category: "personal", label: { zh: "姓名", en: "Name" } }],
      detect: ({ text }) => {
        if (broken) throw new Error(`crashed on ${text}`);
        const start = text.indexOf("张伟");
        return start < 0 ? [] : [{ start, end: start + 2, kind: "PERSON" }];
      },
    };
    let enabled = false;
    h.kernel.services.register(
      "privacy.model",
      {
        get detector() {
          return enabled && ready ? model : undefined;
        },
        configure: (on: boolean) => {
          enabled = on;
        },
      },
      "test",
    );
    const send = (text: string) => pass(h).mask([{ text }]);
    expect(await send("联系张伟")).toEqual(["联系张伟"]);
    ready = true;
    expect((await send("联系张伟"))[0]).toMatch(/^联系\{\{PERSON_\w+\}\}$/);
    broken = true;
    await expect(send("再联系张伟")).rejects.toMatchObject({ code: "PRIVACY_DETECT_FAILED" });
    h.config.current = { ...h.config.current, model: false };
    expect(await send("另找李娜")).toEqual(["另找李娜"]);
  });

  it("holds every request when the word list file is unreadable", async () => {
    const h = setup({ lists: "{not json" });
    await expect(pass(h).mask([{ text: `mail ${FAKE_EMAIL}` }])).rejects.toThrow();
    const preview = await tool(h, { action: "preview", text: `mail ${FAKE_EMAIL}` });
    expect(preview.isError).toBe(true);
    expect(texts(preview)).not.toContain(FAKE_EMAIL);
    expect(texts(preview)).not.toBe("");
  });

  it("holds every request when the keychain read fails", async () => {
    const h = setup({
      storedSecrets: async () => {
        throw new Error(`keychain unavailable while reading ${FAKE_KEY}`);
      },
    });
    const error = await pass(h)
      .mask([{ text: `mail ${FAKE_EMAIL}` }])
      .then(
        () => undefined,
        (err: Error) => err,
      );
    expect(error).toMatchObject({ code: "PRIVACY_DETECT_FAILED" });
    expect(error?.message).not.toContain(FAKE_KEY);
    const preview = await tool(h, { action: "preview", text: `mail ${FAKE_EMAIL}` });
    expect(preview.isError).toBe(true);
    expect(texts(preview)).not.toContain(FAKE_EMAIL);
    expect(texts(preview)).not.toContain(FAKE_KEY);
  });

  it("uses one stable placeholder per value within a request", async () => {
    const h = setup();
    const p = pass(h);
    const [first] = await p.mask([{ text: `a ${FAKE_KEY}` }]);
    const [second] = await p.mask([{ text: `b ${FAKE_KEY}` }]);
    const firstPlaceholder = /{{API_KEY_[a-z0-9]+}}/.exec(first!)?.[0];
    expect(firstPlaceholder).toBeDefined();
    expect(second).toContain(firstPlaceholder!);
    expect(first).not.toContain(FAKE_KEY);
  });

  it("honours the allow list", async () => {
    const h = setup();
    h.service.addEntries("allow", [FAKE_KEY]);
    const [masked] = await pass(h).mask([{ text: `key ${FAKE_KEY}` }]);
    expect(masked).toBe(`key ${FAKE_KEY}`);
  });

  it("keeps true values out of tool results, errors, events and statistics", async () => {
    const h = setup();
    await pass(h).mask([{ text: `key ${FAKE_KEY} mail ${FAKE_EMAIL}` }]);
    const status = await tool(h, { action: "status" });
    const stats = await tool(h, { action: "stats" });
    const preview = await tool(h, { action: "preview", text: `key ${FAKE_KEY}` });
    const error = await tool(h, { action: "preview" });
    for (const result of [status, stats, preview, error]) {
      expect(texts(result)).not.toContain(FAKE_KEY);
      expect(texts(result)).not.toContain(FAKE_EMAIL);
    }
    expect(texts(preview)).toContain('"kind": "API_KEY"');
    expect(texts(preview)).toContain('"count": 1');
    const statsPayload = JSON.stringify(h.service.statRows(7));
    expect(statsPayload).not.toContain(FAKE_KEY);
    expect(statsPayload).not.toContain(FAKE_EMAIL);
    expect(JSON.stringify(h.events)).not.toContain(FAKE_KEY);
  });

  it("keeps requested terms out of the tool result, session events and config", async () => {
    const h = setup();
    const pending = tool(h, { action: "request_terms" }, "session-1");
    await vi.waitFor(() => expect(h.asks.view).toBeDefined());
    h.asks.answer(`\n${FAKE_TERM}\n`);
    const result = await pending;
    expect(texts(result)).not.toContain(FAKE_TERM);
    expect(texts(result)).toContain('"added": 1');
    expect(JSON.stringify(h.events)).not.toContain(FAKE_TERM);
    expect(JSON.stringify(h.config.current)).not.toContain(FAKE_TERM);
    expect(h.asks.view?.secretAnswers).toBe(true);
    expect(h.asks.view?.userOnly).toBe(true);
    const stored = JSON.parse(fs.readFileSync(path.join(h.dir, "lists.json"), "utf8")) as {
      terms: { value: string }[];
    };
    expect(stored.terms.map((t) => t.value)).toEqual([FAKE_TERM]);
  });

  it("refuses tightening arguments that would weaken protection", async () => {
    const h = setup();
    for (const args of [
      { action: "tighten", disable: "secrets" },
      { action: "tighten", values: ["x"] },
    ]) {
      const result = await tool(h, args);
      expect(result.isError).toBe(true);
      expect(texts(result)).toContain("action=tighten cannot change");
    }
    expect(h.config.current.secrets).toBe(true);
  });

  it("runs read/status/preview/tighten without approval but still confirms loosening", () => {
    for (const mode of ["default", "auto", "turbo"] as const) {
      for (const action of ["status", "stats", "coverage", "preview", "tighten", "request_terms"]) {
        expect(
          requiresApprovalForToolClass(perm({ mode, input: { action } })),
          `${mode}:${action}`,
        ).toBe(false);
      }
      expect(
        requiresApprovalForToolClass(perm({ mode, input: { action: "loosen" } })),
        `${mode}:loosen`,
      ).toBe(true);
    }
    expect(
      requiresApprovalForToolClass(perm({ mode: "review", input: { action: "tighten" } })),
    ).toBe(true);
    expect(
      requiresApprovalForToolClass(perm({ mode: "review", input: { action: "loosen" } })),
    ).toBe(true);
  });

  it("masks a new detector kind registered by a plugin without Core changes and lists it in status", async () => {
    const h = setup();
    const CUSTOM = "acct-42-778899";
    const custom: PrivacyDetector = {
      id: "custom-account",
      kinds: [
        {
          kind: "CUSTOM_ACCOUNT",
          category: "secret",
          label: { zh: "自定义账号", en: "Custom account" },
        },
      ],
      detect({ text }) {
        const hits: PrivacyFinding[] = [];
        for (let i = text.indexOf(CUSTOM); i >= 0; i = text.indexOf(CUSTOM, i + 1)) {
          hits.push({ start: i, end: i + CUSTOM.length, kind: "CUSTOM_ACCOUNT" });
        }
        return hits;
      },
    };
    h.kernel.contributions.add(PRIVACY_DETECTOR_EXTENSION_POINT, custom, "plugin-custom");

    const status = texts(await tool(h, { action: "status" }));
    expect(status).toContain("CUSTOM_ACCOUNT");

    const preview = texts(await tool(h, { action: "preview", text: `use ${CUSTOM} now` }));
    expect(preview).toContain("CUSTOM_ACCOUNT");
    expect(preview).not.toContain(CUSTOM);

    const masked = await pass(h).mask([{ text: `use ${CUSTOM} now` }]);
    expect(masked[0]).toMatch(/^use \{\{CUSTOM_ACCOUNT_[a-z2-7]{8}\}\} now$/);
  });

  it("does not auto-approve a pending loosen when the session switches to turbo", () => {
    expect(isDangerousApprovalRequest("privacy", { hardGateCategory: "privacy-loosen" })).toBe(
      true,
    );
    expect(
      requiresApprovalForToolClass(
        perm({
          mode: "turbo",
          toolName: "bash",
          toolClass: "exec",
          input: { command: "mira privacy set --enabled false" },
        }),
      ),
    ).toBe(true);
  });

  it("previews a workspace file with kinds, lines and counts only", async () => {
    const h = setup();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-ws-"));
    dirs.push(workspace);
    fs.writeFileSync(
      path.join(workspace, "notes.txt"),
      `line one\nmail ${FAKE_EMAIL}\nkey ${FAKE_KEY}\n`,
    );
    const result = await tool(h, { action: "preview", path: "notes.txt" }, "s", workspace);
    const text = texts(result);
    expect(result.isError).toBeUndefined();
    expect(text).toContain('"EMAIL"');
    expect(text).toContain('"lines"');
    expect(text).not.toContain(FAKE_EMAIL);
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain("line one");
    expect(JSON.parse(text).kinds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "EMAIL", count: 1, lines: [2] }),
        expect.objectContaining({ kind: "API_KEY", count: 1, lines: [3] }),
      ]),
    );
  });

  it("refuses preview paths that escape the workspace", async () => {
    const h = setup();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-ws-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-out-"));
    dirs.push(workspace, outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), `mail ${FAKE_EMAIL}`);
    fs.symlinkSync(outside, path.join(workspace, "link"));
    for (const p of ["../secret.txt", path.join(outside, "secret.txt"), "link/secret.txt", "."]) {
      const result = await tool(h, { action: "preview", path: p }, "s", workspace);
      expect(result.isError, p).toBe(true);
      expect(texts(result)).not.toContain(FAKE_EMAIL);
    }
  });

  it("refuses binary and oversized preview files", async () => {
    const h = setup();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-ws-"));
    dirs.push(workspace);
    fs.writeFileSync(path.join(workspace, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
    fs.writeFileSync(path.join(workspace, "big.txt"), "x".repeat(300 * 1024));
    for (const p of ["bin.dat", "big.txt"]) {
      const result = await tool(h, { action: "preview", path: p }, "s", workspace);
      expect(result.isError, p).toBe(true);
    }
  });

  it("only strengthens a kind action, one level at a time", async () => {
    const h = setup();
    const set = async (level: string) =>
      (await tool(h, { action: "tighten", kind: "EMAIL", level })).isError;
    h.config.current = { ...h.config.current, kinds: { EMAIL: "off" } };
    expect(await set("warn")).toBeUndefined();
    expect(h.config.current.kinds.EMAIL).toBe("warn");
    expect(await set("warn")).toBe(true);
    expect(await set("mask")).toBeUndefined();
    expect(await set("block")).toBeUndefined();
    expect(await set("mask")).toBe(true);
    expect(h.config.current.kinds.EMAIL).toBe("block");
  });

  it("compares the strength actually in force when the category or master switch is off", async () => {
    const h = setup();
    // personal is off although EMAIL is configured as block: the effective level is off.
    h.config.current = {
      ...h.config.current,
      personal: false,
      kinds: { EMAIL: "block", API_KEY: "block" },
    };
    const result = await tool(h, { action: "tighten", kind: "EMAIL", level: "block" });
    expect(result.isError).toBeUndefined();
    expect(h.config.current.personal).toBe(true);
    expect(h.config.current.enabled).toBe(true);
    // The other personal kinds were off with their category and must stay off.
    const siblingsOff = (category: string, kind: string) =>
      Object.fromEntries(
        h.service
          .kindCatalog()
          .filter((k) => k.category === category && k.kind !== kind)
          .map((k) => [k.kind, "off"]),
      );
    expect(siblingsOff("personal", "EMAIL")).toHaveProperty("PHONE");
    expect(h.config.current.kinds).toEqual({
      ...siblingsOff("personal", "EMAIL"),
      EMAIL: "block",
      API_KEY: "block",
    });

    // Master switch off makes every kind effectively off; tightening re-enables it.
    h.config.current = { ...h.config.current, enabled: false, secrets: false, kinds: {} };
    const enabled = await tool(h, { action: "tighten", kind: "API_KEY", level: "warn" });
    expect(enabled.isError).toBeUndefined();
    expect(h.config.current.enabled).toBe(true);
    expect(h.config.current.secrets).toBe(true);
    const warned = { ...siblingsOff("secret", "API_KEY"), API_KEY: "warn" };
    expect(h.config.current.kinds).toEqual(warned);

    // An actual downgrade is still refused.
    const weaker = await tool(h, { action: "tighten", kind: "API_KEY", level: "warn" });
    expect(weaker.isError).toBe(true);
    expect(h.config.current.kinds).toEqual(warned);
  });

  it("refuses a path preview when the session has no workspace directory", async () => {
    const h = setup();
    const file = path.join(h.dir, "notes.txt");
    fs.writeFileSync(file, `key ${FAKE_KEY}`);
    for (const p of ["notes.txt", file]) {
      const result = await tool(h, { action: "preview", path: p });
      expect(result.isError, p).toBe(true);
      expect(texts(result)).not.toContain(FAKE_KEY);
      expect(texts(result)).not.toContain("API_KEY");
    }
  });

  it("keeps a stable placeholder across requests and after a restart", async () => {
    const h = setup();
    const first = pass(h);
    const [one] = await first.mask([{ text: `a ${FAKE_KEY}` }]);
    const firstPlaceholder = /{{API_KEY_[a-z0-9]+}}/.exec(one!)![0];
    const [two] = await pass(h).mask([{ text: `b ${FAKE_KEY}` }]);
    expect(two).toContain(firstPlaceholder);
    const restarted = new PrivacyService(h.kernel, {
      dataDir: h.dir,
      readConfig: () => h.config.current,
      now: () => new Date(2026, 0, 6, 9),
    });
    const [three] = await restarted
      .begin({ providerId: "acme", modelId: "m1", baseUrl: "https://api.acme.test/v1" })!
      .mask([{ text: `c ${FAKE_KEY}` }]);
    expect(three).toContain(firstPlaceholder);
  });

  it("does not retry or switch models when a privacy hold is the model error", async () => {
    const hold =
      "Request held back: it contains a value of type PHONE (11 characters), which privacy settings block. Nothing was sent.";
    expect(classifyModelError(hold).kind).toBe("other");
    expect(isPermanentModelError(hold)).toBe(true);
    const guarded = vi.fn(() => {
      throw new Error("must not consult fallback config");
    });
    const switched = await (
      SessionService.prototype as unknown as Record<
        string,
        (this: unknown, ...args: unknown[]) => Promise<boolean>
      >
    ).maybeSwitchToFallbackModel!.call(
      { getConfigStore: guarded, getModelService: guarded },
      { id: "m", status: "running", model: { id: "group/x" } },
      hold,
    );
    expect(switched).toBe(false);
    expect(guarded).not.toHaveBeenCalled();
  });

  it("keeps loosening pending under unattended (away) runs", () => {
    expect(
      requiresApprovalForToolClass(
        perm({
          mode: "turbo",
          away: true,
          toolName: "bash",
          toolClass: "exec",
          input: { command: "mira privacy set --enabled false" },
        }),
      ),
    ).toBe(true);
    expect(isDangerousApprovalRequest("bash", { hardGateCategory: "privacy-loosen" })).toBe(true);
  });
});
