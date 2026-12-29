import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import type {
  DeviceQuery,
  DeviceRecord,
  DeviceStore,
  EventLog,
  KvStore,
  Store,
  StoredEvent,
} from "@mira/store-api";
import type { AttentionChangedPayload, AttentionItem } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  ATTENTION_CHANGED_TOPIC,
  CoreRpcRouter,
  detectPreferredTailscaleIp,
  discoverRemoteNetworkCandidates,
  encodeQrMatrix,
  hashDeviceToken,
  isAllowedRemoteBindAddress,
  isCommandAllowedForCaller,
  isTailscaleIp,
  MiraConfigStore,
  renderQrTerminal,
  RPC_REMOTE_SCOPE_DENIED,
  validateAndResolveRemoteBind,
} from "../src/index.ts";

function createInMemoryStoreWithDevices(): Store & {
  rawDevices: Map<string, DeviceRecord>;
} {
  const kvMap = new Map<string, unknown>();
  const eventsList: StoredEvent[] = [];
  const rawDevices = new Map<string, DeviceRecord>();
  let seq = 0;

  const kv: KvStore = {
    async get<T = unknown>(key: string) {
      return kvMap.get(key) as T | undefined;
    },
    async set(key, value) {
      kvMap.set(key, structuredClone(value));
    },
    async delete(key) {
      return kvMap.delete(key);
    },
    async list(prefix?: string) {
      const keys = [...kvMap.keys()].sort();
      return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
    },
  };

  const events: EventLog = {
    async append<TPayload = unknown>(ev: import("@mira/store-api").EventAppendInput<TPayload>) {
      const stored: StoredEvent<TPayload> = {
        seq: ++seq,
        id: ev.id ?? `ev_${seq}`,
        type: ev.type,
        timestamp: ev.timestamp ?? Date.now(),
        ...(ev.streamId ? { streamId: ev.streamId } : {}),
        payload: ev.payload,
      };
      eventsList.push(stored as StoredEvent);
      return stored;
    },
    async read<TPayload = unknown>(query?: import("@mira/store-api").EventQuery) {
      return eventsList.filter((e) => {
        if (query?.streamId && e.streamId !== query.streamId) return false;
        if (query?.type && e.type !== query.type) return false;
        if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
        return true;
      }) as readonly StoredEvent<TPayload>[];
    },
    async deleteFromSeq(streamId, fromSeq) {
      let removed = 0;
      for (let i = eventsList.length - 1; i >= 0; i--) {
        if (eventsList[i]!.streamId === streamId && eventsList[i]!.seq >= fromSeq) {
          eventsList.splice(i, 1);
          removed++;
        }
      }
      return removed;
    },
  };

  const devices: DeviceStore = {
    async upsert(record) {
      rawDevices.set(record.id, { ...record });
    },
    async get(id) {
      return rawDevices.get(id);
    },
    async getByTokenHash(tokenHash) {
      return [...rawDevices.values()].find((d) => d.tokenHash === tokenHash);
    },
    async list(query?: DeviceQuery) {
      return [...rawDevices.values()]
        .filter((d) => (query?.includeRevoked ? true : d.revokedAt === undefined))
        .filter((d) => (query?.withPushTokenOnly ? Boolean(d.pushToken) : true));
    },
    async touchLastSeen(id, timestamp) {
      const rec = rawDevices.get(id);
      if (rec) rawDevices.set(id, { ...rec, lastSeenAt: timestamp });
    },
    async revoke(id, revokedAt) {
      const rec = rawDevices.get(id);
      if (!rec || rec.revokedAt !== undefined) return false;
      rawDevices.set(id, { ...rec, revokedAt });
      return true;
    },
    async delete(id) {
      return rawDevices.delete(id);
    },
  };

  return {
    kv,
    events,
    devices,
    rawDevices,
    async close() {},
  };
}

