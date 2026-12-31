import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  nativeTheme,
  Notification,
  protocol,
  screen,
  shell,
  Tray,
  type WebContents,
} from "electron";
import {
  type BrowserHostHandle,
  isTransparentOverlaySupported,
  registerBrowserHost,
} from "./browser/index.ts";
import {
  BROWSER_OVERLAY_WINDOW_NAME,
  type ClassifiedPaths,
  DEV_APP_ID,
  DEV_CORE_PORT,
  DEV_MIRA_HOME_DIR_NAME,
  DEV_ORIGIN,
  IPC_EVENT_CHANNEL,
  IPC_INVOKE_CHANNEL,
  isAllowedBrowserOverlayOpen,
  isAllowedCommand,
  isAllowedEvent,
  isAllowedShellSenderUrl,
  type NativeNotificationRequest,
  PACKAGED_HOST,
  PACKAGED_ORIGIN,
  PACKAGED_SCHEME,
  PROD_APP_ID,
  REPLACE_INSTANCE_ARG,
  type ShellEventName,
  type TrayActionPayload,
  type TrayLabels,
  type TrayPowerPayload,
  type TraySessionEntry,
  type TraySyncPayload,
} from "./contracts.ts";
import { removeEncryptedCookies } from "./cookie-store.ts";
import { CoreSupervisor } from "./core-supervisor.ts";
import {
  escapeAppleScriptString,
  extractAppLaunchArgs,
  formatBrowserPopoutTitle,
  isPlainObject,
  PACKAGED_CSP,
  parseFileUrlToPath,
  parseLaunchArgs,
  parsePlistFilePaths,
  parseThemeModeFromMiraConfigYaml,
  resolveMiraHomeDir,
  resolvePackagedAppDataDir,
  resolvePackagedAssetPath,
  resolveUserHomeDir,
  sanitizeDeepLinks,
  sanitizePopoutTabId,
  shouldStartMinimizedFromArgs,
  validateExternalUrl,
  validateRevealPath,
} from "./helpers.ts";
import { importLegacyWebState, markLegacyStateImported } from "./legacy-state.ts";
import { RendererRecoveryPolicy, rendererRecoveryText } from "./renderer-recovery.ts";
import { acquireForCurrentHome, type SingleInstanceGuard } from "./single-instance.ts";
import {
  buildMacOsAppMenuModel,
  buildMacOsTemplateIconBitmap,
  buildTrayMenuModel,
  defaultTrayLabels,
  resolveMenuAction,
  type TrayMenuItemModel,
} from "./tray-model.ts";
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  migrateLegacyWindowStateIfNeeded,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveLegacyWindowStatePath,
  WINDOW_STATE_FILE_NAME,
  WindowStateManager,
} from "./window-state.ts";

const ELECTRON_DIST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(ELECTRON_DIST_DIR, "preload.cjs");
const LAUNCHED_AT_MS = Date.now();

const IS_PACKAGED = app.isPackaged;
const DEV_URL = process.env.MIRA_ELECTRON_DEV_URL?.trim() || (IS_PACKAGED ? "" : DEV_ORIGIN);
const EXPECTED_ORIGIN = IS_PACKAGED ? PACKAGED_ORIGIN : new URL(DEV_URL || DEV_ORIGIN).origin;

const IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "avif",
  "ico",
  "tif",
  "tiff",
];

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

// Configure isolated dev environment before `app.whenReady()` so userData,
// MIRA_HOME, Core port, and app identifier stay completely separate from prod.
if (!IS_PACKAGED) {
  const userHome = resolveUserHomeDir();
  if (!process.env.MIRA_HOME?.trim() && userHome) {
    process.env.MIRA_HOME = path.join(userHome, DEV_MIRA_HOME_DIR_NAME);
  }
  if (!process.env.MIRA_CORE_PORT?.trim()) {
    process.env.MIRA_CORE_PORT = DEV_CORE_PORT;
  }
  const miraHome = resolveMiraHomeDir();
  if (
    miraHome &&
    path.basename(miraHome) === DEV_MIRA_HOME_DIR_NAME &&
    !process.env.MIRA_DEEPLINK_SCHEME?.trim()
  ) {
    process.env.MIRA_DEEPLINK_SCHEME = "mira-dev";
  }
  const userDataDir =
    process.env.MIRA_ELECTRON_USER_DATA?.trim() ||
    (miraHome ? path.join(miraHome, "electron-user-data") : "");
  if (userDataDir) {
    fs.mkdirSync(userDataDir, { recursive: true });
    app.setPath("userData", userDataDir);
  }
  app.setName("Mira Dev");
} else {
  app.setName("Mira");
  const packagedAppDataDir = resolvePackagedAppDataDir(app.getPath("appData"), {
    osHomeDir: os.userInfo().homedir,
  });
  app.setPath("appData", packagedAppDataDir);
  app.setPath("userData", path.join(packagedAppDataDir, "Mira"));
}

const APP_ID = IS_PACKAGED ? PROD_APP_ID : process.env.MIRA_ELECTRON_APP_ID?.trim() || DEV_APP_ID;
if (process.platform === "win32") {
  app.setAppUserModelId(APP_ID);
}

// Register `mira-app://` as a privileged standard secure scheme BEFORE ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: PACKAGED_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

// Runtime state
let mainWindow: BrowserWindow | null = null;
let popoutWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let singleInstanceGuard: SingleInstanceGuard | null = null;
let windowStateManager: WindowStateManager | null = null;
let coreSupervisor: CoreSupervisor | null = null;
let browserHost: BrowserHostHandle | null = null;

let explicitQuit = false;
let isExiting = false;
let cleanupFinished = false;
let keepRunning = true;
let currentActivationPolicy: "regular" | "accessory" = "regular";
let cmdQHeld = false;
let quitOnRelease = false;
let holdQuitFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let focusPulseGen = 0;

let deepLinkReady = false;
const pendingDeepLinks: string[] = [];

let traySnapshot: {
  labels: TrayLabels;
  activeItems: TraySessionEntry[];
  unattendedOn: boolean;
  power: TrayPowerPayload | null;
} = {
  labels: defaultTrayLabels(),
  activeItems: [],
  unattendedOn: false,
  power: null,
};
let lastAppMenuTriple: readonly [string, string, string] | null = null;
let lastTooltip: string | null = null;

