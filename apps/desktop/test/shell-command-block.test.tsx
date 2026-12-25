// @vitest-environment jsdom
import type { PluginViewBlock } from "@mira/ui-api";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ShellCommandBlock } from "../src/components/ShellCommandBlock.tsx";
import { PluginDeclarativeBlocks } from "../src/components/plugin-page/PluginDeclarativeBlocks.tsx";
import {
  GithubPreflightView,
  type PreflightReportView,
} from "../src/components/plugins/GithubPreflightSection.tsx";
import { ToolsSettingsTab } from "../src/components/settings/ToolsSettingsTab.tsx";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

describe("ShellCommandBlock & global clickable command blocks", () => {
  beforeEach(() => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    useSessionStore.setState({
      connectionState: "connected",
      activeSessionId: "sess-test-1",
      sessions: [
        {
          id: "sess-test-1",
          title: "Test Session",
          cwd: "/tmp/mira-test",
          runtimeId: "pi",
          createdAt: Date.now(),
          status: "idle",
        },
      ],
      messagesBySession: {},
    });
    useProjectsStore.setState({
      projects: [
        {
          id: "proj-1",
          name: "mira",
          path: "/tmp/mira-test",
          collapsed: false,
          addedAt: Date.now(),
          openedAt: Date.now(),
        },
      ],
      activeProjectId: "proj-1",
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    useSessionStore.setState({
      activeSessionId: null,
      sessions: [],
      messagesBySession: {},
    });
    useProjectsStore.setState({
      projects: [],
      activeProjectId: null,
    });
  });

  it("runs command via session.runShell and displays live inline output + completion callback", async () => {
    const dispatchSpy = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue({
        ok: true,
        started: true,
        runId: "ush_101",
        command: "mira github preflight --repo acme/demo",
        cwd: "/tmp/mira-test",
        status: "running",
        includeInContext: false,
      });

    const onRunFinished = vi.fn();
    render(
      <ShellCommandBlock
        title="凭证权限检测"
        description="使用 Mira 当前凭证执行只读检测"
        command="mira github preflight --repo acme/demo"
        onRunFinished={onRunFinished}
      />,
    );

    expect(screen.getByTestId("shell-command-block")).toBeTruthy();
    expect(screen.getByText("凭证权限检测")).toBeTruthy();
    expect(screen.getByText("使用 Mira 当前凭证执行只读检测")).toBeTruthy();

    fireEvent.click(screen.getByTestId("codeblock-shell-run"));

    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledWith({
        name: "session.runShell",
        payload: {
          sessionId: "sess-test-1",
          command: "mira github preflight --repo acme/demo",
          includeInContext: false,
          wait: false,
          autoContinue: false,
          source: "codeblock",
        },
      });
    });

    act(() => {
      useSessionStore.setState({
        messagesBySession: {
          "sess-test-1": [
            {
              id: "msg-shell-1",
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              changedFiles: [],
              status: "done",
              timestamp: Date.now(),
              userShell: {
                sessionId: "sess-test-1",
                runId: "ush_101",
                command: "mira github preflight --repo acme/demo",
                status: "done",
                output: "all permissions ok\n",
                exitCode: 0,
                durationMs: 120,
                includeInContext: false,
                sentToModel: false,
                startedAt: Date.now() - 120,
              },
            },
          ],
        },
      });
    });

    await waitFor(() => {
      const inlineOutput = screen.getByTestId("shell-command-inline-output");
      expect(inlineOutput.getAttribute("data-run-status")).toBe("done");
      expect(inlineOutput.textContent).toContain("all permissions ok");
      expect(onRunFinished).toHaveBeenCalledWith({
        status: "done",
        exitCode: 0,
      });
    });
  });

  it("renders clickable command blocks in PluginDeclarativeBlocks for both command and markdown blocks", async () => {
    const dispatchSpy = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue({
        ok: true,
        started: true,
        runId: "ush_202",
        command: "mira remote-control bind weixin",
        cwd: "/tmp/mira-test",
        status: "running",
        includeInContext: false,
      });

    const blocks: readonly PluginViewBlock[] = [
      {
        type: "command",
        title: "重新扫码登录",
        command: "mira remote-control bind weixin",
      },
      {
        type: "markdown",
        title: "快速接入",
        content: "```bash\nmira release status\n```",
      },
    ];

    render(
      <PluginDeclarativeBlocks
        blocks={blocks}
        actionBusyKey={null}
        pageId="weixin:status"
        onTriggerAction={() => {}}
        onSubmitForm={() => {}}
      />,
    );

    const runButtons = screen.getAllByTestId("codeblock-shell-run");
    expect(runButtons.length).toBe(2);

    fireEvent.click(runButtons[0]!);
    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "session.runShell",
          payload: expect.objectContaining({
            command: "mira remote-control bind weixin",
            source: "codeblock",
          }),
        }),
      );
    });

    fireEvent.click(runButtons[1]!);
    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "session.runShell",
          payload: expect.objectContaining({
            command: "mira release status",
            source: "codeblock",
          }),
        }),
      );
    });
  });

  it("renders clickable shell commands inside GithubPreflightView guidance", async () => {
    const dispatchSpy = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue({
        ok: true,
        started: true,
        runId: "ush_303",
        command: "mira github preflight --repo acme/platform",
        cwd: "/tmp/mira-test",
        status: "running",
        includeInContext: false,
      });

    const preflightReport: PreflightReportView = {
      repo: "acme/platform",
      lang: "zh",
      checkedAt: Date.UTC(2026, 0, 1, 8, 0),
      items: [{ id: "checks_read", state: "missing_permission", reason: "forbidden" }],
      hasMissing: true,
      guidance: [
        "请运行以下命令用 Mira 自己的凭证检测：",
        "",
        "```bash",
        "mira github preflight --repo acme/platform",
        "```",
      ].join("\n"),
    };

    render(
      <GithubPreflightView
        report={preflightReport}
        checking={false}
        error={null}
        guidanceOpen
        onToggleGuidance={() => {}}
        onRecheck={() => {}}
      />,
    );

    const runButton = screen.getByTestId("codeblock-shell-run");
    fireEvent.click(runButton);

    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "session.runShell",
          payload: expect.objectContaining({
            command: "mira github preflight --repo acme/platform",
            source: "codeblock",
          }),
        }),
      );
    });
  });

  it("renders a compact clickable brew install rtk command block in ToolsSettingsTab when rtk is not installed", async () => {
    vi.spyOn(getCoreClient(), "query").mockImplementation(async (q) => {
      if (q.name === "tools.list") return [];
      if (q.name === "tools.extensions") {
        return {
          lspServers: [],
          webSearch: {
            effectiveProvider: "auto",
            keylessEnabled: true,
            providers: [],
          },
          rtk: {
            enabled: true,
            installed: false,
            supported: false,
            active: false,
            disabledByEnv: false,
            version: null,
            binaryPath: null,
            savings: null,
          },
        };
      }
      if (q.name === "config.inspectNamespace") {
        return {
          namespace: "tools",
          fields: [],
          layers: {
            default: {},
            global: {},
            project: {},
            local: {},
            effective: {},
          },
        };
      }
      return {};
    });

    const dispatchSpy = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue({
        ok: true,
        started: true,
        runId: "ush_404",
        command: "brew install rtk",
        cwd: "/tmp/mira-test",
        status: "running",
        includeInContext: false,
      });

    render(<ToolsSettingsTab />);

    const cmdBlock = await screen.findByTestId("shell-command-block");
    expect(cmdBlock.getAttribute("data-variant")).toBe("compact");
    expect(cmdBlock.textContent).toContain("brew install rtk");

    fireEvent.click(screen.getByTestId("codeblock-shell-run"));

    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "session.runShell",
          payload: expect.objectContaining({
            command: "brew install rtk",
            includeInContext: false,
            source: "codeblock",
          }),
        }),
      );
    });
  });

  it("hides host shell run actions in remote shell while keeping the command copyable", () => {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

    render(<ShellCommandBlock command="brew install rtk" variant="compact" />);

    expect(screen.getByTestId("shell-command-block").textContent).toContain(
      "brew install rtk",
    );
    expect(screen.queryByTestId("codeblock-shell-run")).toBeNull();
  });
});
