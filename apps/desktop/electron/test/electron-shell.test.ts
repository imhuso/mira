import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_COMMANDS,
  ALLOWED_EVENTS,
  BROWSER_OVERLAY_WINDOW_NAME,
  isAllowedBrowserOverlayOpen,
  isAllowedCommand,
  isAllowedEvent,
  isAllowedShellSenderUrl,
  PACKAGED_HOST,
  PACKAGED_ORIGIN,
  PROD_APP_ID,
  REPLACE_INSTANCE_ARG,
  SHELL_COMMANDS,
  SHELL_EVENTS,
} from "../contracts.ts";
import { isTransparentOverlaySupported } from "../browser/cdp-bridge.ts";
import {
  escapeAppleScriptString,
  extractAppLaunchArgs,
  formatBrowserPopoutTitle,
  isSupportedDeepLink,
  PACKAGED_CSP,
  parseFileUrlToPath,
  parseLaunchArgs,
  parsePlistFilePaths,
  parseThemeModeFromMiraConfigYaml,
  resolvePackagedAppDataDir,
  resolvePackagedAssetPath,
  sanitizeDeepLinks,
  sanitizePopoutTabId,
  shouldStartMinimizedFromArgs,
  validateExternalUrl,
  validateRevealPath,
} from "../helpers.ts";
import { acquireInDir, readInstanceFile, sendActivationOnce } from "../single-instance.ts";
import {
  buildMacOsAppMenuModel,
  buildMacOsTemplateIconBitmap,
  buildTrayMenuModel,
  defaultTrayLabels,
  resolveMenuAction,
} from "../tray-model.ts";
import {
  clampWindowSize,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  findTargetMonitorBounds,
  loadWindowStateFromPath,
  MAX_WINDOW_HEIGHT,
  MAX_WINDOW_WIDTH,
  migrateLegacyWindowStateIfNeeded,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveLegacyWindowStatePath,
  writeWindowStateToPath,
} from "../window-state.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("contracts: commands, events, and sender origin allowlist", () => {
  it("matches the exact 26 Tauri commands without duplicates", () => {
    expect(SHELL_COMMANDS).toHaveLength(26);
    expect(ALLOWED_COMMANDS.size).toBe(26);
    expect(isAllowedCommand("get_core_info")).toBe(true);
    expect(isAllowedCommand("hold_quit_app")).toBe(true);
    expect(isAllowedCommand("eval_js")).toBe(false);
    expect(isAllowedCommand("")).toBe(false);
    expect(isAllowedCommand(null)).toBe(false);
  });

  it("matches the exact 10 shell events without duplicates", () => {
    expect(SHELL_EVENTS).toHaveLength(10);
    expect(ALLOWED_EVENTS.size).toBe(10);
    expect(isAllowedEvent("core:ready")).toBe(true);
    expect(isAllowedEvent("mira://browser-popout-state")).toBe(true);
    expect(isAllowedEvent("shell:arbitrary")).toBe(false);
  });

  it("validates IPC sender URLs strictly against expected origin", () => {
    expect(isAllowedShellSenderUrl("mira-app://localhost/index.html", PACKAGED_ORIGIN)).toBe(true);
    expect(
      isAllowedShellSenderUrl(
        "mira-app://localhost/index.html?popout=browser&tabId=t1",
        PACKAGED_ORIGIN,
      ),
    ).toBe(true);
    expect(isAllowedShellSenderUrl("mira-app://evil.example/index.html", PACKAGED_ORIGIN)).toBe(
      false,
    );
    expect(isAllowedShellSenderUrl("mira-app://localhost:1234/index.html", PACKAGED_ORIGIN)).toBe(
      false,
    );
    expect(
      isAllowedShellSenderUrl("mira-app://user:pass@localhost/index.html", PACKAGED_ORIGIN),
    ).toBe(false);
    expect(
      isAllowedShellSenderUrl("http://localhost:1520/index.html", "http://localhost:1520"),
    ).toBe(true);
    expect(
      isAllowedShellSenderUrl("http://localhost:1420/index.html", "http://localhost:1520"),
    ).toBe(false);
    expect(
      isAllowedShellSenderUrl("https://localhost:1520/index.html", "http://localhost:1520"),
    ).toBe(false);
    expect(isAllowedShellSenderUrl("file:///etc/passwd", PACKAGED_ORIGIN)).toBe(false);
  });

  it("allows window.open only for the fixed browser overlay portal from trusted shell windows", () => {
    const base = {
      url: "about:blank",
      frameName: BROWSER_OVERLAY_WINDOW_NAME,
      senderUrl: `${PACKAGED_ORIGIN}/index.html?popout=browser&tabId=t1`,
      referrerUrl: `${PACKAGED_ORIGIN}/index.html`,
      expectedOrigin: PACKAGED_ORIGIN,
      isShellWindow: true,
      transparentSupported: true,
    };
    expect(isAllowedBrowserOverlayOpen(base)).toBe(true);
    expect(isAllowedBrowserOverlayOpen({ ...base, url: "" })).toBe(true);
    expect(isAllowedBrowserOverlayOpen({ ...base, referrerUrl: undefined })).toBe(true);
    expect(isAllowedBrowserOverlayOpen({ ...base, url: "https://example.com" })).toBe(false);
    expect(isAllowedBrowserOverlayOpen({ ...base, frameName: "other" })).toBe(false);
    expect(
      isAllowedBrowserOverlayOpen({ ...base, senderUrl: "https://evil.example/index.html" }),
    ).toBe(false);
    expect(
      isAllowedBrowserOverlayOpen({ ...base, referrerUrl: "https://evil.example/frame.html" }),
    ).toBe(false);
    expect(isAllowedBrowserOverlayOpen({ ...base, isShellWindow: false })).toBe(false);
    expect(isAllowedBrowserOverlayOpen({ ...base, transparentSupported: false })).toBe(false);
  });

  it("reports transparent overlay support conservatively on Linux", () => {
    expect(isTransparentOverlaySupported("darwin", {})).toBe(true);
    expect(isTransparentOverlaySupported("win32", {})).toBe(true);
    expect(isTransparentOverlaySupported("linux", {})).toBe(false);
    expect(isTransparentOverlaySupported("linux", { DISPLAY: ":0" })).toBe(false);
    expect(isTransparentOverlaySupported("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
  });
});