// Keep strong references to live notifications so V8 GC does not drop click listeners.
const activeNotifications = new Set<Notification>();

const LEGACY_SEED_PATH = "/__mira_legacy_state_seed__.html";
let legacySeedActive = false;

function resolveDesktopDistDir(): string {
  const candidates: string[] = [];
  if (IS_PACKAGED) {
    // Next to the executable: Mira.app/Contents/MacOS/desktop-dist and Windows/Linux sibling dir.
    candidates.push(path.join(path.dirname(process.execPath), "desktop-dist"));
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, "desktop-dist"));
    }
  }
  const appPath = app.getAppPath();
  candidates.push(path.join(appPath, "dist"), path.resolve(ELECTRON_DIST_DIR, ".."));
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1] ?? appPath;
}

function resolveAppIconPath(): string | null {
  const candidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, "icon.png")] : []),
    path.join(resolveDesktopDistDir(), "icon.png"),
    path.resolve(ELECTRON_DIST_DIR, "..", "..", "icons", "icon.png"),
    path.resolve(ELECTRON_DIST_DIR, "..", "..", "public", "icon.png"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function applyMacOsAppIcon(): void {
  if (process.platform !== "darwin") {
    return;
  }
  const iconPath = resolveAppIconPath();
  if (!iconPath) {
    return;
  }
  const img = nativeImage.createFromPath(iconPath);
  if (!img.isEmpty()) {
    app.dock?.setIcon(img);
  }
}

function readConfiguredThemeMode(): "light" | "dark" | "system" | null {
  const miraHome = resolveMiraHomeDir();
  if (!miraHome) {
    return null;
  }
  try {
    const raw = fs.readFileSync(path.join(miraHome, "config.yml"), "utf8");
    return parseThemeModeFromMiraConfigYaml(raw);
  } catch {
    return null;
  }
}

function applyThemeMode(mode: "light" | "dark" | "system" | null): void {
  if (!mode) {
    return;
  }
  nativeTheme.themeSource = mode;
}

function buildRendererUrl(query?: string): string {
  const base = IS_PACKAGED
    ? `${PACKAGED_ORIGIN}/index.html`
    : `${DEV_URL.replace(/\/$/, "")}/index.html`;
  return query ? `${base}?${query}` : base;
}

function registerPackagedProtocol(): void {
  const distRoot = resolveDesktopDistDir();
  const realDistRoot = fs.existsSync(distRoot) ? fs.realpathSync(distRoot) : distRoot;

  protocol.handle(PACKAGED_SCHEME, async (request) => {
    if (legacySeedActive) {
      try {
        const parsed = new URL(request.url);
        if (
          parsed.username === "" &&
          parsed.password === "" &&
          parsed.hostname === PACKAGED_HOST &&
          parsed.port === "" &&
          parsed.pathname === LEGACY_SEED_PATH
        ) {
          return new Response("<!doctype html><html><body></body></html>", {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "content-security-policy": PACKAGED_CSP,
            },
          });
        }
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
    }

    const resolved = resolvePackagedAssetPath(request.url, PACKAGED_HOST, realDistRoot);
    if (!resolved.ok) {
      return new Response(resolved.message, { status: resolved.status });
    }

    const contentType = MIME_TYPES[resolved.ext] ?? "application/octet-stream";
    let data: Buffer<ArrayBuffer>;
    try {
      data = await fs.promises.readFile(resolved.filePath);
    } catch {
      return new Response("Not Found", { status: 404 });
    }
    const headers: Record<string, string> = {
      "content-type": contentType,
      "cache-control":
        resolved.ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
    };
    if (resolved.ext === ".html") {
      headers["content-security-policy"] = PACKAGED_CSP;
    }
    return new Response(data, { status: 200, headers });
  });
}

function isTrustedIpcSender(event: IpcMainInvokeEvent): boolean {
  const contents = event.sender;
  const isMain =
    mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.webContents === contents;
  const isPopout =
    popoutWindow !== null && !popoutWindow.isDestroyed() && popoutWindow.webContents === contents;
  if (!isMain && !isPopout) {
    return false;
  }
  const frame = event.senderFrame;
  if (!frame || frame !== contents.mainFrame) {
    return false;
  }
  if (!isAllowedShellSenderUrl(frame.url, EXPECTED_ORIGIN)) {
    return false;
  }
  return isAllowedShellSenderUrl(contents.getURL(), EXPECTED_ORIGIN);
}

function sendEventToWindow(
  win: BrowserWindow | null,
  event: ShellEventName,
  payload: unknown,
): void {
  if (!win || win.isDestroyed()) {
    return;
  }
  const url = win.webContents.getURL();
  if (!url || !isAllowedShellSenderUrl(url, EXPECTED_ORIGIN)) {
    return;
  }
  win.webContents.send(IPC_EVENT_CHANNEL, { event, payload });
}

function emitToAllWindows(event: ShellEventName, payload: unknown): void {
  if (!isAllowedEvent(event)) {
    return;
  }
  sendEventToWindow(mainWindow, event, payload);
  sendEventToWindow(popoutWindow, event, payload);
}

function emitTrayAction(payload: TrayActionPayload): void {
  emitToAllWindows("tray:action", payload);
}

function hideMainWindowToTray(): void {
  if (process.platform === "darwin") {
    focusPulseGen += 1;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(false);
    mainWindow.hide();
  }
  if (process.platform === "darwin") {
    currentActivationPolicy = "accessory";
    app.setActivationPolicy("accessory");
  }
}

function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (process.platform !== "darwin") {
    mainWindow.show();
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
    return;
  }

  const gen = ++focusPulseGen;
  const focusStep = (isFinal: boolean) => {
    if (focusPulseGen !== gen || !mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    if (currentActivationPolicy !== "regular") {
      currentActivationPolicy = "regular";
      app.setActivationPolicy("regular");
      applyMacOsAppIcon();
    }
    app.show();
    app.focus({ steal: true });
    mainWindow.show();
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.setAlwaysOnTop(!isFinal, "floating");
    mainWindow.focus();
    mainWindow.moveTop();
  };

  focusStep(false);
  for (const [delayMs, isFinal] of [
    [90, false],
    [220, true],
  ] as const) {
    setTimeout(() => focusStep(isFinal), delayMs);
  }
}

function requestQuit(): void {
  explicitQuit = true;
  if (holdQuitFallbackTimer !== null) {
    clearTimeout(holdQuitFallbackTimer);
    holdQuitFallbackTimer = null;
  }
  app.quit();
}

function requestHoldQuit(): void {
  if (process.platform === "darwin" && cmdQHeld) {
    if (quitOnRelease) {
      return;
    }
    quitOnRelease = true;
    // Keep the focused window as key window (transparent + click-through) instead
    // of calling `win.hide()`, so `before-input-event` keeps swallowing repeating
    // `⌘Q` and observes `Meta` keyUp immediately on release rather than waiting
    // for the 5-second fallback timer.
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        if (browserHost?.isOverlayWindow(win)) {
          win.hide();
          continue;
        }
        win.setIgnoreMouseEvents(true);
        win.setOpacity(0);
      }
    }
    if (holdQuitFallbackTimer !== null) {
      clearTimeout(holdQuitFallbackTimer);
    }
    holdQuitFallbackTimer = setTimeout(() => {
      holdQuitFallbackTimer = null;
      if (quitOnRelease) {
        requestQuit();
      }
    }, 5_000);
    return;
  }
  requestQuit();
}

