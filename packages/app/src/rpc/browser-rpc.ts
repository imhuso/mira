import type { Kernel } from "@mira/kernel";
import {
  BROWSER_EVENT_TOPIC,
  type BrowserActuationRule,
  type BrowserInputEvent,
  type BrowserLeaseConflictPolicy,
  type BrowserSelectionResult,
  type BrowserSetViewportInput,
  type BrowserSetViewportResult,
  type CallerContext,
} from "@mira/ui-api";
import {
  type BrowserService,
  formatPageSnapshotForAgent,
} from "../browser/index.ts";
import type { CoreCommandRegistry } from "../command-registry.ts";

function assertLocalOnly(commandId: string, caller?: CallerContext): void {
  if (caller && caller.kind !== "local") {
    throw new Error(`Command "${commandId}" is restricted to local host callers.`);
  }
}

export function registerBrowserRpcCommands(
  commands: CoreCommandRegistry,
  browser: BrowserService,
  kernel: Kernel,
): void {
  commands.register({
    id: "browser.tabs",
    domain: "browser",
    action: "tabs",
    kind: "query",
    description: "List active browser tabs, profiles, and control state",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
      },
    },
    handler: (input: { sessionId?: string }) => ({
      tabs: browser.listTabs(input?.sessionId ? { sessionId: input.sessionId } : undefined),
    }),
  });

  commands.register({
    id: "browser.open",
    domain: "browser",
    action: "open",
    description: "Open a URL in a managed browser tab with an ephemeral, named, or forked profile",
    positionalArgs: ["url"],
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        tab: { type: "string" },
        tabId: { type: "string" },
        profile: { type: "string" },
        fork: { type: "string" },
        onConflict: { type: "string", enum: ["wait", "fork", "fail"] },
        sessionId: { type: "string" },
        cwd: { type: "string", format: "local-path" },
        cdpUrl: { type: "string" },
      },
    },
    handler: async (
      input: {
        url: string;
        tab?: string;
        tabId?: string;
        profile?: string;
        fork?: string;
        onConflict?: BrowserLeaseConflictPolicy;
        sessionId?: string;
        cwd?: string;
        cdpUrl?: string;
      },
      caller,
    ) => {
      const profileSpec = input.fork?.trim()
        ? { fork: input.fork.trim() }
        : input.profile?.trim()
          ? input.profile.trim()
          : undefined;
      const res = await browser.openTab({
        url: input.url,
        tabId: input.tabId ?? input.tab,
        profileSpec,
        onConflict: input.onConflict,
        controlState: input.sessionId ? "agent" : "manual",
        sessionId: input.sessionId,
        projectCwd: input.cwd,
        cdpUrl: input.cdpUrl,
        caller,
      });
      return {
        tab: res.tab,
        title: res.snapshot.title,
        url: res.snapshot.url,
        elementCount: res.snapshot.elements.length,
        snapshotText: formatPageSnapshotForAgent(res.snapshot, 6_000),
      };
    },
  });

  commands.register({
    id: "browser.snapshot",
    domain: "browser",
    action: "snapshot",
    kind: "query",
    description: "Capture a compact accessibility and interactive `@e1` snapshot of a browser tab",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
        maxChars: { type: "integer" },
      },
    },
    handler: async (input: { tab?: string; tabId?: string; maxChars?: number }) => {
      const res = await browser.performAction({
        action: "snapshot",
        tabId: input?.tabId ?? input?.tab,
        requireAgentOwnership: false,
      });
      return {
        tab: res.tab,
        snapshot: res.snapshot,
        formatted: res.snapshot
          ? formatPageSnapshotForAgent(res.snapshot, input?.maxChars ?? 12_000)
          : "",
      };
    },
  });

  commands.register({
    id: "browser.act",
    domain: "browser",
    action: "act",
    description: "Perform a structured action on a browser tab (`click`, `fill`, `press`, `hover`, `scroll`, `resize`, `back`, `forward`, `reload`)",
    positionalArgs: ["kind", "target", "value"],
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: {
          type: "string",
          enum: [
            "click",
            "dblclick",
            "right_click",
            "hover",
            "fill",
            "type",
            "press",
            "select",
            "scroll",
            "scroll_until",
            "wait",
            "resize",
            "back",
            "forward",
            "reload",
            "dialog",
          ],
        },
        tab: { type: "string" },
        tabId: { type: "string" },
        target: { type: "string" },
        value: { type: "string" },
        key: { type: "string" },
        text: { type: "string" },
        role: { type: "string" },
        selector: { type: "string" },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        maxSteps: { type: "integer" },
        ms: { type: "integer" },
        width: { type: "integer" },
        height: { type: "integer" },
        deviceScaleFactor: { type: "number" },
        mobile: { type: "boolean" },
        accept: { type: "boolean" },
        promptText: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (input: Record<string, unknown>) => {
      const kind = String(input.kind ?? "");
      const res = await browser.performAction({
        action: kind,
        tabId:
          typeof input.tabId === "string"
            ? input.tabId
            : typeof input.tab === "string"
              ? input.tab
              : undefined,
        projectCwd: typeof input.cwd === "string" ? input.cwd : undefined,
        target: typeof input.target === "string" ? input.target : undefined,
        value: typeof input.value === "string" ? input.value : undefined,
        key:
          typeof input.key === "string"
            ? input.key
            : kind === "press" && typeof input.target === "string"
              ? input.target
              : undefined,
        text: typeof input.text === "string" ? input.text : undefined,
        role: typeof input.role === "string" ? input.role : undefined,
        selector: typeof input.selector === "string" ? input.selector : undefined,
        deltaX: typeof input.deltaX === "number" ? input.deltaX : undefined,
        deltaY: typeof input.deltaY === "number" ? input.deltaY : undefined,
        maxSteps: typeof input.maxSteps === "number" ? input.maxSteps : undefined,
        ms: typeof input.ms === "number" ? input.ms : undefined,
        width: typeof input.width === "number" ? input.width : undefined,
        height: typeof input.height === "number" ? input.height : undefined,
        deviceScaleFactor:
          typeof input.deviceScaleFactor === "number"
            ? input.deviceScaleFactor
            : undefined,
        mobile: typeof input.mobile === "boolean" ? input.mobile : undefined,
        accept: typeof input.accept === "boolean" ? input.accept : undefined,
        promptText: typeof input.promptText === "string" ? input.promptText : undefined,
        requireAgentOwnership: false,
      });
      return {
        tab: res.tab,
        ...(res.snapshot
          ? {
              url: res.snapshot.url,
              title: res.snapshot.title,
              elementCount: res.snapshot.elements.length,
              formatted: formatPageSnapshotForAgent(res.snapshot, 6_000),
            }
          : {}),
        ...(res.openedTabIds ? { openedTabIds: res.openedTabIds } : {}),
      };
    },
  });

  commands.register({
    id: "browser.screenshot",
    domain: "browser",
    action: "screenshot",
    description: "Capture a PNG screenshot of a browser tab and return its file path and SHA-256",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: async (input: { tab?: string; tabId?: string }) => {
      const res = await browser.performAction({
        action: "screenshot",
        tabId: input?.tabId ?? input?.tab,
        requireAgentOwnership: false,
      });
      return {
        tab: res.tab,
        ...res.screenshot,
      };
    },
  });

  commands.register({
    id: "browser.diagnostics",
    domain: "browser",
    action: "diagnostics",
    kind: "query",
    description: "Inspect console messages, uncaught exceptions, dialogs, and scrubbed failed network requests for a tab",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: (input: { tab?: string; tabId?: string }) =>
      browser.getDiagnostics(input?.tabId ?? input?.tab),
  });

  commands.register({
    id: "browser.environment",
    domain: "browser",
    action: "environment",
    kind: "query",
    description:
      "Show what websites can observe: network route, exit IP, and a tab's browser fingerprint",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: (input: { tab?: string; tabId?: string }) =>
      browser.inspectEnvironment(input?.tabId ?? input?.tab),
  });

  commands.register({
    id: "browser.watch",
    domain: "browser",
    action: "watch",
    kind: "query",
    description: "Collect live browser action and diagnostic events over a short observation window",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
        durationMs: { type: "integer" },
      },
    },
    handler: async (input: { tab?: string; tabId?: string; durationMs?: number }) => {
      const targetTab = input?.tabId ?? input?.tab;
      const waitMs = Math.max(200, Math.min(30_000, input?.durationMs ?? 3_000));
      const events: Array<Record<string, unknown>> = [];
      const unsub = kernel.events.on<Record<string, unknown>>(
        BROWSER_EVENT_TOPIC,
        (payload) => {
          if (targetTab && payload.tabId && payload.tabId !== targetTab) {
            return;
          }
          events.push(payload);
        },
      );
      try {
        await new Promise((r) => setTimeout(r, waitMs));
      } finally {
        unsub();
      }
      return {
        tabs: browser.listTabs(),
        events,
      };
    },
  });

  commands.register({
    id: "browser.takeover",
    domain: "browser",
    action: "takeover",
    description: "Stop the browser agent on a tab and switch it to manual human control",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: (input: { tab?: string; tabId?: string }, caller) => {
      const id = input?.tabId ?? input?.tab ?? browser.listTabs()[0]?.id;
      if (!id) throw new Error("No active browser tab to take over.");
      return { tab: browser.takeoverTab(id, caller) };
    },
  });

  commands.register({
    id: "browser.reveal",
    domain: "browser",
    action: "reveal",
    description: "Bring a tab's real browser window to the front (persistent profiles on this Mac)",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: async (input: { tab?: string; tabId?: string }, caller) => {
      assertLocalOnly("browser.reveal", caller);
      const id = input?.tabId ?? input?.tab ?? browser.listTabs()[0]?.id;
      if (!id) throw new Error("No active browser tab to show.");
      return { tab: await browser.revealTab(id) };
    },
  });

  commands.register({
    id: "browser.resume",
    domain: "browser",
    action: "resume",
    description: "Hand a browser tab back to the agent after a takeover, sign-in or verification",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: (input: { tab?: string; tabId?: string }) => {
      const id = input?.tabId ?? input?.tab ?? browser.listTabs()[0]?.id;
      if (!id) throw new Error("No active browser tab to resume.");
      return { tab: browser.resumeTab(id) };
    },
  });

  commands.register({
    id: "browser.input",
    domain: "browser",
    action: "input",
    description: "Dispatch real-time viewer input (mouse, keyboard, text, IME) to a browser tab; while the agent drives the tab, active input makes agent actions yield",
    inputSchema: {
      type: "object",
      required: ["tabId", "event"],
      properties: {
        tabId: { type: "string" },
        event: { type: "object" },
      },
    },
    handler: (input: { tabId: string; event: BrowserInputEvent }, caller) =>
      browser.dispatchInput(input.tabId, input.event, caller),
  });

  commands.register({
    id: "browser.viewport",
    domain: "browser",
    action: "viewport",
    description: "Set a browser tab's viewport (`--mode auto` follows the viewer panel size, `--mode preset` keeps a fixed size)",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      required: ["width", "height"],
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
        width: { type: "integer" },
        height: { type: "integer" },
        deviceScaleFactor: { type: "number" },
        mobile: { type: "boolean" },
        mode: { type: "string", enum: ["auto", "preset"] },
        source: { type: "string", enum: ["stage", "user"] },
      },
    },
    handler: async (input: Partial<BrowserSetViewportInput> & { tab?: string }) => {
      const id = input?.tabId ?? input?.tab ?? browser.listTabs()[0]?.id;
      if (!id) throw new Error("No active browser tab to resize.");
      const width = Number(input.width);
      const height = Number(input.height);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new Error("browser.viewport requires positive width and height.");
      }
      const res = await browser.setTabViewport({
        tabId: id,
        width,
        height,
        deviceScaleFactor: Number(input.deviceScaleFactor) || 1,
        mobile: input.mobile,
        mode: input.mode,
        source: input.source,
      });
      return { ok: true, ...res } satisfies BrowserSetViewportResult;
    },
  });

  commands.register({
    id: "browser.selection",
    domain: "browser",
    action: "selection",
    kind: "query",
    description: "Read the text currently selected in a browser tab, with the page URL and title",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
      },
    },
    handler: (input: { tab?: string; tabId?: string }): Promise<BrowserSelectionResult> => {
      const id = input?.tabId ?? input?.tab ?? browser.listTabs()[0]?.id;
      if (!id) throw new Error("No active browser tab.");
      return browser.getSelection(id);
    },
  });

  commands.register({
    id: "browser.close",
    domain: "browser",
    action: "close",
    destructive: true,
    description: "Close a specific browser tab or `--all` active browser tabs",
    positionalArgs: ["tab"],
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        tabId: { type: "string" },
        all: { type: "boolean" },
      },
    },
    handler: async (input: { tab?: string; tabId?: string; all?: boolean }) => {
      if (input?.all) {
        await browser.closeAllTabs();
        return { closedAll: true, tabs: [] };
      }
      const id = input?.tabId ?? input?.tab ?? browser.listTabs()[0]?.id;
      if (!id) return { closed: false, tabs: [] };
      await browser.closeTab(id);
      return { closed: true, tabId: id, tabs: browser.listTabs() };
    },
  });

  // -------------------------------------------------------------------------
  // Multi-Profile Commands (`mira browser profile ...`)
  // -------------------------------------------------------------------------

  commands.register({
    id: "browser.profile.list",
    domain: "browser",
    action: "profile.list",
    kind: "query",
    cwdFromShell: true,
    description: "List global and project-scoped browser profiles (read-only metadata)",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "boolean" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: (input: { project?: boolean; cwd?: string }) => ({
      profiles: browser.listProfiles({
        projectCwd: input?.cwd,
        projectOnly: input?.project,
      }),
    }),
  });

  commands.register({
    id: "browser.profile.create",
    domain: "browser",
    action: "profile.create",
    positionalArgs: ["name"],
    cwdFromShell: true,
    description: "Create a persistent named browser profile (global or `--project`)",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        project: { type: "boolean" },
        scope: { type: "string", enum: ["global", "project"] },
        from: { type: "string" },
        description: { type: "string" },
        startUrl: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (
      input: {
        name: string;
        project?: boolean;
        scope?: "global" | "project";
        from?: string;
        description?: string;
        startUrl?: string;
        cwd?: string;
      },
      caller,
    ) => {
      assertLocalOnly("browser.profile.create", caller);
      const scope = input.scope ?? (input.project ? "project" : "global");
      const profile = await browser.createProfile({
        name: input.name,
        scope,
        projectCwd: input.cwd,
        description: input.description,
        startUrl: input.startUrl,
        fromProfile: input.from,
      });
      return { profile };
    },
  });

  commands.register({
    id: "browser.profile.rename",
    domain: "browser",
    action: "profile.rename",
    positionalArgs: ["name", "newName"],
    cwdFromShell: true,
    description: "Rename an existing browser profile",
    inputSchema: {
      type: "object",
      required: ["name", "newName"],
      properties: {
        name: { type: "string" },
        newName: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: (input: { name: string; newName: string; cwd?: string }, caller) => {
      assertLocalOnly("browser.profile.rename", caller);
      return { profile: browser.renameProfile(input.name, input.newName, input.cwd) };
    },
  });

  commands.register({
    id: "browser.profile.clear",
    domain: "browser",
    action: "profile.clear",
    positionalArgs: ["name"],
    cwdFromShell: true,
    description: "Clear cookies and storage data inside a named browser profile",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (input: { name: string; cwd?: string }, caller) => {
      assertLocalOnly("browser.profile.clear", caller);
      const result = await browser.clearProfile(input.name, input.cwd);
      return { ok: true, name: input.name, ...result };
    },
  });

  commands.register({
    id: "browser.profile.delete",
    domain: "browser",
    action: "profile.delete",
    positionalArgs: ["name"],
    cwdFromShell: true,
    description: "Delete a named browser profile and its snapshots",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (input: { name: string; cwd?: string }, caller) => {
      assertLocalOnly("browser.profile.delete", caller);
      const result = await browser.deleteProfile(input.name, input.cwd);
      return { ok: true, deleted: input.name, ...result };
    },
  });

  commands.register({
    id: "browser.profile.login",
    domain: "browser",
    action: "profile.login",
    positionalArgs: ["name"],
    cwdFromShell: true,
    description: "Open a named browser profile in manual mode for interactive human sign-in",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        url: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (input: { name: string; url?: string; cwd?: string }, caller) => {
      assertLocalOnly("browser.profile.login", caller);
      const res = await browser.openProfileForHumanLogin({
        profileName: input.name,
        url: input.url,
        projectCwd: input.cwd,
      });
      return { tab: res.tab };
    },
  });

  commands.register({
    id: "browser.profile.snapshots",
    domain: "browser",
    action: "profile.snapshots",
    kind: "query",
    positionalArgs: ["name"],
    cwdFromShell: true,
    description: "List storageState snapshots of a named browser profile (metadata only)",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: (input: { name: string; cwd?: string }, caller) => {
      assertLocalOnly("browser.profile.snapshots", caller);
      return { snapshots: browser.listSnapshots(input.name, input.cwd) };
    },
  });

  commands.register({
    id: "browser.profile.snapshot",
    domain: "browser",
    action: "profile.snapshot",
    positionalArgs: ["name"],
    cwdFromShell: true,
    description: "Save a reproducible storageState snapshot (cookies + origin storage) of a named profile",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        snapshotName: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (
      input: { name: string; snapshotName?: string; cwd?: string },
      caller,
    ) => {
      assertLocalOnly("browser.profile.snapshot", caller);
      const snapshot = await browser.createSnapshot(input.name, {
        projectCwd: input.cwd,
        snapshotName: input.snapshotName,
      });
      return { snapshot };
    },
  });

  commands.register({
    id: "browser.profile.restore",
    domain: "browser",
    action: "profile.restore",
    positionalArgs: ["name", "snapId"],
    cwdFromShell: true,
    description: "Restore a named browser profile back to a clean storageState snapshot",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        snapId: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (input: { name: string; snapId?: string; cwd?: string }, caller) => {
      assertLocalOnly("browser.profile.restore", caller);
      const snapshot = await browser.restoreSnapshot(input.name, input.snapId, {
        projectCwd: input.cwd,
      });
      return { restored: snapshot };
    },
  });

  commands.register({
    id: "browser.profile.host.set",
    domain: "browser",
    action: "profile.host.set",
    positionalArgs: ["name", "hostPreference"],
    cwdFromShell: true,
    description:
      "Set where a saved browser profile runs (`auto` uses the embedded desktop browser when supported; `external` always uses the external browser)",
    inputSchema: {
      type: "object",
      required: ["name", "hostPreference"],
      properties: {
        name: { type: "string" },
        hostPreference: { type: "string", enum: ["auto", "external"] },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (
      input: { name: string; hostPreference: "auto" | "external"; cwd?: string },
      caller,
    ) => {
      assertLocalOnly("browser.profile.host.set", caller);
      const profile = await browser.setProfileHostPreference(
        input.name,
        input.hostPreference,
        input.cwd,
      );
      return { profile };
    },
  });

  // -------------------------------------------------------------------------
  // Engine, Rules & External CDP Configuration
  // -------------------------------------------------------------------------

  commands.register({
    id: "browser.rules.list",
    domain: "browser",
    action: "rules.list",
    kind: "query",
    cwdFromShell: true,
    description: "List effective outbound browser actuation rules (project + global)",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: (input: { cwd?: string }) => ({
      rules: browser.listRules(input?.cwd),
    }),
  });

  commands.register({
    id: "browser.rules.set",
    domain: "browser",
    action: "rules.set",
    description: "Update global browser outbound actuation rules",
    inputSchema: {
      type: "object",
      required: ["rules"],
      properties: {
        rules: {
          type: "array",
          items: {
            type: "object",
            required: ["pattern", "policy"],
            properties: {
              pattern: { type: "string" },
              policy: { type: "string", enum: ["allow", "ask", "deny"] },
            },
          },
        },
      },
    },
    handler: (input: { rules: readonly BrowserActuationRule[] }, caller) => {
      assertLocalOnly("browser.rules.set", caller);
      return { rules: browser.setGlobalRules(input.rules) };
    },
  });

  commands.register({
    id: "browser.engine.status",
    domain: "browser",
    action: "engine.status",
    kind: "query",
    description: "Inspect active browser binary, pinned Chrome for Testing status, and external CDP settings",
    inputSchema: { type: "object", properties: {} },
    handler: () => browser.getEngineStatus(),
  });

  commands.register({
    id: "browser.engine.install",
    domain: "browser",
    action: "engine.install",
    description: "Download and install the pinned Chrome for Testing build into MIRA_HOME",
    inputSchema: { type: "object", properties: {} },
    handler: async (_input, caller) => {
      assertLocalOnly("browser.engine.install", caller);
      return browser.installEngine();
    },
  });

  commands.register({
    id: "browser.externalCdp.set",
    domain: "browser",
    action: "externalCdp.set",
    description: "Enable or disable external cdpUrl browser attachment (local host only, requires risk confirmation)",
    inputSchema: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: { type: "boolean" },
        url: { type: "string" },
        confirmedRisk: { type: "boolean" },
      },
    },
    handler: (
      input: { enabled: boolean; url?: string; confirmedRisk?: boolean },
      caller,
    ) => {
      assertLocalOnly("browser.externalCdp.set", caller);
      return browser.setExternalCdpConfig(input, caller);
    },
  });
}