describe("helpers: launch args, deep links, theme YAML, popout, and validators", () => {
  it("parse_launch_args_handles_replace_minimized_and_deep_links", () => {
    expect(parseLaunchArgs([])).toEqual({
      replaceInstance: false,
      deepLinks: [],
      focus: true,
    });

    const minimized = parseLaunchArgs(["--minimized"]);
    expect(minimized.focus).toBe(false);
    expect(minimized.replaceInstance).toBe(false);

    const hidden = parseLaunchArgs(["--hidden"]);
    expect(hidden.focus).toBe(false);

    const withLink = parseLaunchArgs(["--minimized", "mira://session/123", "ignored"]);
    expect(withLink.focus).toBe(true);
    expect(withLink.deepLinks).toEqual(["mira://session/123"]);

    const replace = parseLaunchArgs([REPLACE_INSTANCE_ARG, "mira-dev://settings"]);
    expect(replace.replaceInstance).toBe(true);
    expect(replace.focus).toBe(true);
    expect(replace.deepLinks).toEqual(["mira-dev://settings"]);
  });

  it("start_minimized_detects_minimized_flag_unless_deep_link_present", () => {
    expect(shouldStartMinimizedFromArgs([])).toBe(false);
    expect(shouldStartMinimizedFromArgs(["--minimized"])).toBe(true);
    expect(shouldStartMinimizedFromArgs(["--hidden"])).toBe(true);
    expect(shouldStartMinimizedFromArgs(["--minimized", "mira://session/abc"])).toBe(false);
    expect(shouldStartMinimizedFromArgs(["mira-dev://settings/general", "--minimized"])).toBe(
      false,
    );
  });

  it("filters supported deep links and rejects oversized or control-char URIs", () => {
    expect(isSupportedDeepLink("mira://session/1")).toBe(true);
    expect(isSupportedDeepLink("MIRA-DEV://settings")).toBe(true);
    expect(isSupportedDeepLink("https://evil.example")).toBe(false);
    expect(
      sanitizeDeepLinks([
        "  mira://session/ok  ",
        "mira-dev://settings",
        "https://evil.example",
        "mira://session/bad\nline",
        `mira://session/${"a".repeat(5000)}`,
        "",
      ]),
    ).toEqual(["mira://session/ok", "mira-dev://settings"]);
  });

  it("parses_top_level_theme_mode_from_mira_config_yaml", () => {
    expect(parseThemeModeFromMiraConfigYaml("runtime: pi\ntheme: light\ncolorTheme: nord\n")).toBe(
      "light",
    );
    expect(parseThemeModeFromMiraConfigYaml('theme: "dark"\n')).toBe("dark");
    expect(parseThemeModeFromMiraConfigYaml("theme: 'system'\n")).toBe("system");
    expect(parseThemeModeFromMiraConfigYaml("theme: light # user pref\n")).toBe("light");
    expect(parseThemeModeFromMiraConfigYaml("nested:\n  theme: dark\n")).toBeNull();
    expect(parseThemeModeFromMiraConfigYaml("theme: neon\n")).toBeNull();
    expect(parseThemeModeFromMiraConfigYaml("# theme: light\ncolorTheme: nord\n")).toBeNull();
  });

  it("browser_popout_helpers_format_and_sanitize", () => {
    expect(formatBrowserPopoutTitle(null)).toBe("Mira Browser");
    expect(formatBrowserPopoutTitle("   ")).toBe("Mira Browser");
    expect(formatBrowserPopoutTitle("Demo Admin")).toBe("Mira Browser — Demo Admin");
    expect(sanitizePopoutTabId("tab-1_ok.2")).toBe("tab-1_ok.2");
    expect(sanitizePopoutTabId("tab-1&evil=1")).toBe("tab-1evil1");
  });

  it("validates reveal paths, external URLs, plist paths, and file URLs", () => {
    expect(validateRevealPath("", "darwin").ok).toBe(false);
    expect(validateRevealPath("-rf", "darwin").ok).toBe(false);
    expect(validateRevealPath("/tmp/o\nk", "darwin").ok).toBe(false);
    expect(validateRevealPath("/tmp/ok\0a", "darwin").ok).toBe(false);
    expect(validateRevealPath("/tmp/ok", "darwin")).toEqual({ ok: true, path: "/tmp/ok" });
    expect(validateRevealPath("https://example.com", "linux").ok).toBe(false);

    expect(validateExternalUrl("https://example.com").ok).toBe(true);
    expect(validateExternalUrl("http://127.0.0.1:8080").ok).toBe(true);
    expect(validateExternalUrl("mailto:dev@example.com").ok).toBe(true);
    expect(validateExternalUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateExternalUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateExternalUrl("-n").ok).toBe(false);

    expect(escapeAppleScriptString('a\\b"c\r\nd')).toBe('a\\\\b\\"c  d');
    expect(
      parsePlistFilePaths(
        "<plist><array><string>/tmp/a &amp; b.png</string><string>/tmp/c.txt</string></array></plist>",
      ),
    ).toEqual(["/tmp/a & b.png", "/tmp/c.txt"]);
    expect(parseFileUrlToPath("file:///tmp/my%20file.png\0")).toBe("/tmp/my file.png");
    expect(parseFileUrlToPath("https://example.com/a.png")).toBeNull();

    expect(
      extractAppLaunchArgs(["/electron", "/main.js", "--minimized", "--type=renderer"], false),
    ).toEqual(["--minimized"]);
    expect(extractAppLaunchArgs(["/Mira.app/Contents/MacOS/Mira", "mira://open"], true)).toEqual([
      "mira://open",
    ]);
  });
});