function closeOrHideMainWindow(): void {
  windowStateManager?.flushNow();
  if (keepRunning) {
    hideMainWindowToTray();
  } else {
    requestQuit();
  }
}

function dispatchIncomingDeepLinks(rawUrls: Iterable<string>): void {
  const valid = sanitizeDeepLinks(rawUrls);
  if (valid.length === 0) {
    return;
  }
  showAndFocusMainWindow();
  if (!deepLinkReady) {
    pendingDeepLinks.push(...valid);
    return;
  }
  for (const uri of valid) {
    emitToAllWindows("deeplink:open", uri);
  }
}

function handleMenuItemClick(id: string): void {
  const action = resolveMenuAction(id);
  switch (action.type) {
    case "show":
      showAndFocusMainWindow();
      break;
    case "quit":
      requestQuit();
      break;
    case "close-window":
      if (popoutWindow && !popoutWindow.isDestroyed() && popoutWindow.isFocused()) {
        popoutWindow.close();
        emitToAllWindows("mira://browser-popout-state", false);
        return;
      }
      emitTrayAction({ kind: "close-window" });
      break;
    case "emit-focus":
      showAndFocusMainWindow();
      emitTrayAction(action.payload);
      break;
    case "emit-background":
      emitTrayAction(action.payload);
      break;
    case "ignore":
      break;
  }
}

function toElectronMenuTemplate(
  models: readonly TrayMenuItemModel[],
): MenuItemConstructorOptions[] {
  return models.map((item): MenuItemConstructorOptions => {
    switch (item.kind) {
      case "separator":
        return { type: "separator" };
      case "role":
        return { role: item.role };
      case "checkbox":
        return {
          id: item.id,
          label: item.label,
          type: "checkbox",
          enabled: item.enabled,
          checked: item.checked,
          click: () => handleMenuItemClick(item.id),
        };
      case "submenu":
        return {
          label: item.label,
          submenu: toElectronMenuTemplate(item.items),
        };
      case "item":
        return {
          id: item.id,
          label: item.label,
          enabled: item.enabled,
          ...(item.accelerator ? { accelerator: item.accelerator } : {}),
          click: () => handleMenuItemClick(item.id),
        };
      default: {
        const exhaustive: never = item;
        throw new Error(`Unhandled menu item model: ${String(exhaustive)}`);
      }
    }
  });
}

function buildElectronTrayMenu(): Menu {
  const models = buildTrayMenuModel(
    traySnapshot.labels,
    traySnapshot.activeItems,
    traySnapshot.unattendedOn,
    traySnapshot.power,
  );
  return Menu.buildFromTemplate(toElectronMenuTemplate(models));
}

function refreshAppMenuIfNeeded(labels: TrayLabels): void {
  if (process.platform !== "darwin") {
    return;
  }
  const triple: readonly [string, string, string] = [
    labels.settings,
    labels.quit,
    labels.closeWindow || "Close Window",
  ];
  if (
    lastAppMenuTriple &&
    lastAppMenuTriple[0] === triple[0] &&
    lastAppMenuTriple[1] === triple[1] &&
    lastAppMenuTriple[2] === triple[2]
  ) {
    return;
  }
  lastAppMenuTriple = triple;
  const menu = Menu.buildFromTemplate(toElectronMenuTemplate(buildMacOsAppMenuModel(labels)));
  Menu.setApplicationMenu(menu);
}

