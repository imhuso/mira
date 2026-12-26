import { generateKeyPairSync, verify } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GITHUB_APP_CONNECT_TIMEOUT_MS } from "../src/github-app-connect.ts";
import {
  createGithubAppJwt,
  GITHUB_APP_PRIVATE_KEY_SECRET_ID,
  GithubAppService,
  parseGithubRemoteSlug,
} from "../src/github-app-service.ts";
import { MiraConfigStore, parseMiraConfig, serializeMiraConfig } from "../src/mira-config.ts";
import { InMemorySecretBackend } from "../src/secret-backend.ts";
import { createSecretService } from "../src/secret-store.ts";

const { privateKey: PEM, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const HOUR = 60 * 60_000;

interface Harness {
  readonly service: GithubAppService;
  readonly store: MiraConfigStore;
  readonly secrets: ReturnType<typeof createSecretService>;
  readonly calls: { method: string; url: string; auth: string }[];
  readonly opened: string[];
  /** Resolves with the first URL handed to the browser opener. */
  readonly firstOpened: Promise<string>;
  setNow(ms: number): void;
  failNextIssue(): void;
}

interface HarnessOptions {
  /** HTTP status of the manifest conversion (201 = success). */
  readonly conversionStatus?: number;
  /** Installations `GET /app/installations` reports. */
  readonly installations?: readonly number[];
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function harness(
  repos: readonly string[] = ["acme/demo"],
  options: HarnessOptions = {},
): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-gh-app-"));
  tempDirs.push(dir);
  const store = new MiraConfigStore(path.join(dir, "config.yml"));
  const secrets = createSecretService({ backend: new InMemorySecretBackend(), env: {} });
  let now = Date.parse("2026-12-09T10:00:00Z");
  let issued = 0;
  let failNext = false;
  const calls: { method: string; url: string; auth: string }[] = [];
  const opened: string[] = [];
  let resolveOpened!: (url: string) => void;
  // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
  const firstOpened = new Promise<string>((resolve) => {
    resolveOpened = resolve;
  });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
    calls.push({ method: init?.method ?? "GET", url, auth });
    if (url.includes("/access_tokens")) {
      if (failNext) {
        failNext = false;
        return new Response("boom", { status: 500 });
      }
      issued += 1;
      return Response.json({
        token: `ghs_${issued}`,
        expires_at: new Date(now + HOUR).toISOString(),
      });
    }
    if (url.includes("/installation/repositories")) {
      return Response.json({
        total_count: repos.length,
        repositories: repos.map((full_name) => ({ full_name })),
      });
    }
    if (url.includes("/app-manifests/")) {
      const status = options.conversionStatus ?? 201;
      return status === 201
        ? Response.json({ id: 99, slug: "mira-tester", pem: PEM }, { status })
        : new Response('{"message":"Validation Failed"}', { status });
    }
    if (url.includes("/app/installations?")) {
      return Response.json((options.installations ?? []).map((id) => ({ id })));
    }
    if (url.endsWith("/app")) {
      return Response.json({ id: 42, slug: "hand-made" });
    }
    if (url.endsWith("/rate_limit")) {
      return Response.json({
        resources: { core: { limit: 5000, remaining: 4990, reset: 1_796_000_000 } },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const service = new GithubAppService({
    getConfigStore: () => store,
    getSecrets: () => secrets,
    fetchImpl,
    now: () => now,
    openBrowser: async (url) => {
      opened.push(url);
      resolveOpened(url);
    },
  });
  return {
    service,
    store,
    secrets,
    calls,
    opened,
    firstOpened,
    setNow: (ms) => {
      now = ms;
    },
    failNextIssue: () => {
      failNext = true;
    },
  };
}

describe("createGithubAppJwt", () => {
  it("signs an RS256 JWT with backdated iat, 9 minute expiry and the App id as issuer", () => {
    const nowMs = Date.parse("2026-12-09T10:00:00Z");
    const jwt = createGithubAppJwt("123456", PEM, nowMs);
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const nowSec = nowMs / 1000;
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: "123456",
    });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });
});

describe("parseGithubRemoteSlug", () => {
  it("parses https, ssh and scp-style GitHub remotes and rejects other hosts", () => {
    expect(parseGithubRemoteSlug("https://github.com/acme/demo.git\n")).toBe("acme/demo");
    expect(parseGithubRemoteSlug("git@github.com:acme/demo.git")).toBe("acme/demo");
    expect(parseGithubRemoteSlug("ssh://git@github.com/acme/demo")).toBe("acme/demo");
    expect(parseGithubRemoteSlug("https://x-access-token:abc@github.com/acme/demo")).toBe(
      "acme/demo",
    );
    expect(parseGithubRemoteSlug("https://gitlab.com/acme/demo.git")).toBeUndefined();
  });
});

describe("GithubAppService", () => {
  it("returns undefined and makes no request when the App is not configured", async () => {
    const h = harness();
    expect(await h.service.token("acme/demo")).toBeUndefined();
    expect(await h.service.sessionEnv(process.cwd())).toEqual({});
    expect(h.calls).toEqual([]);
    await expect(h.service.issueToken()).rejects.toMatchObject({
      code: "GITHUB_APP_NOT_CONFIGURED",
    });
    expect(await h.service.status()).toMatchObject({ configured: false, tokenAvailable: false });
  });

  it("throws GITHUB_APP_NOT_CONFIGURED from issueToken when config exists without a private key", async () => {
    const h = harness();
    h.store.write({ githubApp: { appId: "42", installationId: 7 } });
    await expect(h.service.issueToken()).rejects.toMatchObject({
      code: "GITHUB_APP_NOT_CONFIGURED",
    });
    expect(h.calls).toEqual([]);
  });

  it("issues an installation token with the App JWT and caches it", async () => {
    const h = harness();
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    h.calls.length = 0;
    // configure() already issued one token through status(); reuse must not refetch.
    expect(await h.service.token("acme/demo")).toBe("ghs_1");
    expect(await h.service.token("ACME/Demo")).toBe("ghs_1");
    expect(h.calls).toEqual([]);
  });

  it("requests the token with a Bearer JWT, then lists repositories with the token", async () => {
    const h = harness();
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    const [issue, list] = h.calls;
    expect(issue).toMatchObject({
      method: "POST",
      url: "https://api.github.com/app/installations/7/access_tokens",
    });
    expect(issue!.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(list).toMatchObject({ method: "GET", auth: "token ghs_1" });
  });

  it("renews the token once it is within 5 minutes of expiry", async () => {
    const h = harness();
    const start = Date.parse("2026-12-09T10:00:00Z");
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    h.setNow(start + HOUR - 5 * 60_000 - 1);
    expect(await h.service.token()).toBe("ghs_1");
    h.setNow(start + HOUR - 5 * 60_000);
    expect(await h.service.token()).toBe("ghs_2");
  });

  it("deduplicates concurrent issuance", async () => {
    const h = harness();
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    h.setNow(Date.parse("2026-12-09T11:00:00Z"));
    h.calls.length = 0;
    const tokens = await Promise.all([h.service.token(), h.service.token(), h.service.token()]);
    expect(tokens).toEqual(["ghs_2", "ghs_2", "ghs_2"]);
    expect(h.calls.filter((c) => c.url.includes("/access_tokens"))).toHaveLength(1);
  });

  it("falls back (undefined) for repositories outside the installation", async () => {
    const h = harness(["acme/demo"]);
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    expect(await h.service.token("someone/else")).toBeUndefined();
    await expect(h.service.issueToken("someone/else")).rejects.toMatchObject({
      code: "GITHUB_APP_REPO_NOT_INSTALLED",
    });
  });

  it("falls back (undefined) when issuance fails and backs off before retrying", async () => {
    const h = harness();
    const start = Date.parse("2026-12-09T10:00:00Z");
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    h.setNow(start + HOUR);
    h.failNextIssue();
    expect(await h.service.token("acme/demo")).toBeUndefined();
    const issuesAfterFailure = h.calls.filter((c) => c.url.includes("/access_tokens")).length;
    expect(await h.service.token("acme/demo")).toBeUndefined();
    expect(h.calls.filter((c) => c.url.includes("/access_tokens")).length).toBe(
      issuesAfterFailure,
    );
    h.setNow(start + HOUR + 61_000);
    expect(await h.service.token("acme/demo")).toBe("ghs_2");
  });

  it("rejects a private key that is not RSA PEM without saving config", async () => {
    const h = harness();
    await expect(
      h.service.configure({ appId: "42", installationId: 7, privateKey: "nope" }),
    ).rejects.toMatchObject({ code: "INVALID_CONFIG_VALUE" });
    expect(h.store.read().githubApp).toBeUndefined();
  });

  it("stores ids in config, the key only in the keychain, and clear() removes both", async () => {
    const h = harness();
    const keyFile = path.join(tempDirs[0]!, "app.pem");
    fs.writeFileSync(keyFile, PEM);
    await h.service.configure({ appId: "42", installationId: 7, privateKeyFile: keyFile });
    const raw = fs.readFileSync(h.store.filePath, "utf8");
    expect(raw).toContain("githubApp");
    expect(raw).not.toContain("PRIVATE KEY");
    expect(h.store.read().githubApp).toEqual({ appId: "42", installationId: 7 });
    expect(await h.service.status()).toMatchObject({
      configured: true,
      tokenAvailable: true,
      repositories: ["acme/demo"],
    });

    await h.service.clear();
    expect(h.store.read().githubApp).toBeUndefined();
    expect(await h.service.token()).toBeUndefined();
    expect(await h.service.status()).toMatchObject({ configured: false, hasPrivateKey: false });
  });

  it("keeps the stored key when only ids change", async () => {
    const h = harness();
    await h.service.configure({ appId: "42", installationId: 7, privateKey: PEM });
    await h.service.configure({ installationId: 8 });
    expect(h.store.read().githubApp).toEqual({ appId: "42", installationId: 8 });
    expect(h.calls.some((c) => c.url.includes("/installations/8/access_tokens"))).toBe(true);
  });

  it("reads a raw PEM supplied through the keychain env override", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-gh-app-env-"));
    tempDirs.push(dir);
    const store = new MiraConfigStore(path.join(dir, "config.yml"));
    store.write({ githubApp: { appId: "42", installationId: 7 } });
    const secrets = createSecretService({
      backend: new InMemorySecretBackend(),
      env: { MIRA_SECRET_GITHUB_APP_PRIVATE_KEY: PEM },
    });
    expect(await secrets.has(GITHUB_APP_PRIVATE_KEY_SECRET_ID)).toBe(true);
    const service = new GithubAppService({
      getConfigStore: () => store,
      getSecrets: () => secrets,
      fetchImpl: (async (input: string | URL | Request) =>
        String(input).includes("/access_tokens")
          ? Response.json({ token: "ghs_env", expires_at: "2099-01-01T00:00:00Z" })
          : Response.json({ total_count: 0, repositories: [] })) as typeof fetch,
    });
    expect(await service.token()).toBe("ghs_env");
  });
});

describe("githubApp config", () => {
  it("parses valid entries, coerces numeric strings and drops invalid ones", () => {
    expect(parseMiraConfig("githubApp:\n  appId: 42\n  installationId: '7'\n").githubApp).toEqual({
      appId: "42",
      installationId: 7,
    });
    expect(parseMiraConfig("githubApp:\n  appId: Iv1.abc\n  installationId: 7\n").githubApp).toEqual({
      appId: "Iv1.abc",
      installationId: 7,
    });
    expect(parseMiraConfig("githubApp:\n  appId: 42\n").githubApp).toEqual({ appId: "42" });
    expect(
      parseMiraConfig(
        "githubApp:\n  appId: 42\n  installationId: -1\n  slug: 'Bad Slug'\n  callbackPort: 70000\n",
      ).githubApp,
    ).toEqual({ appId: "42" });
    expect(parseMiraConfig("githubApp:\n  installationId: 7\n").githubApp).toBeUndefined();
    expect(parseMiraConfig("githubApp: yes\n").githubApp).toBeUndefined();
  });

  it("round-trips through serialize", () => {
    const app = { appId: "42", installationId: 7, slug: "mira-tester", callbackPort: 51234 };
    const out = serializeMiraConfig({ githubApp: app });
    expect(parseMiraConfig(out).githubApp).toEqual(app);
  });
});

describe("GithubAppService.connect", () => {
  const services: GithubAppService[] = [];
  afterEach(() => {
    vi.useRealTimers();
    for (const service of services.splice(0)) service.dispose();
  });
  const make = (options: HarnessOptions = {}): Harness => {
    const h = harness(["acme/demo"], options);
    services.push(h.service);
    return h;
  };
  const get = (url: string) => fetch(url, { redirect: "manual" });
  const callback = (startUrl: string, pathAndQuery: string) => {
    const start = new URL(startUrl);
    const state = start.searchParams.get("state")!;
    const sep = pathAndQuery.includes("?") ? "&" : "?";
    return get(`${start.origin}${pathAndQuery}${sep}state=${state}`);
  };

  it("serves the manifest form and rejects callbacks with a wrong state", async () => {
    const h = make();
    const started = await h.service.connect({ name: "Mira tester" });
    expect(started.mode).toBe("create");
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/start\?state=[0-9a-f]{32}$/);
    expect(h.opened).toEqual([started.url]);
    const page = await (await get(started.url)).text();
    expect(page).toContain("https://github.com/settings/apps/new?state=");
    expect(page).toContain("Mira tester");

    const origin = new URL(started.url).origin;
    expect((await get(`${origin}/created?code=abc&state=wrong`)).status).toBe(403);
    expect((await get(`${origin}/created?code=abc`)).status).toBe(403);
    expect(h.calls.some((c) => c.url.includes("/app-manifests/"))).toBe(false);
    expect((await h.service.status()).pendingConnect).toMatchObject({ mode: "create" });
  });

  it("creates the App, keeps the key in the keychain and binds the installation", async () => {
    const h = make();
    const started = await h.service.connect({ name: "Mira tester", openBrowser: false });
    expect(h.opened).toEqual([]);
    const state = new URL(started.url).searchParams.get("state");

    const created = await callback(started.url, "/created?code=c0de");
    expect(created.status).toBe(302);
    expect(created.headers.get("location")).toBe(
      `https://github.com/apps/mira-tester/installations/new?state=${state}`,
    );
    expect(h.calls.find((c) => c.url.includes("/app-manifests/"))).toMatchObject({
      method: "POST",
      url: "https://api.github.com/app-manifests/c0de/conversions",
      auth: "",
    });
    // Persisted before installation: the key cannot be downloaded again.
    expect(h.store.read().githubApp).toEqual({
      appId: "99",
      slug: "mira-tester",
      callbackPort: started.port,
    });
    expect(await h.secrets.has(GITHUB_APP_PRIVATE_KEY_SECRET_ID)).toBe(true);

    const installed = await callback(started.url, "/installed?installation_id=7");
    expect(installed.status).toBe(200);
    expect(h.store.read().githubApp).toEqual({
      appId: "99",
      slug: "mira-tester",
      callbackPort: started.port,
      installationId: 7,
    });
    expect(fs.readFileSync(h.store.filePath, "utf8")).not.toContain("PRIVATE KEY");
    const status = await h.service.status();
    expect(status).toMatchObject({
      configured: true,
      tokenAvailable: true,
      botLogin: "mira-tester[bot]",
      appSettingsUrl: "https://github.com/settings/apps/mira-tester",
      rateLimit: { limit: 5000, remaining: 4990, resetAt: "2026-11-30T00:53:20.000Z" },
    });
    expect(status.pendingConnect).toBeUndefined();
  });

  it("reports a taken name and saves nothing when GitHub refuses the manifest", async () => {
    const h = make({ conversionStatus: 422 });
    const pending = h.service.connect({ name: "Taken", wait: true });
    const url = await h.firstOpened;
    expect((await callback(url, "/created?code=x")).status).toBe(502);
    const result = await pending;
    expect(result.outcome).toBe("failed");
    expect(result.error).toMatch(/already be taken/);
    expect(h.store.read().githubApp).toBeUndefined();
    expect(await h.secrets.has(GITHUB_APP_PRIVATE_KEY_SECRET_ID)).toBe(false);
  });

  it("expires an abandoned flow and closes its server", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = make();
    const pending = h.service.connect({ wait: true });
    await h.firstOpened;
    vi.advanceTimersByTime(GITHUB_APP_CONNECT_TIMEOUT_MS);
    const result = await pending;
    expect(result.outcome).toBe("expired");
    expect((await h.service.status()).pendingConnect).toBeUndefined();
    await expect(get(result.url)).rejects.toThrow();
  });

  it("rejects a name GitHub would refuse as too long", async () => {
    const h = make();
    await expect(h.service.connect({ name: "x".repeat(35) })).rejects.toMatchObject({
      code: "INVALID_CONFIG_VALUE",
    });
  });

  it("installs an App that exists but is not installed yet", async () => {
    const h = make();
    await h.secrets.set(GITHUB_APP_PRIVATE_KEY_SECRET_ID, Buffer.from(PEM).toString("base64"));
    h.store.write({ githubApp: { appId: "99", slug: "mira-tester" } });
    const started = await h.service.connect({ openBrowser: false });
    expect(started.mode).toBe("install");
    const res = await get(started.url);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(
      /^https:\/\/github\.com\/apps\/mira-tester\/installations\/new\?state=[0-9a-f]{32}$/,
    );
  });

  it("finds the installation when the setup redirect was missed", async () => {
    const h = make({ installations: [7] });
    await h.secrets.set(GITHUB_APP_PRIVATE_KEY_SECRET_ID, Buffer.from(PEM).toString("base64"));
    h.store.write({ githubApp: { appId: "42" } });
    expect(await h.service.status()).toMatchObject({
      configured: true,
      installationId: 7,
      slug: "hand-made",
    });
    expect(h.store.read().githubApp).toEqual({ appId: "42", installationId: 7 });
  });

  it("resolves botLogin('<slug>[bot]') for covered repos and returns undefined for uncovered repos", async () => {
    const h = harness(["acme/demo"], { installations: [7] });
    await h.secrets.set(GITHUB_APP_PRIVATE_KEY_SECRET_ID, Buffer.from(PEM).toString("base64"));
    h.store.write({ githubApp: { appId: "42", installationId: 7, slug: "demo-bot" } });

    expect(await h.service.botLogin("acme/demo")).toBe("demo-bot[bot]");
    expect(await h.service.botLogin("other/repo")).toBeUndefined();
    expect(await h.service.botLogin()).toBe("demo-bot[bot]");
  });
});