describe("window-state: clamping, multi-monitor bounds, and persistence", () => {
  it("clamps_below_minimum_to_min_bounds", () => {
    expect(clampWindowSize(400, 300, null)).toEqual([MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT]);
  });

  it("clamps_above_maximum_to_max_bounds", () => {
    expect(clampWindowSize(12000, 9500, null)).toEqual([MAX_WINDOW_WIDTH, MAX_WINDOW_HEIGHT]);
  });

  it("preserves_tall_portrait_window_dimensions", () => {
    expect(clampWindowSize(1440, 2560, [1440, 2560])).toEqual([1440, 2560]);
    expect(clampWindowSize(1440, 2500, null)).toEqual([1440, 2500]);
  });

  it("clamps_to_monitor_work_area_when_smaller_than_max", () => {
    expect(clampWindowSize(2000, 1200, [1512, 940])).toEqual([1512, 940]);
  });

  it("never_clamps_below_minimum_even_on_tiny_monitor", () => {
    expect(clampWindowSize(1000, 700, [640, 480])).toEqual([MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT]);
  });

  it("falls_back_to_default_on_non_finite_or_zero_values", () => {
    expect(clampWindowSize(Number.NaN, -10, null)).toEqual([
      DEFAULT_WINDOW_WIDTH,
      DEFAULT_WINDOW_HEIGHT,
    ]);
    expect(clampWindowSize(0, Number.POSITIVE_INFINITY, null)).toEqual([
      DEFAULT_WINDOW_WIDTH,
      DEFAULT_WINDOW_HEIGHT,
    ]);
  });

  it("round_trips_persisted_state_and_clamps_on_load", () => {
    const dir = makeTempDir("mira-winstate-");
    const filePath = path.join(dir, "window-state.json");
    try {
      const saved = {
        width: 1480,
        height: 920,
        x: 120,
        y: 80,
        maximized: false,
      };
      writeWindowStateToPath(filePath, saved);
      expect(loadWindowStateFromPath(filePath)).toEqual(saved);

      fs.writeFileSync(filePath, '{"width": 120, "height": 9999, "maximized": true}', "utf8");
      expect(loadWindowStateFromPath(filePath)).toEqual({
        width: MIN_WINDOW_WIDTH,
        height: MAX_WINDOW_HEIGHT,
        maximized: true,
      });

      fs.writeFileSync(filePath, "not valid json {{{", "utf8");
      expect(loadWindowStateFromPath(filePath)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates_position_visibility_and_selects_target_monitor", () => {
    const monitors = [
      { x: -1440, y: -560, width: 1440, height: 2560 },
      { x: 0, y: 0, width: 2560, height: 1440 },
    ];
    expect(findTargetMonitorBounds(100, 100, 1200, 800, monitors)).toEqual([2560, 1440]);
    expect(findTargetMonitorBounds(-1400, -400, 1360, 2400, monitors)).toEqual([1440, 2560]);
    expect(findTargetMonitorBounds(-1000, 100, 1200, 800, monitors)).toEqual([1440, 2560]);
    expect(findTargetMonitorBounds(5000, 100, 1200, 800, monitors)).toBeNull();
    expect(findTargetMonitorBounds(-3000, 100, 1200, 800, monitors)).toBeNull();
  });
});

describe("tray-model: menu structure, app menu, actions, and template icon", () => {
  it("caps active session entries at 6 and builds power/grace submenus", () => {
    const base = defaultTrayLabels();
    const labels = {
      ...base,
      powerSubmenuLabel: "Power",
      powerStatusLine: "Holding",
      allowSleep: "Allow Sleep",
      keepRunningLabel: "Keep Running",
      preventSleepLabel: "Prevent Sleep",
      graceSubmenuLabel: "Grace",
      graceImmediate: "0s",
      grace2m: "2m",
      grace5m: "5m",
      grace15m: "15m",
      grace30m: "30m",
      graceCustom: "Custom 42s",
    };
    const sessions = Array.from({ length: 8 }, (_, idx) => ({
      id: `s${idx}`,
      label: `Session ${idx}`,
    }));
    const menu = buildTrayMenuModel(labels, sessions, true, {
      keepRunning: true,
      preventSleep: true,
      graceSeconds: 42,
      supported: true,
    });

    const sessionItems = menu.filter((i) => i.kind === "item" && i.id.startsWith("tray:session:"));
    expect(sessionItems).toHaveLength(6);

    const unattended = menu.find((i) => i.kind === "checkbox" && i.id === "tray:toggle_unattended");
    expect(unattended).toMatchObject({ checked: true, enabled: true });

    const powerSub = menu.find((i) => i.kind === "submenu" && i.label === "Power");
    expect(powerSub).toBeDefined();
    if (powerSub?.kind === "submenu") {
      const graceSub = powerSub.items.find((i) => i.kind === "submenu" && i.label === "Grace");
      expect(graceSub).toBeDefined();
      if (graceSub?.kind === "submenu") {
        expect(graceSub.items.at(-1)).toMatchObject({
          kind: "checkbox",
          id: "tray:grace:42",
          label: "Custom 42s",
          enabled: false,
          checked: true,
        });
      }
    }

    const quitItem = menu.at(-1);
    expect(quitItem).toMatchObject({ kind: "item", id: "tray:quit", enabled: true });
    if (quitItem?.kind === "item") {
      expect(quitItem.accelerator).toBeUndefined();
    }
  });

  it("omits Cmd+Q accelerator on macOS app menu Quit item", () => {
    const appMenu = buildMacOsAppMenuModel(defaultTrayLabels());
    expect(appMenu.map((m) => (m.kind === "submenu" ? m.label : ""))).toEqual([
      "Mira",
      "Edit",
      "Window",
    ]);
    const miraSub = appMenu[0];
    if (miraSub?.kind === "submenu") {
      const quit = miraSub.items.find((i) => i.kind === "item" && i.id === "app_menu:quit");
      expect(quit).toMatchObject({ kind: "item", id: "app_menu:quit", enabled: true });
      if (quit?.kind === "item") {
        expect(quit.accelerator).toBeUndefined();
      }
    }
  });

  it("resolves tray and app menu actions identically to Rust", () => {
    expect(resolveMenuAction("tray:session:abc")).toEqual({
      type: "emit-focus",
      payload: { kind: "select-session", sessionId: "abc" },
    });
    expect(resolveMenuAction("tray:grace:300")).toEqual({
      type: "emit-background",
      payload: { kind: "set-power-grace", graceSeconds: 300 },
    });
    expect(resolveMenuAction("tray:grace:bad")).toEqual({ type: "ignore" });
    expect(resolveMenuAction("tray:show")).toEqual({ type: "show" });
    expect(resolveMenuAction("app_menu:close_window")).toEqual({ type: "close-window" });
    expect(resolveMenuAction("app_menu:quit")).toEqual({ type: "quit" });
    expect(resolveMenuAction("tray:toggle_unattended")).toEqual({
      type: "emit-background",
      payload: { kind: "toggle-unattended" },
    });
  });

  it("renders a 44x44 monochrome macOS template icon with non-empty alpha", () => {
    const { size, buffer } = buildMacOsTemplateIconBitmap();
    expect(size).toBe(44);
    expect(buffer.length).toBe(44 * 44 * 4);
    let opaquePixels = 0;
    for (let i = 3; i < buffer.length; i += 4) {
      if ((buffer[i] ?? 0) > 0) opaquePixels += 1;
    }
    expect(opaquePixels).toBeGreaterThan(50);
  });
});

describe("single-instance: lock, forwarding, isolation, replace, and token check", () => {
  it("secondary_instance_is_blocked_and_forwards_activation_to_primary", async () => {
    const runDir = makeTempDir("mira-si-fwd-");
    try {
      const primaryOutcome = await acquireInDir(runDir, parseLaunchArgs([]));
      expect(primaryOutcome.kind).toBe("primary");
      if (primaryOutcome.kind !== "primary") return;

      const received: unknown[] = [];
      primaryOutcome.guard.setOnActivate((req) => {
        received.push(req);
      });

      const secondaryOutcome = await acquireInDir(runDir, parseLaunchArgs(["mira://session/abc"]));
      expect(secondaryOutcome).toEqual({ kind: "secondary", notified: true });
      expect(received).toEqual([{ deepLinks: ["mira://session/abc"], focus: true }]);

      await primaryOutcome.guard.release();
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("distinct_mira_homes_can_run_concurrently", async () => {
    const prodDir = makeTempDir("mira-si-prod-");
    const devDir = makeTempDir("mira-si-dev-");
    try {
      const prod = await acquireInDir(prodDir, parseLaunchArgs([]));
      const dev = await acquireInDir(devDir, parseLaunchArgs([]));
      expect(prod.kind).toBe("primary");
      expect(dev.kind).toBe("primary");
      if (prod.kind === "primary") await prod.guard.release();
      if (dev.kind === "primary") await dev.guard.release();
    } finally {
      fs.rmSync(prodDir, { recursive: true, force: true });
      fs.rmSync(devDir, { recursive: true, force: true });
    }
  });

  it("release_allows_replacement_instance_to_take_over", async () => {
    const runDir = makeTempDir("mira-si-rep-");
    try {
      const primary = await acquireInDir(runDir, parseLaunchArgs([]));
      expect(primary.kind).toBe("primary");
      if (primary.kind !== "primary") return;

      const replacerPromise = acquireInDir(runDir, parseLaunchArgs([REPLACE_INSTANCE_ARG]));
      await new Promise((r) => setTimeout(r, 120));
      await primary.guard.release();

      const replacer = await replacerPromise;
      expect(replacer.kind).toBe("primary");
      if (replacer.kind === "primary") await replacer.guard.release();
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("rejects_activation_with_wrong_token", async () => {
    const runDir = makeTempDir("mira-si-tok-");
    try {
      const primary = await acquireInDir(runDir, parseLaunchArgs([]));
      expect(primary.kind).toBe("primary");
      if (primary.kind !== "primary") return;

      const received: unknown[] = [];
      primary.guard.setOnActivate((req) => {
        received.push(req);
      });

      const info = readInstanceFile(path.join(runDir, "desktop.json"));
      expect(info).not.toBeNull();
      const accepted = await sendActivationOnce(
        { ...info!, token: "forged-token" },
        { deepLinks: ["mira://session/evil"], focus: true },
      );
      expect(accepted).toBe(false);
      expect(received).toEqual([]);

      await primary.guard.release();
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync("/usr/bin/perl"))(
    "enforces real OS flock mutual exclusion compatible with Tauri",
    async () => {
      const runDir = makeTempDir("mira-si-flock-");
      const lockPath = path.join(runDir, "desktop.lock");
      try {
        // 1) Electron primary holds real kernel flock; an external flock(LOCK_EX|LOCK_NB) must fail.
        const primary = await acquireInDir(runDir, parseLaunchArgs([]));
        expect(primary.kind).toBe("primary");
        if (primary.kind !== "primary") return;
        expect(primary.flockActive).toBe(true);

        const externalProbe = await new Promise<number | null>((resolve) => {
          const child = spawn(
            "/usr/bin/perl",
            [
              "-e",
              'use Fcntl qw(:flock); open(my $fh, "+>>", $ARGV[0]) or exit 2; exit(flock($fh, LOCK_EX | LOCK_NB) ? 0 : 1);',
              lockPath,
            ],
            { stdio: "ignore" },
          );
          child.once("exit", (code) => resolve(code));
        });
        expect(externalProbe).toBe(1);

        await primary.guard.release();

        // 2) An external flock holder (simulating Tauri) blocks Electron from becoming primary.
        const holder = spawn(
          "/usr/bin/perl",
          [
            "-e",
            'use Fcntl qw(:flock); $|=1; open(my $fh, "+>>", $ARGV[0]) or exit 2; flock($fh, LOCK_EX | LOCK_NB) or exit 1; print "HELD\\n"; my $b; sysread(STDIN, $b, 1);',
            lockPath,
          ],
          { stdio: ["pipe", "pipe", "ignore"] },
        );
        try {
          await new Promise<void>((resolve, reject) => {
            let out = "";
            holder.stdout?.on("data", (d: Buffer) => {
              out += d.toString("utf8");
              if (out.includes("HELD\n")) resolve();
            });
            holder.once("exit", (c) => reject(new Error(`holder exited early: ${String(c)}`)));
          });

          const blocked = await acquireInDir(runDir, parseLaunchArgs([]));
          expect(blocked).toEqual({ kind: "secondary", notified: false });
        } finally {
          holder.stdin?.end();
          await new Promise<void>((resolve) => holder.once("exit", () => resolve()));
        }
      } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
      }
    },
  );

  it("memoizes concurrent release() calls until teardown completes", async () => {
    const runDir = makeTempDir("mira-si-rel-");
    try {
      const primary = await acquireInDir(runDir, parseLaunchArgs([]));
      expect(primary.kind).toBe("primary");
      if (primary.kind !== "primary") return;

      const p1 = primary.guard.release();
      const p2 = primary.guard.release();
      expect(p1).toBe(p2);
      await Promise.all([p1, p2]);
      expect(fs.existsSync(path.join(runDir, "desktop.json"))).toBe(false);
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("packaged protocol resolution, CSP parity, and legacy window-state migration", () => {
  it("matches tauri.conf.json CSP exactly", () => {
    const tauriConfPath = path.resolve(import.meta.dirname, "../../src-tauri/tauri.conf.json");
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8")) as {
      app: { security: { csp: string } };
    };
    expect(PACKAGED_CSP).toBe(tauriConf.app.security.csp);
  });

  it("resolves packaged assets strictly inside dist root and blocks traversal/symlinks", () => {
    const root = makeTempDir("mira-proto-");
    const outside = makeTempDir("mira-proto-out-");
    try {
      const realRoot = fs.realpathSync(root);
      fs.writeFileSync(path.join(realRoot, "index.html"), "<html></html>");
      fs.mkdirSync(path.join(realRoot, "assets"), { recursive: true });
      fs.writeFileSync(path.join(realRoot, "assets", "app.js"), "console.log(1)");
      fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(realRoot, "escape.txt"));

      expect(resolvePackagedAssetPath("mira-app://localhost/", PACKAGED_HOST, realRoot)).toEqual({
        ok: true,
        filePath: path.join(realRoot, "index.html"),
        ext: ".html",
      });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/assets/app.js", PACKAGED_HOST, realRoot),
      ).toEqual({
        ok: true,
        filePath: path.join(realRoot, "assets", "app.js"),
        ext: ".js",
      });
      // Extensionless SPA route falls back to index.html; missing .js returns 404.
      expect(
        resolvePackagedAssetPath("mira-app://localhost/sessions/abc", PACKAGED_HOST, realRoot),
      ).toEqual({
        ok: true,
        filePath: path.join(realRoot, "index.html"),
        ext: ".html",
      });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/missing.js", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 404 });
      // Security rejections.
      expect(
        resolvePackagedAssetPath("mira-app://evil.example/index.html", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 403 });
      expect(
        resolvePackagedAssetPath("mira-app://localhost:9999/index.html", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 403 });
      expect(
        resolvePackagedAssetPath("http://localhost/index.html", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 403 });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/%2e%2e/etc/passwd", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 403 });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/..%5c..%5cetc/passwd", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 403 });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/index.html%00.js", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 400 });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/%E0%A4%A", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 400 });
      expect(
        resolvePackagedAssetPath("mira-app://localhost/escape.txt", PACKAGED_HOST, realRoot),
      ).toMatchObject({ ok: false, status: 403 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("resolves legacy Tauri window-state paths and migrates once without modifying source", () => {
    expect(
      resolveLegacyWindowStatePath(PROD_APP_ID, {
        platform: "darwin",
        homeDir: "/Users/alice",
        appDataDir: "/Users/alice/Library/Application Support",
      }),
    ).toBe("/Users/alice/Library/Application Support/dev.mira.desktop/window-state.json");
    expect(
      resolveLegacyWindowStatePath(PROD_APP_ID, {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      }),
    ).toBe(
      path.win32.join("C:\\Users\\alice\\AppData\\Roaming", PROD_APP_ID, "window-state.json"),
    );
    expect(
      resolveLegacyWindowStatePath(PROD_APP_ID, {
        platform: "linux",
        homeDir: "/home/alice",
        env: {},
      }),
    ).toBe("/home/alice/.local/share/dev.mira.desktop/window-state.json");

    const dir = makeTempDir("mira-win-migrate-");
    try {
      const legacyPath = path.join(dir, "legacy", "window-state.json");
      const targetPath = path.join(dir, "electron", "window-state.json");
      const legacyState = { width: 1500, height: 900, x: 40, y: 50, maximized: false };
      writeWindowStateToPath(legacyPath, legacyState);
      const originalRaw = fs.readFileSync(legacyPath, "utf8");

      expect(migrateLegacyWindowStateIfNeeded(targetPath, legacyPath)).toBe(true);
      expect(loadWindowStateFromPath(targetPath)).toEqual(legacyState);
      expect(fs.readFileSync(legacyPath, "utf8")).toBe(originalRaw);

      // Does not overwrite existing target state.
      writeWindowStateToPath(targetPath, { width: 1000, height: 700, maximized: true });
      expect(migrateLegacyWindowStateIfNeeded(targetPath, legacyPath)).toBe(false);
      expect(loadWindowStateFromPath(targetPath)).toEqual({
        width: 1000,
        height: 700,
        maximized: true,
      });

      // Same path or missing/corrupt legacy returns false.
      expect(migrateLegacyWindowStateIfNeeded(targetPath, targetPath)).toBe(false);
      expect(migrateLegacyWindowStateIfNeeded(path.join(dir, "new.json"), path.join(dir, "missing.json"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors overridden HOME for packaged macOS appData directory", () => {
    expect(
      resolvePackagedAppDataDir("/Users/real/Library/Application Support", {
        platform: "darwin",
        env: { HOME: "/tmp/isolated-home" },
        osHomeDir: "/Users/real",
      }),
    ).toBe("/tmp/isolated-home/Library/Application Support");
    expect(
      resolvePackagedAppDataDir("/Users/real/Library/Application Support", {
        platform: "darwin",
        env: { HOME: "/Users/real" },
        osHomeDir: "/Users/real",
      }),
    ).toBe("/Users/real/Library/Application Support");
    expect(
      resolvePackagedAppDataDir("/home/real/.config", {
        platform: "linux",
        env: { HOME: "/tmp/isolated-home" },
        osHomeDir: "/home/real",
      }),
    ).toBe("/home/real/.config");
  });
});