function setupTrayAndMenus(): void {
  const initialLabels = defaultTrayLabels();
  traySnapshot = {
    labels: initialLabels,
    activeItems: [],
    unattendedOn: false,
    power: null,
  };
  refreshAppMenuIfNeeded(initialLabels);

  let icon;
  if (process.platform === "darwin") {
    const { size, buffer } = buildMacOsTemplateIconBitmap();
    icon = nativeImage.createFromBitmap(buffer, {
      width: size,
      height: size,
      scaleFactor: 2.0,
    });
    icon.setTemplateImage(true);
  } else {
    const iconPath = resolveAppIconPath();
    icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip(initialLabels.tooltip);
  lastTooltip = initialLabels.tooltip;

  if (process.platform === "darwin") {
    tray.on("click", () => {
      tray?.popUpContextMenu(buildElectronTrayMenu());
    });
    tray.on("right-click", () => {
      tray?.popUpContextMenu(buildElectronTrayMenu());
    });
  } else {
    tray.setContextMenu(buildElectronTrayMenu());
    tray.on("click", () => {
      showAndFocusMainWindow();
    });
  }
}

function handleCmdQRelease(): void {
  if (quitOnRelease) {
    requestQuit();
  } else {
    emitToAllWindows("app:quit-key-up", null);
  }
}

/**
 * Installs `before-input-event` monitoring for `⌘Q` hold-to-quit on macOS.
 * Note: macOS AppKit / Chromium may suppress `keyUp` for letter keys while
 * `Command` remains held down; `HoldToQuitOverlay` also tracks DOM events
 * and `blur`, and we document any native-module follow-up separately.
 */
function attachHoldToQuitMonitor(win: BrowserWindow): void {
  if (process.platform !== "darwin") {
    return;
  }
  win.webContents.on("before-input-event", (event, input) => {
    const isQ = input.code === "KeyQ" || input.key.toLowerCase() === "q";
    const isMetaKey =
      input.key === "Meta" || input.key === "OS" || input.code.startsWith("Meta");
    const onlyCommand = input.meta && !input.control && !input.alt && !input.shift;

    if (input.type === "keyDown") {
      if (onlyCommand && isQ) {
        event.preventDefault();
        if (!input.isAutoRepeat && !quitOnRelease) {
          showAndFocusMainWindow();
        }
        cmdQHeld = true;
        emitToAllWindows("app:quit-key-down", { repeat: Boolean(input.isAutoRepeat) });
        return;
      }
      if (cmdQHeld) {
        cmdQHeld = false;
        handleCmdQRelease();
      }
    } else if (input.type === "keyUp") {
      if ((isQ || isMetaKey) && cmdQHeld) {
        cmdQHeld = false;
        handleCmdQRelease();
        if (isQ && input.meta) {
          event.preventDefault();
        }
      }
    }
  });

  win.on("blur", () => {
    if (quitOnRelease) {
      cmdQHeld = false;
      requestQuit();
      return;
    }
    if (cmdQHeld) {
      cmdQHeld = false;
      emitToAllWindows("app:quit-key-up", null);
    }
  });
}

function getTrustedShellOwnerWindow(contents: WebContents): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === contents) {
    return mainWindow;
  }
  if (popoutWindow && !popoutWindow.isDestroyed() && popoutWindow.webContents === contents) {
    return popoutWindow;
  }
  return null;
}

function hardenWebContentsNavigation(contents: WebContents): void {
  contents.setWindowOpenHandler((details) => {
    const owner = getTrustedShellOwnerWindow(contents);
    if (
      owner &&
      browserHost &&
      isAllowedBrowserOverlayOpen({
        url: details.url,
        frameName: details.frameName,
        senderUrl: contents.getURL(),
        referrerUrl: details.referrer?.url,
        expectedOrigin: EXPECTED_ORIGIN,
        isShellWindow: true,
        transparentSupported: isTransparentOverlaySupported(),
      })
    ) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          parent: owner,
          show: false,
          frame: false,
          transparent: true,
          hasShadow: false,
          focusable: false,
          skipTaskbar: true,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          roundedCorners: false,
          backgroundColor: "#00000000",
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webSecurity: true,
            spellcheck: false,
            backgroundThrottling: false,
          },
        },
      };
    }
    const checked = validateExternalUrl(details.url);
    if (checked.ok) {
      void shell.openExternal(checked.url);
    }
    return { action: "deny" };
  });
  contents.on("did-create-window", (child, details) => {
    const owner = getTrustedShellOwnerWindow(contents);
    if (
      !owner ||
      !browserHost ||
      details.frameName !== BROWSER_OVERLAY_WINDOW_NAME ||
      (details.url !== "about:blank" && details.url !== "")
    ) {
      if (!child.isDestroyed()) {
        child.destroy();
      }
      return;
    }
    child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    child.webContents.on("will-navigate", (ev, targetUrl) => {
      if (targetUrl !== "about:blank") {
        ev.preventDefault();
      }
    });
    if (!browserHost.attachOverlayWindow(owner, child) && !child.isDestroyed()) {
      child.destroy();
    }
  });
  contents.on("will-navigate", (event, targetUrl) => {
    if (!isAllowedShellSenderUrl(targetUrl, EXPECTED_ORIGIN)) {
      event.preventDefault();
      const checked = validateExternalUrl(targetUrl);
      if (checked.ok) {
        void shell.openExternal(checked.url);
      }
    }
  });
}

function spawnDetached(command: string, args: readonly string[]): void {
  const child = spawn(command, [...args], {
    stdio: "ignore",
    detached: false,
  });
  child.once("error", (err) => {
    console.error(`[mira:electron] Failed to spawn ${command}:`, err);
  });
}