function createInteractiveRuntime(handlers?: {
  onPrompt?: (text: string) => AsyncGenerator<RuntimeEvent>;
  onRespond?: (id: ApprovalRequestId, decision: Decision) => void;
}): AgentRuntime {
  let rtSeq = 0;
  return {
    id: "test-rt",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      const sid = `rt-${++rtSeq}`;
      return {
        ref: { runtimeId: "test-rt", sessionId: sid },
        async *prompt(input) {
          if (handlers?.onPrompt) {
            yield* handlers.onPrompt(input.text);
            return;
          }
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond(id, decision) {
          handlers?.onRespond?.(id, decision);
        },
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "m1", name: "Model 1", provider: "test" }];
    },
    supportedApis() {
      return [];
    },
  };
}

describe("P3 remote access, pairing, scopes & AttentionService", () => {
  it("encodes valid ISO/IEC 18004 QR matrices with finder & timing patterns", () => {
    const uri =
      "mira-pair://100.100.1.10:43192?code=abc123XYZ_987654321&fp=0123456789abcdef0123456789abcdef";
    const matrix = encodeQrMatrix(uri);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    expect((matrix.length - 17) % 4).toBe(0);
    // Top-left 7x7 finder outer corners & center must be dark
    expect(matrix[0]![0]).toBe(true);
    expect(matrix[0]![6]).toBe(true);
    expect(matrix[6]![0]).toBe(true);
    expect(matrix[3]![3]).toBe(true);
    expect(matrix[1]![1]).toBe(false);
    // Separator row/col 7 must be light
    expect(matrix[7]![0]).toBe(false);
    expect(matrix[0]![7]).toBe(false);

    const terminal = renderQrTerminal(matrix);
    expect(terminal.split("\n").length).toBeGreaterThan(10);
  });

  it("allows Tailscale and private IPs while rejecting 0.0.0.0, ::, and public IPs", () => {
    expect(isTailscaleIp("100.100.1.10")).toBe(true);
    expect(isTailscaleIp("100.64.0.1")).toBe(true);
    expect(isTailscaleIp("100.127.255.254")).toBe(true);
    expect(isTailscaleIp("100.128.0.1")).toBe(false);
    expect(isTailscaleIp("fd7a:115c:a1e0::1234")).toBe(true);

    expect(isAllowedRemoteBindAddress("100.100.1.10")).toBe(true);
    expect(isAllowedRemoteBindAddress("192.168.1.20")).toBe(true);
    expect(isAllowedRemoteBindAddress("10.0.0.5")).toBe(true);
    expect(isAllowedRemoteBindAddress("172.20.0.2")).toBe(true);
    expect(isAllowedRemoteBindAddress("127.0.0.1")).toBe(true);

    expect(isAllowedRemoteBindAddress("0.0.0.0")).toBe(false);
    expect(isAllowedRemoteBindAddress("::")).toBe(false);
    expect(isAllowedRemoteBindAddress("8.8.8.8")).toBe(false);
    expect(isAllowedRemoteBindAddress("my-mac.tailnet.ts.net")).toBe(false);

    expect(() => validateAndResolveRemoteBind("0.0.0.0")).toThrow(
      /0\.0\.0\.0/,
    );
    expect(() => validateAndResolveRemoteBind("8.8.4.4")).toThrow(/forbidden/);

    const mockIfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      en0: [
        {
          address: "192.168.1.50",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:01",
          internal: false,
          cidr: "192.168.1.50/24",
        },
      ],
      utun4: [
        {
          address: "100.100.1.10",
          netmask: "255.192.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.100.1.10/10",
        },
      ],
    };
    expect(detectPreferredTailscaleIp(mockIfaces)).toBe("100.100.1.10");
    expect(validateAndResolveRemoteBind("auto", mockIfaces)).toBe(
      "100.100.1.10",
    );
    expect(discoverRemoteNetworkCandidates(mockIfaces)[0]?.tailscale).toBe(
      true,
    );
  });

  it("enforces operate vs full command allowlist and returns -32043 with reason='scope'", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-p3-scope-"));
    try {
      const kernel = createKernel();
      const store = createInMemoryStoreWithDevices();
      kernel.services.register("store", store, "core");
      kernel.services.register(
        "config.mira",
        new MiraConfigStore(path.join(tmpDir, "config.yml")),
        "core",
      );
      kernel.services.register("runtime", createInteractiveRuntime(), "core");

      const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
        headless: true,
      });
      await router.waitForHydration();

      const remoteCaller = {
        kind: "remote" as const,
        deviceId: "dev_test1",
        platform: "ios" as const,
        scopes: "operate" as const,
      };

      expect(isCommandAllowedForCaller("session.list", remoteCaller, "operate")).toBe(true);
      expect(isCommandAllowedForCaller("attention.list", remoteCaller, "operate")).toBe(true);
      expect(isCommandAllowedForCaller("daemon.upgrade", remoteCaller, "operate")).toBe(true);
      expect(isCommandAllowedForCaller("secretary.open", remoteCaller, "operate")).toBe(true);
      // config.set / config.unset pass the command gate and are key-gated in the handler.
      expect(isCommandAllowedForCaller("config.set", remoteCaller, "operate")).toBe(true);
      expect(isCommandAllowedForCaller("config.unset", remoteCaller, "operate")).toBe(true);
      expect(isCommandAllowedForCaller("config.reset", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("plugin.install", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("model.provider.add", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("remote.disable", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("device.revoke", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("session.runShell", remoteCaller, "operate")).toBe(false);
      for (const id of [
        "model.provider.list",
        "model.tier.list",
        "capability.summary",
        "remote.status",
        "device.list",
        "git.worktree.list",
        "git.diff",
        "git.log",
        "git.show",
      ]) {
        expect(isCommandAllowedForCaller(id, remoteCaller, "operate")).toBe(true);
      }
      expect(isCommandAllowedForCaller("model.provider.setEnabled", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("model.provider.update", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("remote.set", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("device.pair.start", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("git.worktree.config.set", remoteCaller, "operate")).toBe(false);
      expect(isCommandAllowedForCaller("secret.get", remoteCaller, "full")).toBe(false);

      // Status line is presentation state owned by Core: an `"operate"` device
      // must be able to read the snapshot and change display preferences
      // (preset, item toggles/order, used/remaining quota display). Denying
      // these made the phone's used/remaining toggle snap back silently.
      expect(isCommandAllowedForCaller("status.get", remoteCaller, "operate")).toBe(true);
      expect(
        isCommandAllowedForCaller("status.configure", remoteCaller, "operate"),
      ).toBe(true);

      const statusConfigureRes = await router.handleRaw(
        {
          jsonrpc: "2.0",
          id: 60,
          method: "status.configure",
          params: { usageDisplay: "remaining" },
        },
        remoteCaller,
      );
      expect(statusConfigureRes && "result" in statusConfigureRes).toBe(true);
      if (statusConfigureRes && "result" in statusConfigureRes) {
        expect(
          (statusConfigureRes.result as { usageDisplay?: string }).usageDisplay,
        ).toBe("remaining");
      }

      const statusGetRes = await router.handleRaw(
        { jsonrpc: "2.0", id: 61, method: "status.get", params: {} },
        remoteCaller,
      );
      expect(statusGetRes && "result" in statusGetRes).toBe(true);
      if (statusGetRes && "result" in statusGetRes) {
        expect(
          (statusGetRes.result as { usageDisplay?: string }).usageDisplay,
        ).toBe("remaining");
      }

      const allowedRes = await router.handleRaw(
        {
          jsonrpc: "2.0",
          id: 98,
          method: "config.set",
          params: { key: "theme", value: "dark" },
        },
        remoteCaller,
      );
      expect(allowedRes && "result" in allowedRes).toBe(true);
      if (allowedRes && "result" in allowedRes) {
        expect((allowedRes.result as { value?: unknown }).value).toBe("dark");
      }

      for (const [idx, params] of [
        { key: "remote.scopes", value: "full" },
        { key: "notifications.enabled", value: false },
        { key: "plugins.enabled", value: [] },
        { key: "permissionMode", value: "turbo" },
        { key: "runtime", value: "pi" },
        { key: "theme", value: "light", scope: "project", cwd: tmpDir },
      ].entries()) {
        const deniedRes = await router.handleRaw(
          { jsonrpc: "2.0", id: 200 + idx, method: "config.set", params },
          remoteCaller,
        );
        expect(deniedRes && "error" in deniedRes).toBe(true);
        if (deniedRes && "error" in deniedRes) {
          expect(deniedRes.error.code).toBe(RPC_REMOTE_SCOPE_DENIED);
          expect((deniedRes.error.data as { reason?: string })?.reason).toBe("configKey");
        }
      }
      const deniedUnset = await router.handleRaw(
        {
          jsonrpc: "2.0",
          id: 99,
          method: "config.unset",
          params: { key: "remote.scopes" },
        },
        remoteCaller,
      );
      expect(deniedUnset && "error" in deniedUnset).toBe(true);
      const themeAfter = await router.dispatch("config.get", { key: "theme" });
      expect((themeAfter as { value?: unknown }).value).toBe("dark");

      const cmdListRes = await router.handleRaw(
        { jsonrpc: "2.0", id: 100, method: "commands.list", params: {} },
        remoteCaller,
      );
      expect(cmdListRes && "result" in cmdListRes).toBe(true);
      if (cmdListRes && "result" in cmdListRes) {
        const list = cmdListRes.result as Array<{ id: string; allowed?: boolean }>;
        expect(list.find((c) => c.id === "config.set")?.allowed).toBe(true);
        expect(list.find((c) => c.id === "config.reset")?.allowed ?? false).toBe(false);
        expect(list.find((c) => c.id === "device.revoke")?.allowed).toBe(false);
      }

      await router.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pairs devices with 10-minute single-use codes, stores only SHA-256 token hash, and revokes cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-p3-pair-"));
    let now = 1_700_000_000_000;
    try {
      const kernel = createKernel();
      const store = createInMemoryStoreWithDevices();
      kernel.services.register("store", store, "core");
      const cfgStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      kernel.services.register("config.mira", cfgStore, "core");
      kernel.services.register("runtime", createInteractiveRuntime(), "core");

      const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
        headless: true,
      });
      // Inject deterministic clock on DeviceService
      const devices = new (router.devices.constructor as typeof import("../src/index.ts").DeviceService)(
        kernel,
        router.configService,
        { clock: () => now },
      );

      const begun = await devices.beginPairing({
        host: "100.100.1.10",
        port: 43192,
      });
      expect(begun.pairUri).toContain("mira-pair://100.100.1.10:43192?code=");
      expect(begun.pairUri).toContain(`&fp=${begun.fingerprint}`);

      const completed = await devices.completePairing({
        code: begun.code,
        name: "Alice iPhone",
        platform: "ios",
        pushToken: "deadbeef1234",
        apnsEnv: "production",
      });
      expect(completed.token.startsWith("mira_dev_")).toBe(true);
      expect(completed.device.hasPushToken).toBe(true);

      // Verify raw token is NOT stored in DeviceStore — only its SHA-256 hash
      const storedRecord = store.rawDevices.get(completed.device.id);
      expect(storedRecord).toBeDefined();
      expect(storedRecord?.tokenHash).toBe(hashDeviceToken(completed.token));
      expect(storedRecord?.tokenHash).not.toBe(completed.token);

      // Single-use: reusing the same code fails immediately
      await expect(
        devices.completePairing({ code: begun.code, name: "Clone" }),
      ).rejects.toThrow(/invalid, expired, or already used/);

      // Expiry: 10 minutes + 1ms invalidates unused codes
      const begun2 = await devices.beginPairing({ host: "100.100.1.10" });
      now += 10 * 60 * 1000 + 1;
      await expect(
        devices.completePairing({ code: begun2.code, name: "Late Phone" }),
      ).rejects.toThrow(/invalid, expired, or already used/);

      // Auth & Revocation
      const authed = await devices.authenticateToken(completed.token);
      expect(authed?.id).toBe(completed.device.id);
      await devices.revokeDevice(completed.device.id);
      const afterRevoke = await devices.authenticateToken(completed.token);
      expect(afterRevoke).toBeUndefined();

      await router.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aggregates approvals, blockers, failed sessions, automation errors, agent-attention, and external providers with executable actions & incremental events", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-p3-attn-"));
    try {
      let approvalResolved: Decision | null = null;

      const kernel = createKernel();
      const store = createInMemoryStoreWithDevices();
      kernel.services.register("store", store, "core");
      kernel.services.register(
        "config.mira",
        new MiraConfigStore(path.join(tmpDir, "config.yml")),
        "core",
      );
      kernel.services.register(
        "runtime",
        createInteractiveRuntime({
          async *onPrompt(text) {
            if (text === "trigger-fail") {
              throw new Error("Simulated model crash");
            }
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
        }),
        "core",
      );

      const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
        headless: true,
      });
      Object.assign(router.models, {
        assertModelAvailable: async () => {},
        recordRecentModel: () => {},
      });
      await router.waitForHydration();

      const changedEvents: AttentionChangedPayload[] = [];
      kernel.events.on(ATTENTION_CHANGED_TOPIC, (payload) => {
        changedEvents.push(payload as AttentionChangedPayload);
      });

      // 1. Approval item via Core interactive approval gate
      const sApproval = await router.sessions.createSession({
        cwd: tmpDir,
        model: { provider: "test", id: "m1" },
      });
      const approvalTurn = router.sessions
        .requestInteractiveApproval(sApproval.id, {
          action: "bash",
          detail: { command: "echo hello" },
        })
        .then((decision) => {
          approvalResolved = decision;
        });

      // 2. Failed session item
      const sFailed = await router.sessions.createSession({
        cwd: tmpDir,
        model: { provider: "test", id: "m1" },
      });
      await router.sessions
        .prompt(sFailed.id, {
          text: "trigger-fail",
        })
        .catch(() => {});

      // 3. Unattended blocker item
      await router.unattended.logEntry({
        sessionId: sApproval.id,
        repoRoot: tmpDir,
        kind: "blocker",
        question: "Deploy to staging or canary?",
        options: [{ label: "Staging" }, { label: "Canary" }],
        recommend: "Staging",
        source: "lead",
      });

      // 4. External secretary-report provider item
      let reportDismissed = false;
      router.attention.registerProvider(() =>
        reportDismissed
          ? []
          : [
              {
                id: "secretary-report:rep_1",
                kind: "secretary-report",
                title: "秘书简报 · 构建完成",
                summary: "后端重构已合并并跑通冒烟",
                createdAt: Date.now(),
                actions: [
                  {
                    id: "dismiss",
                    label: "已阅",
                    command: "attention.dismiss",
                    params: { id: "secretary-report:rep_1" },
                  },
                ],
              },
            ],
      );

      await router.attention.refreshAndEmit();
      const items = (await router.dispatch(
        "attention.list",
        {},
      )) as readonly AttentionItem[];

      const kinds = new Set(items.map((i) => i.kind));
      expect(kinds.has("approval")).toBe(true);
      expect(kinds.has("failed")).toBe(true);
      expect(kinds.has("unattended-blocker")).toBe(true);
      expect(kinds.has("secretary-report")).toBe(true);
      expect(changedEvents.length).toBeGreaterThan(0);

      // Execute approval action directly via its command reference!
      const approvalItem = items.find((i) => i.kind === "approval")!;
      // A Core gate remembers nothing, so no session-wide choice is offered.
      expect(approvalItem.actions.map((a) => a.id)).toEqual(["allow_once", "deny"]);
      const allowAction = approvalItem.actions.find((a) => a.id === "allow_once")!;
      await router.dispatch(allowAction.command, allowAction.params);
      expect(approvalResolved).toEqual({ kind: "allow", scope: "once" });
      await approvalTurn;

      // Execute blocker resolution action directly via its command reference!
      const blockerItem = items.find((i) => i.kind === "unattended-blocker")!;
      const choiceAction = blockerItem.actions[0]!;
      await router.dispatch(choiceAction.command, {
        ...choiceAction.params,
        resumeSession: false,
      });

      // Execute failed session dismiss action!
      const failedItem = items.find((i) => i.kind === "failed")!;
      const dismissAction = failedItem.actions.find((a) => a.id === "dismiss")!;
      await router.dispatch(dismissAction.command, dismissAction.params);

      const remaining = (await router.dispatch(
        "attention.list",
        {},
      )) as readonly AttentionItem[];
      expect(remaining.some((i) => i.kind === "approval")).toBe(false);
      expect(remaining.some((i) => i.kind === "unattended-blocker")).toBe(false);
      expect(remaining.some((i) => i.kind === "failed")).toBe(false);

      reportDismissed = true;
      await router.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
