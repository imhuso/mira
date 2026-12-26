import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ChannelBindDialog,
  DevicePairDialog,
  startChannelBind,
} from "../src/components/settings/RemoteBindDialogs.tsx";
import { RemoteSettingsTab } from "../src/components/settings/RemoteSettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import { matchSettingsItemsByTab } from "../src/lib/settings-search.ts";
import {
  type RemoteStoreState,
  useRemoteStore,
} from "../src/store/remote-store.ts";
import { useSecretaryStore } from "../src/store/secretary-store.ts";
import * as sessionStore from "../src/store/session-store.ts";

const initialRemoteSnapshot = { ...useRemoteStore.getInitialState() };

afterEach(() => {
  Object.assign(useRemoteStore.getInitialState(), initialRemoteSnapshot);
  useRemoteStore.setState(initialRemoteSnapshot);
  Object.assign(useSecretaryStore.getInitialState(), { enabled: null });
  useSecretaryStore.setState({ enabled: null });
  vi.restoreAllMocks();
});

describe("RemoteSettingsTab & RemoteBindDialogs UI", () => {
  test("renders unified status indicators, folded advanced network disclosure, paired devices, and IM channels without undefined border-subtle dividers", async () => {
    await i18n.changeLanguage("zh-CN");
    const populated: Partial<RemoteStoreState> = {
      loaded: true,
      status: {
        enabled: true,
        listening: true,
        configuredBind: "auto",
        resolvedBind: "100.64.0.18",
        listeningHost: "100.64.0.18",
        listeningPort: 43192,
        port: 43192,
        scopes: "operate",
        fingerprint: "sha256:abcdef0123456789",
        wsUrl: "ws://100.64.0.18:43192/ws",
        tailscaleIp: "100.64.0.18",
        candidates: [
          {
            name: "utun4",
            address: "100.64.0.18",
            family: "IPv4",
            tailscale: true,
          },
          {
            name: "en0",
            address: "192.168.1.24",
            family: "IPv4",
            tailscale: false,
          },
        ],
        connectedDevices: 1,
      },
      devices: [
        {
          id: "dev-1",
          name: "iPhone 16 Pro",
          platform: "ios",
          scopes: "operate",
          hasPushToken: true,
          createdAt: 1700000000000,
          lastSeenAt: 1700000500000,
          online: true,
        },
      ],
      remoteControl: {
        approvalRemote: "on",
        cardKinds: ["approval", "ask"],
        activeCardCount: 0,
        pendingBinds: [],
        channels: [
          {
            channelId: "acme-chat",
            pluginId: "acme",
            name: "Acme Chat",
            bindFlow: "code",
            caps: {
              buttons: true,
              proactive: true,
            },
            connectionState: "disconnected",
            reauthRequired: false,
            bound: false,
            pushReachable: false,
          },
          {
            channelId: "acme-qr",
            pluginId: "acme-qr",
            name: "Acme QR",
            bindFlow: "qr",
            caps: {
              buttons: false,
              proactive: false,
            },
            connectionState: "connected",
            reauthRequired: false,
            bound: true,
            senderName: "胡索",
            activeTarget: { kind: "secretary" },
            pushReachable: true,
          },
        ],
      },
    };
    Object.assign(useRemoteStore.getInitialState(), populated);
    useRemoteStore.setState(populated);
    Object.assign(useSecretaryStore.getInitialState(), { enabled: true });
    useSecretaryStore.setState({ enabled: true });

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(RemoteSettingsTab),
      ),
    );

    expect(html).not.toContain("--border-subtle");
    expect(html).toContain("data-status-variant=\"indicator\"");
    expect(html).toContain("100.64.0.18:43192");
    expect(html).toContain("1 台在线");
    expect(html).toContain("iPhone 16 Pro");
    expect(html).toContain("Acme Chat");
    expect(html).toContain("绑定私聊");
    expect(html).toContain("当前对话：秘书");
    // Advanced network disclosure is collapsed by default
    expect(html).toContain("class=\"ui-disclosure\" data-open=\"false\"");
  });

  test("renders focused pairing & IM bind dialogs cleanly", async () => {
    await i18n.changeLanguage("zh-CN");
    const sampleQr = [
      [true, false, true],
      [false, true, false],
      [true, false, true],
    ];

    const pairHtml = renderToStaticMarkup(
      createElement(DevicePairDialog, {
        open: true,
        onClose: () => {},
        pairing: {
          code: "PAIR-123",
          pairUri: "mira://pair?host=100.64.0.18&port=43192&code=PAIR-123",
          host: "100.64.0.18",
          port: 43192,
          fingerprint: "sha256:abc",
          expiresAt: Date.now() + 600_000,
          qrMatrix: sampleQr,
          qrTerminal: "",
        },
        activeDevices: [],
        autoEnabledNote: true,
        onGenerateQr: async () => {},
      }),
    );
    expect(pairHtml).toContain("已自动开启远程设备连接");
    expect(pairHtml).toContain("100.64.0.18:43192");

    const channel = {
      channelId: "acme-chat",
      pluginId: "acme",
      name: "Acme Chat",
      bindFlow: "code" as const,
      caps: { buttons: true, proactive: true },
      connectionState: "disconnected" as const,
      reauthRequired: false,
      bound: false,
      pushReachable: false,
      setup: {
        configured: false,
        label: "Acme Key",
        saveCommand: "acme.key.set",
      },
    };
    const setupHtml = renderToStaticMarkup(
      createElement(ChannelBindDialog, {
        open: true,
        onClose: () => {},
        channel,
        pendingBind: undefined,
        onStartBind: async () => {},
      }),
    );
    expect(setupHtml).toContain("Acme Key");
    expect(setupHtml).toContain("连接并继续");

    const commandHtml = renderToStaticMarkup(
      createElement(ChannelBindDialog, {
        open: true,
        onClose: () => {},
        channel: { ...channel, setup: { ...channel.setup, configured: true } },
        pendingBind: {
          channelId: "acme-chat",
          mode: "code",
          command: "/bind 4821",
          expiresAt: Date.now() + 300_000,
        },
        onStartBind: async () => {},
      }),
    );
    expect(commandHtml).toContain("/bind 4821");
    expect(commandHtml).toContain("在 Acme Chat 打开私聊");
  });

  test("binding a third-party channel enables its plugin before asking for a code", async () => {
    const calls: string[] = [];
    vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({
      dispatch: async (command: { name: string; payload: unknown }) => {
        calls.push(`${command.name} ${JSON.stringify(command.payload)}`);
      },
    } as never);
    useRemoteStore.setState({
      bindRemoteControl: async (channelId) => {
        calls.push(`bind ${channelId}`);
        return { channelId, mode: "code", expiresAt: 0 };
      },
    });

    await startChannelBind({ channelId: "acme-chat", pluginId: "acme" });

    expect(calls).toEqual(['plugin.enable {"id":"acme"}', "bind acme-chat"]);
  });

  test("settings search locates IM channels and marks folded network parameters as layeredAdvanced", async () => {
    await i18n.changeLanguage("zh-CN");
    const t = (key: string, fallback?: string) => i18n.t(key) || fallback || key;

    const portMatches = matchSettingsItemsByTab("43192", t, {}).get("remote") ?? [];
    expect(portMatches.some((m) => m.id === "remote.port" && m.layeredAdvanced)).toBe(true);

    const weixinMatches = matchSettingsItemsByTab("微信", t, {}).get("remote") ?? [];
    expect(weixinMatches.some((m) => m.id === "remoteControl")).toBe(true);

    const tgMatches = matchSettingsItemsByTab("telegram", t, {}).get("remote") ?? [];
    expect(tgMatches.some((m) => m.id === "remoteControl")).toBe(true);
  });
});