function convertBinaryPlistToXml(buf: Buffer): Promise<string> {
  return new Promise((resolve) => {
    const child = execFile(
      "/usr/bin/plutil",
      ["-convert", "xml1", "-o", "-", "-"],
      { timeout: 1_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err || typeof stdout !== "string") {
          resolve("");
          return;
        }
        resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(buf);
  });
}

async function readClipboardFiles(): Promise<string[]> {
  if (process.platform !== "darwin") {
    return [];
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  const addIfExists = async (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    try {
      await fs.promises.access(trimmed);
      seen.add(trimmed);
      paths.push(trimmed);
    } catch {
      // Ignore missing/inaccessible paths.
    }
  };

  try {
    const items = await clipboard.read();
    for (const item of items) {
      const nsFilenamesType = item.types.find(
        (t) =>
          t === 'electron application/osclipboard;format="NSFilenamesPboardType"' ||
          t === "NSFilenamesPboardType",
      );
      if (nsFilenamesType) {
        const blob = await item.getType(nsFilenamesType);
        if (blob && typeof (blob as Blob).arrayBuffer === "function") {
          const buf = Buffer.from(await (blob as Blob).arrayBuffer());
          let xml = "";
          if (buf.subarray(0, 6).toString("ascii") === "bplist") {
            xml = await convertBinaryPlistToXml(buf);
          } else {
            xml = buf.toString("utf8");
          }
          if (xml) {
            for (const p of parsePlistFilePaths(xml)) {
              await addIfExists(p);
            }
          }
        }
      }
    }

    if (paths.length === 0) {
      for (const item of items) {
        for (const t of item.types) {
          if (
            t === 'electron application/osclipboard;format="public.file-url"' ||
            t === "public.file-url" ||
            t === "text/uri-list"
          ) {
            const blob = await item.getType(t);
            if (blob && typeof (blob as Blob).text === "function") {
              const text = await (blob as Blob).text();
              for (const line of text.split(/\r?\n/)) {
                if (!line.trim() || line.trim().startsWith("#")) continue;
                const parsed = parseFileUrlToPath(line);
                if (parsed) {
                  await addIfExists(parsed);
                }
              }
            }
          }
        }
      }
    }
  } catch {
    // Ignore unsupported pasteboard format.
  }

  return paths;
}

function sendNativeNotification(req: NativeNotificationRequest): boolean {
  const title = typeof req.title === "string" ? req.title.trim() : "";
  const body = typeof req.body === "string" ? req.body.trim() : "";
  if (title.length === 0 && body.length === 0) {
    return false;
  }
  const effectiveTitle = title.length > 0 ? title : "Mira";
  const subtitle =
    typeof req.subtitle === "string" && req.subtitle.trim().length > 0
      ? req.subtitle.trim()
      : undefined;
  const threadId =
    typeof req.threadId === "string" && req.threadId.trim().length > 0
      ? req.threadId.trim()
      : undefined;
  const sessionId =
    typeof req.sessionId === "string" && req.sessionId.trim().length > 0
      ? req.sessionId.trim()
      : null;

  if (Notification.isSupported()) {
    const isMac = process.platform === "darwin";
    const effectiveBody = !isMac && subtitle ? (body ? `${subtitle}\n${body}` : subtitle) : body;
    const notif = new Notification({
      title: effectiveTitle,
      ...(isMac && subtitle ? { subtitle } : {}),
      ...(threadId && (isMac || process.platform === "win32") ? { groupId: threadId } : {}),
      body: effectiveBody,
      silent: !req.sound,
    });
    activeNotifications.add(notif);
    notif.once("click", () => {
      showAndFocusMainWindow();
      if (sessionId) {
        emitToAllWindows("notification:clicked", sessionId);
      }
    });
    notif.once("close", () => {
      activeNotifications.delete(notif);
    });
    // Cap retained references defensively.
    if (activeNotifications.size > 128) {
      const oldest = activeNotifications.values().next().value;
      if (oldest) {
        activeNotifications.delete(oldest);
      }
    }
    notif.show();
    return true;
  }

  if (!req.allowFallback) {
    return false;
  }

  if (process.platform === "darwin") {
    const escapedTitle = escapeAppleScriptString(effectiveTitle);
    const escapedBody = escapeAppleScriptString(body);
    const subtitleClause = subtitle ? ` subtitle "${escapeAppleScriptString(subtitle)}"` : "";
    const soundClause = req.sound ? ' sound name "default"' : "";
    const script = `display notification "${escapedBody}" with title "${escapedTitle}"${subtitleClause}${soundClause}`;
    spawnDetached("/usr/bin/osascript", ["-e", script]);
    return true;
  }
  if (process.platform !== "win32") {
    const combinedBody = subtitle ? (body ? `${subtitle}\n${body}` : subtitle) : body;
    spawnDetached("notify-send", [effectiveTitle, combinedBody]);
    return true;
  }
  return false;
}

async function classifyDroppedPaths(rawPaths: readonly string[]): Promise<ClassifiedPaths> {
  const directories: string[] = [];
  const files: string[] = [];
  for (const raw of rawPaths) {
    if (typeof raw !== "string") continue;
    try {
      const st = await fs.promises.stat(raw);
      if (st.isDirectory()) {
        directories.push(raw);
      } else if (st.isFile()) {
        files.push(raw);
      }
    } catch {
      // Ignore missing/inaccessible paths.
    }
  }
  return { directories, files };
}

async function filterDirectories(rawPaths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const raw of rawPaths) {
    if (typeof raw !== "string") continue;
    try {
      if ((await fs.promises.stat(raw)).isDirectory()) {
        out.push(raw);
      }
    } catch {
      // Ignore missing/inaccessible paths.
    }
  }
  return out;
}

function attachRendererRecovery(win: BrowserWindow): void {
  const policy = new RendererRecoveryPolicy();
  const reload = () => {
    if (!isExiting && !win.isDestroyed()) win.webContents.reload();
  };
  win.webContents.on("render-process-gone", (_event, details) => {
    if (isExiting || win.isDestroyed()) return;
    const action = policy.next(details.reason);
    console.error(
      `[mira:electron] renderer gone reason=${details.reason} exitCode=${details.exitCode} action=${action}`,
    );
    if (action === "ignore") return;
    if (action === "reload") {
      // Let the other listeners release the dead renderer's views first.
      setImmediate(reload);
      return;
    }
    const text = rendererRecoveryText(app.getLocale());
    void dialog
      .showMessageBox({
        type: "error",
        message: text.message,
        detail: text.detail,
        buttons: [text.reload, text.close],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        policy.reset();
        if (response === 0) reload();
        else if (!win.isDestroyed()) win.close();
      });
  });
}

function openBrowserPopoutWindow(tabId?: string | null, title?: string | null): boolean {
  const winTitle = formatBrowserPopoutTitle(title);
  const cleanTabId = typeof tabId === "string" ? sanitizePopoutTabId(tabId) : "";

  if (popoutWindow && !popoutWindow.isDestroyed()) {
    popoutWindow.setTitle(winTitle);
    popoutWindow.show();
    if (popoutWindow.isMinimized()) {
      popoutWindow.restore();
    }
    popoutWindow.focus();
    if (cleanTabId) {
      emitToAllWindows("mira://browser-popout-select-tab", cleanTabId);
    }
    emitToAllWindows("mira://browser-popout-state", true);
    return true;
  }

  const query = cleanTabId
    ? `popout=browser&tabId=${encodeURIComponent(cleanTabId)}`
    : "popout=browser";

  const win = new BrowserWindow({
    title: winTitle,
    width: 1200,
    height: 820,
    minWidth: 480,
    minHeight: 380,
    resizable: true,
    frame: true,
    show: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  popoutWindow = win;
  hardenWebContentsNavigation(win.webContents);
  attachRendererRecovery(win);
  attachHoldToQuitMonitor(win);

  win.on("closed", () => {
    if (popoutWindow === win) {
      popoutWindow = null;
    }
    emitToAllWindows("mira://browser-popout-state", false);
  });

  void win.loadURL(buildRendererUrl(query));
  emitToAllWindows("mira://browser-popout-state", true);
  return true;
}

function closeBrowserPopoutWindow(): boolean {
  if (popoutWindow && !popoutWindow.isDestroyed()) {
    popoutWindow.close();
  }
  emitToAllWindows("mira://browser-popout-state", false);
  showAndFocusMainWindow();
  return false;
}

async function reopenApp(): Promise<void> {
  const startHidden =
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    !mainWindow.isVisible() &&
    !mainWindow.isMinimized();

  if (process.platform !== "win32") {
    const exe = process.execPath;
    const bundleMatch = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/i.exec(exe);
    const isBundle = process.platform === "darwin" && IS_PACKAGED && bundleMatch?.[1] !== undefined;
    const target = isBundle ? bundleMatch![1]! : exe;
    const forwardArgs: string[] = [];
    if (!IS_PACKAGED) {
      forwardArgs.push(path.join(ELECTRON_DIST_DIR, "main.js"));
    }
    forwardArgs.push(REPLACE_INSTANCE_ARG);
    if (startHidden) {
      forwardArgs.push("--minimized");
    }

    const script = isBundle
      ? 'pid="$1"; target="$2"; shift 2; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; exec /usr/bin/open -n "$target" --args "$@"'
      : 'pid="$1"; target="$2"; shift 2; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; exec "$target" "$@"';

    const child = spawn(
      "/bin/sh",
      ["-c", script, "mira-reopen", String(process.pid), target, ...forwardArgs],
      {
        stdio: "ignore",
        detached: true,
      },
    );
    child.unref();
  } else {
    await singleInstanceGuard?.release();
    const args: string[] = [];
    if (!IS_PACKAGED) {
      args.push(path.join(ELECTRON_DIST_DIR, "main.js"));
    }
    args.push(REPLACE_INSTANCE_ARG);
    if (startHidden) {
      args.push("--minimized");
    }
    const child = spawn(process.execPath, args, {
      stdio: "ignore",
      detached: true,
    });
    child.unref();
  }

  requestQuit();
}

function isExistingDirectory(candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return false;
  }
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function getParentWindowForEvent(event: IpcMainInvokeEvent): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(event.sender) ?? mainWindow ?? undefined;
}

function ensureStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === "string");
}

function registerIpcHandlers(): void {
  ipcMain.handle(
    IPC_INVOKE_CHANNEL,
    async (event: IpcMainInvokeEvent, command: unknown, rawArgs?: unknown): Promise<unknown> => {
      if (!isTrustedIpcSender(event)) {
        throw new Error("Unauthorized IPC sender");
      }
      if (!isAllowedCommand(command)) {
        throw new Error(`Disallowed shell command: ${String(command)}`);
      }
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        throw new Error("Invalid command arguments");
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;

      switch (command) {
        case "get_core_info":
          return (
            (await coreSupervisor?.getCoreInfo()) ?? {
              ws_url: null,
              token: null,
              startup_ms: null,
            }
          );

        case "pick_project_folder": {
          const parent = getParentWindowForEvent(event);
          const result = parent
            ? await dialog.showOpenDialog(parent, { properties: ["openDirectory"] })
            : await dialog.showOpenDialog({ properties: ["openDirectory"] });
          return result.canceled ? null : (result.filePaths[0] ?? null);
        }

        case "pick_files": {
          const parent = getParentWindowForEvent(event);
          const directory = isExistingDirectory(args.directory) ? args.directory : undefined;
          const opts = {
            properties: ["openFile", "multiSelections"] as ("openFile" | "multiSelections")[],
            ...(directory ? { defaultPath: directory } : {}),
          };
          const result = parent
            ? await dialog.showOpenDialog(parent, opts)
            : await dialog.showOpenDialog(opts);
          return result.canceled ? [] : result.filePaths;
        }

        case "pick_images": {
          const parent = getParentWindowForEvent(event);
          const directory = isExistingDirectory(args.directory) ? args.directory : undefined;
          const opts = {
            properties: ["openFile", "multiSelections"] as ("openFile" | "multiSelections")[],
            filters: [{ name: "Images", extensions: IMAGE_EXTENSIONS }],
            ...(directory ? { defaultPath: directory } : {}),
          };
          const result = parent
            ? await dialog.showOpenDialog(parent, opts)
            : await dialog.showOpenDialog(opts);
          return result.canceled ? [] : result.filePaths;
        }

        case "read_clipboard_files":
          return await readClipboardFiles();

        case "classify_dropped_paths":
          return await classifyDroppedPaths(ensureStringArray(args.paths));

        case "filter_directories":
          return await filterDirectories(ensureStringArray(args.paths));

        case "reveal_path": {
          const rawPath = typeof args.path === "string" ? args.path : "";
          const check = validateRevealPath(rawPath);
          if (!check.ok) {
            throw new Error(check.error);
          }
          if (process.platform === "darwin") {
            spawnDetached("open", ["-R", check.path]);
          } else if (process.platform === "win32") {
            spawnDetached("explorer", [`/select,${check.path}`]);
          } else {
            spawnDetached("xdg-open", [check.path]);
          }
          return undefined;
        }

        case "open_external_url": {
          const rawUrl = typeof args.url === "string" ? args.url : "";
          const check = validateExternalUrl(rawUrl);
          if (!check.ok) {
            throw new Error(check.error);
          }
          await shell.openExternal(check.url);
          return undefined;
        }

        case "send_native_notification": {
          if (!isPlainObject(args.req)) {
            return false;
          }
          return sendNativeNotification(args.req as unknown as NativeNotificationRequest);
        }

        case "focus_main_window":
          showAndFocusMainWindow();
          return undefined;

        case "is_window_focused": {
          const win = BrowserWindow.fromWebContents(event.sender);
          return win !== null && !win.isDestroyed() && win.isFocused() && win.isVisible();
        }

        case "get_display_refresh_rate_hz": {
          const win = BrowserWindow.fromWebContents(event.sender);
          if (!win || win.isDestroyed()) {
            return null;
          }
          const display = screen.getDisplayMatching(win.getBounds());
          const freq = display.displayFrequency;
          return Number.isFinite(freq) && freq > 0 && freq <= 480 ? Math.round(freq) : null;
        }

        case "open_browser_popout_window": {
          const tabId = typeof args.tabId === "string" ? args.tabId : null;
          const title = typeof args.title === "string" ? args.title : null;
          return openBrowserPopoutWindow(tabId, title);
        }

        case "close_browser_popout_window":
          return closeBrowserPopoutWindow();

        case "set_browser_popout_title": {
          const title = typeof args.title === "string" ? args.title : null;
          if (popoutWindow && !popoutWindow.isDestroyed()) {
            popoutWindow.setTitle(formatBrowserPopoutTitle(title));
          }
          return undefined;
        }

        case "is_browser_popout_open":
          return popoutWindow !== null && !popoutWindow.isDestroyed();

        case "forward_browser_screenshot_to_main": {
          const trimmed = typeof args.path === "string" ? args.path.trim() : "";
          if (trimmed.length > 0) {
            emitToAllWindows("mira://browser-attach-screenshot", trimmed);
            showAndFocusMainWindow();
          }
          return undefined;
        }

        case "reopen_app":
          await reopenApp();
          return undefined;

        case "set_window_theme": {
          const rawTheme = typeof args.theme === "string" ? args.theme.trim().toLowerCase() : "";
          if (rawTheme === "light" || rawTheme === "dark" || rawTheme === "system") {
            applyThemeMode(rawTheme);
          }
          return undefined;
        }

        case "take_pending_deep_links": {
          deepLinkReady = true;
          return pendingDeepLinks.splice(0, pendingDeepLinks.length);
        }

        case "sync_tray_state": {
          if (!isPlainObject(args.payload)) {
            throw new Error("Invalid tray sync payload");
          }
          const payload = args.payload as unknown as TraySyncPayload;
          if (typeof payload.keepRunning === "boolean") {
            keepRunning = payload.keepRunning;
          } else if (payload.power && typeof payload.power.keepRunning === "boolean") {
            keepRunning = payload.power.keepRunning;
          }
          traySnapshot = {
            labels: payload.labels,
            activeItems: Array.isArray(payload.activeItems) ? [...payload.activeItems] : [],
            unattendedOn: Boolean(payload.unattendedOn),
            power: payload.power ?? null,
          };
          if (tray) {
            if (process.platform !== "darwin") {
              tray.setContextMenu(buildElectronTrayMenu());
            }
            if (lastTooltip !== payload.labels.tooltip) {
              lastTooltip = payload.labels.tooltip;
              tray.setToolTip(payload.labels.tooltip);
            }
          }
          refreshAppMenuIfNeeded(payload.labels);
          return undefined;
        }

        case "set_keep_running":
          if (typeof args.keepRunning === "boolean") {
            keepRunning = args.keepRunning;
          }
          return undefined;

        case "close_main_window":
          closeOrHideMainWindow();
          return undefined;

        case "quit_app":
          requestQuit();
          return undefined;

        case "hold_quit_app":
          requestHoldQuit();
          return undefined;
      }
    },
  );
}

async function seedLegacyWebStateBeforeLoad(
  win: BrowserWindow,
  legacyEntries: Record<string, string>,
  userDataDir: string,
): Promise<void> {
  const entries = Object.entries(legacyEntries);
  if (entries.length === 0) {
    try {
      await markLegacyStateImported(userDataDir);
    } catch (err) {
      console.warn("[mira:electron] Failed to mark legacy localStorage state imported:", err);
    }
    return;
  }

  legacySeedActive = true;
  try {
    await win.loadURL(`${PACKAGED_ORIGIN}${LEGACY_SEED_PATH}`);
    if (win.isDestroyed()) {
      return;
    }
    const script = `(() => {
      const entries = ${JSON.stringify(entries)};
      for (const [k, v] of entries) {
        if (localStorage.getItem(k) === null) {
          localStorage.setItem(k, v);
        }
      }
      return true;
    })()`;
    const ok = await win.webContents.executeJavaScript(script, false);
    if (ok === true) {
      await markLegacyStateImported(userDataDir);
      console.info(`[mira:electron] imported ${entries.length} legacy localStorage entries`);
    }
  } catch (err) {
    console.warn("[mira:electron] Failed to import legacy localStorage state:", err);
  } finally {
    legacySeedActive = false;
  }
}

async function createMainWindow(
  startMinimized: boolean,
  legacyEntries: Record<string, string> | null = null,
): Promise<BrowserWindow> {
  const userDataDir = app.getPath("userData");
  const statePath = path.join(userDataDir, WINDOW_STATE_FILE_NAME);
  if (IS_PACKAGED) {
    const legacyStatePath = resolveLegacyWindowStatePath(PROD_APP_ID, {
      homeDir: resolveUserHomeDir() ?? "",
      appDataDir: app.getPath("appData"),
    });
    if (migrateLegacyWindowStateIfNeeded(statePath, legacyStatePath)) {
      console.info(`[mira:electron] migrated legacy window state from ${legacyStatePath}`);
    }
  }
  windowStateManager = new WindowStateManager(statePath, screen);
  const [initWidth, initHeight] = windowStateManager.getInitialSize();

  const win = new BrowserWindow({
    title: IS_PACKAGED ? "Mira" : "Mira Dev",
    width: initWidth || DEFAULT_WINDOW_WIDTH,
    height: initHeight || DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    resizable: true,
    show: false,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  mainWindow = win;
  hardenWebContentsNavigation(win.webContents);
  attachRendererRecovery(win);
  attachHoldToQuitMonitor(win);

  win.on("resize", () => windowStateManager?.onResized(win));
  win.on("maximize", () => windowStateManager?.onResized(win));
  win.on("unmaximize", () => windowStateManager?.onResized(win));
  win.on("move", () => windowStateManager?.onMoved(win));

  win.on("close", (event) => {
    if (!explicitQuit && !isExiting) {
      event.preventDefault();
      closeOrHideMainWindow();
    } else {
      windowStateManager?.flushNow();
    }
  });

  win.on("closed", () => {
    windowStateManager?.flushNow();
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  windowStateManager.restoreMainWindow(win, false);
  if (IS_PACKAGED && legacyEntries !== null) {
    await seedLegacyWebStateBeforeLoad(win, legacyEntries, userDataDir);
    if (win.isDestroyed()) {
      return win;
    }
  }

  win.webContents.on("did-finish-load", () => {
    console.info(`[mira:electron] main window loaded url=${win.webContents.getURL()}`);
  });
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl) => {
    console.error(
      `[mira:electron] main window failed to load code=${errorCode} desc=${errorDescription} url=${validatedUrl}`,
    );
  });

  void win.loadURL(buildRendererUrl());
  if (startMinimized) {
    hideMainWindowToTray();
  } else {
    win.show();
  }
  return win;
}

// Register macOS deep-link handler before `ready` so cold-start URLs are captured.
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (app.isReady()) {
    dispatchIncomingDeepLinks([url]);
  } else {
    const valid = sanitizeDeepLinks([url]);
    pendingDeepLinks.push(...valid);
  }
});

app.on("activate", () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) {
      void createMainWindow(false);
    }
    return;
  }
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
    showAndFocusMainWindow();
  }
});

app.on("window-all-closed", () => {
  // Keep running in the tray; explicit quit flows through `app.quit()`.
});

app.on("before-quit", (event) => {
  explicitQuit = true;
  if (cleanupFinished) {
    return;
  }
  event.preventDefault();
  if (isExiting) {
    return;
  }
  isExiting = true;

  void (async () => {
    windowStateManager?.flushNow();
    try {
      await browserHost?.stop();
    } catch (err) {
      console.error("[mira:electron] browser host cleanup error:", err);
    }
    tray?.destroy();
    tray = null;
    await coreSupervisor?.stop();
    await singleInstanceGuard?.release();
    cleanupFinished = true;
    app.quit();
  })();
});

app.on("will-quit", () => {
  // Unregister IPC handlers only after all renderer windows are destroyed so
  // late view hide requests during close/unmount never hit a missing handler.
  try {
    browserHost?.disposeIpc();
  } catch (err) {
    console.error("[mira:electron] browser host IPC cleanup error:", err);
  }
  browserHost = null;
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    requestQuit();
  });
}

async function bootstrap(): Promise<void> {
  const rawLaunchArgs = extractAppLaunchArgs(process.argv, IS_PACKAGED);
  const parsedArgs = parseLaunchArgs(rawLaunchArgs);
  const startupLinks = sanitizeDeepLinks(rawLaunchArgs);
  if (startupLinks.length > 0) {
    pendingDeepLinks.push(...startupLinks);
  }

  const outcome = await acquireForCurrentHome(parsedArgs);
  if (outcome?.kind === "secondary") {
    if (!outcome.notified) {
      console.error(
        "[mira:electron] Another instance is already running for this MIRA_HOME; exiting",
      );
    }
    cleanupFinished = true;
    app.exit(0);
    return;
  }
  if (outcome?.kind === "primary") {
    singleInstanceGuard = outcome.guard;
  }

  if (IS_PACKAGED && process.platform === "darwin") {
    const removed = removeEncryptedCookies(app.getPath("userData"), (file, err) => {
      console.warn(`[mira:electron] could not clean the cookie store ${file}:`, err);
    });
    if (removed > 0) {
      console.info(`[mira:electron] removed ${removed} cookies encrypted by an earlier version`);
    }
  }

  await app.whenReady();

  console.info(
    `[mira:electron] starting packaged=${String(IS_PACKAGED)} miraHome=${resolveMiraHomeDir() ?? "null"} userData=${app.getPath("userData")}`,
  );

  if (IS_PACKAGED) {
    registerPackagedProtocol();
  }

  let legacyEntries: Record<string, string> | null = null;
  if (IS_PACKAGED) {
    try {
      legacyEntries = await importLegacyWebState({
        bundleId: PROD_APP_ID,
        userDataDir: app.getPath("userData"),
        homeDir: resolveUserHomeDir() ?? "",
      });
    } catch (err) {
      console.warn("[mira:electron] importLegacyWebState failed:", err);
    }
  }

  applyMacOsAppIcon();
  applyThemeMode(readConfiguredThemeMode());
  registerIpcHandlers();
  setupTrayAndMenus();

  const startMinimized =
    pendingDeepLinks.length === 0 && shouldStartMinimizedFromArgs(rawLaunchArgs);
  await createMainWindow(startMinimized, legacyEntries);

  singleInstanceGuard?.setOnActivate((req) => {
    if (req.deepLinks.length > 0) {
      dispatchIncomingDeepLinks(req.deepLinks);
    } else if (req.focus) {
      showAndFocusMainWindow();
    }
  });

  const supervisor = new CoreSupervisor(
    {
      isPackaged: IS_PACKAGED,
      resourcesPath: process.resourcesPath,
      execDir: path.dirname(process.execPath),
      electronDistDir: ELECTRON_DIST_DIR,
      callbacks: {
        onReady: (info) => {
          console.info(
            `[mira:electron] core:ready wsUrl=${info.ws_url ?? "null"} startupMs=${String(info.startup_ms)}`,
          );
          emitToAllWindows("core:ready", info);
        },
        onCrashed: (payload) => {
          console.warn(
            `[mira:electron] core:crashed code=${String(payload.code)} retryInMs=${payload.retry_in_ms}`,
          );
          emitToAllWindows("core:crashed", payload);
        },
        onUiFocus: () => {
          showAndFocusMainWindow();
        },
      },
    },
    LAUNCHED_AT_MS,
  );
  coreSupervisor = supervisor;

  browserHost = registerBrowserHost({
    getMainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    getCoreInfo: () => supervisor.getBrowserCoreInfo(),
    onCoreReady: (cb) => supervisor.onCoreReady(cb),
  });

  supervisor.start();
}

void bootstrap().catch((err) => {
  console.error("[mira:electron] Fatal startup error:", err);
  cleanupFinished = true;
  app.exit(1);
});
