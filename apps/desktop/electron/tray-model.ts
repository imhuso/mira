import type {
  TrayActionPayload,
  TrayLabels,
  TrayPowerPayload,
  TraySessionEntry,
} from "./contracts.ts";

export const SESSION_ITEM_PREFIX = "tray:session:";
export const GRACE_ITEM_PREFIX = "tray:grace:";
const MAX_TRAY_SESSIONS = 6;

export type TrayMenuItemModel =
  | {
      readonly kind: "item";
      readonly id: string;
      readonly label: string;
      readonly enabled: boolean;
      readonly accelerator?: string;
    }
  | {
      readonly kind: "checkbox";
      readonly id: string;
      readonly label: string;
      readonly enabled: boolean;
      readonly checked: boolean;
    }
  | {
      readonly kind: "separator";
    }
  | {
      readonly kind: "submenu";
      readonly label: string;
      readonly items: readonly TrayMenuItemModel[];
    }
  | {
      readonly kind: "role";
      readonly role:
        | "about"
        | "services"
        | "hide"
        | "hideOthers"
        | "unhide"
        | "undo"
        | "redo"
        | "cut"
        | "copy"
        | "paste"
        | "selectAll"
        | "minimize"
        | "zoom";
    };

/**
 * Matches `tray.rs::default_tray_labels`.
 */
export function defaultTrayLabels(): TrayLabels {
  return {
    statusLine: "Mira · Ready",
    powerSubmenuLabel: null,
    powerStatusLine: null,
    allowSleep: null,
    keepRunningLabel: null,
    preventSleepLabel: null,
    graceSubmenuLabel: null,
    graceImmediate: null,
    grace2m: null,
    grace5m: null,
    grace15m: null,
    grace30m: null,
    graceCustom: null,
    unattendedLabel: "Unattended Mode",
    showWindow: "Show Mira",
    newThread: "New Thread",
    openFolder: "Open Folder…",
    commandPalette: "Command Palette…",
    settings: "Settings…",
    closeWindow: "Close Window",
    quit: "Quit Mira",
    tooltip: "Mira",
  };
}

/**
 * Matches `tray.rs::build_tray_menu` and `build_macos_tray_muda_menu`.
 */
export function buildTrayMenuModel(
  labels: TrayLabels,
  activeItems: readonly TraySessionEntry[],
  unattendedOn: boolean,
  power?: TrayPowerPayload | null,
): TrayMenuItemModel[] {
  const items: TrayMenuItemModel[] = [
    {
      kind: "item",
      id: "tray:status",
      label: labels.statusLine,
      enabled: false,
    },
  ];

  for (const entry of activeItems.slice(0, MAX_TRAY_SESSIONS)) {
    items.push({
      kind: "item",
      id: `${SESSION_ITEM_PREFIX}${entry.id}`,
      label: entry.label,
      enabled: true,
    });
  }

  if (labels.unattendedLabel) {
    items.push({ kind: "separator" });
    items.push({
      kind: "checkbox",
      id: "tray:toggle_unattended",
      label: labels.unattendedLabel,
      enabled: true,
      checked: unattendedOn,
    });
  }

  if (labels.powerStatusLine || labels.allowSleep || power) {
    items.push({ kind: "separator" });
    const powerItems: TrayMenuItemModel[] = [];

    if (labels.powerStatusLine) {
      powerItems.push({
        kind: "item",
        id: "tray:power_status",
        label: labels.powerStatusLine,
        enabled: false,
      });
    }
    if (labels.allowSleep) {
      powerItems.push({
        kind: "item",
        id: "tray:allow_sleep",
        label: labels.allowSleep,
        enabled: true,
      });
    }
    if (power) {
      if (labels.powerStatusLine || labels.allowSleep) {
        powerItems.push({ kind: "separator" });
      }
      if (labels.keepRunningLabel) {
        powerItems.push({
          kind: "checkbox",
          id: "tray:toggle_keep_running",
          label: labels.keepRunningLabel,
          enabled: true,
          checked: power.keepRunning,
        });
      }
      if (labels.preventSleepLabel) {
        powerItems.push({
          kind: "checkbox",
          id: "tray:toggle_prevent_sleep",
          label: labels.preventSleepLabel,
          enabled: power.supported,
          checked: power.supported && power.preventSleep,
        });
      }
      if (labels.graceSubmenuLabel) {
        const presets: readonly (readonly [number, string | null | undefined])[] = [
          [0, labels.graceImmediate],
          [120, labels.grace2m],
          [300, labels.grace5m],
          [900, labels.grace15m],
          [1800, labels.grace30m],
        ];
        const graceItems: TrayMenuItemModel[] = [];
        let matchedPreset = false;
        for (const [secs, text] of presets) {
          if (text) {
            const checked = power.graceSeconds === secs;
            if (checked) {
              matchedPreset = true;
            }
            graceItems.push({
              kind: "checkbox",
              id: `${GRACE_ITEM_PREFIX}${secs}`,
              label: text,
              enabled: power.supported && power.preventSleep,
              checked,
            });
          }
        }
        if (!matchedPreset && labels.graceCustom) {
          graceItems.push({
            kind: "checkbox",
            id: `${GRACE_ITEM_PREFIX}${power.graceSeconds}`,
            label: labels.graceCustom,
            enabled: false,
            checked: true,
          });
        }
        powerItems.push({ kind: "separator" });
        powerItems.push({
          kind: "submenu",
          label: labels.graceSubmenuLabel,
          items: graceItems,
        });
      }
    }

    items.push({
      kind: "submenu",
      label: labels.powerSubmenuLabel || "运行与休眠",
      items: powerItems,
    });
  }

  items.push(
    { kind: "separator" },
    {
      kind: "item",
      id: "tray:show",
      label: labels.showWindow,
      enabled: true,
    },
    {
      kind: "item",
      id: "tray:new_thread",
      label: labels.newThread,
      enabled: true,
      accelerator: "CmdOrCtrl+N",
    },
    {
      kind: "item",
      id: "tray:open_folder",
      label: labels.openFolder,
      enabled: true,
      accelerator: "CmdOrCtrl+O",
    },
    {
      kind: "item",
      id: "tray:command_palette",
      label: labels.commandPalette,
      enabled: true,
      accelerator: "CmdOrCtrl+K",
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "tray:settings",
      label: labels.settings,
      enabled: true,
      accelerator: "CmdOrCtrl+,",
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "tray:quit",
      label: labels.quit,
      enabled: true,
    },
  );

  return items;
}

/**
 * Matches `tray.rs::build_macos_app_menu`.
 * Quit omits `Cmd+Q` so keyboard `⌘Q` enters the Hold-to-Quit overlay.
 */
export function buildMacOsAppMenuModel(labels: TrayLabels): TrayMenuItemModel[] {
  return [
    {
      kind: "submenu",
      label: "Mira",
      items: [
        { kind: "role", role: "about" },
        { kind: "separator" },
        {
          kind: "item",
          id: "app_menu:settings",
          label: labels.settings,
          enabled: true,
          accelerator: "CmdOrCtrl+,",
        },
        { kind: "separator" },
        { kind: "role", role: "services" },
        { kind: "separator" },
        { kind: "role", role: "hide" },
        { kind: "role", role: "hideOthers" },
        { kind: "role", role: "unhide" },
        { kind: "separator" },
        {
          kind: "item",
          id: "app_menu:quit",
          label: labels.quit,
          enabled: true,
        },
      ],
    },
    {
      kind: "submenu",
      label: "Edit",
      items: [
        { kind: "role", role: "undo" },
        { kind: "role", role: "redo" },
        { kind: "separator" },
        { kind: "role", role: "cut" },
        { kind: "role", role: "copy" },
        { kind: "role", role: "paste" },
        { kind: "role", role: "selectAll" },
      ],
    },
    {
      kind: "submenu",
      label: "Window",
      items: [
        { kind: "role", role: "minimize" },
        { kind: "role", role: "zoom" },
        { kind: "separator" },
        {
          kind: "item",
          id: "app_menu:close_window",
          label: labels.closeWindow || "Close Window",
          enabled: true,
          accelerator: "CmdOrCtrl+W",
        },
      ],
    },
  ];
}

export type ResolvedMenuAction =
  | { readonly type: "show" }
  | { readonly type: "quit" }
  | { readonly type: "close-window" }
  | { readonly type: "emit-focus"; readonly payload: TrayActionPayload }
  | { readonly type: "emit-background"; readonly payload: TrayActionPayload }
  | { readonly type: "ignore" };

/**
 * Matches `tray.rs::handle_menu_action`.
 */
export function resolveMenuAction(id: string): ResolvedMenuAction {
  if (id.startsWith(SESSION_ITEM_PREFIX)) {
    const sessionId = id.slice(SESSION_ITEM_PREFIX.length);
    return {
      type: "emit-focus",
      payload: { kind: "select-session", sessionId },
    };
  }
  if (id.startsWith(GRACE_ITEM_PREFIX)) {
    const secsRaw = id.slice(GRACE_ITEM_PREFIX.length);
    if (/^\d+$/.test(secsRaw)) {
      const graceSeconds = Number(secsRaw);
      if (Number.isSafeInteger(graceSeconds) && graceSeconds >= 0 && graceSeconds <= 0xffffffff) {
        return {
          type: "emit-background",
          payload: { kind: "set-power-grace", graceSeconds },
        };
      }
    }
    return { type: "ignore" };
  }
  switch (id) {
    case "tray:show":
      return { type: "show" };
    case "tray:new_thread":
    case "app_menu:new_thread":
      return { type: "emit-focus", payload: { kind: "new-thread" } };
    case "tray:open_folder":
    case "app_menu:open_folder":
      return { type: "emit-focus", payload: { kind: "open-folder" } };
    case "tray:command_palette":
      return { type: "emit-focus", payload: { kind: "command-palette" } };
    case "tray:settings":
    case "app_menu:settings":
      return { type: "emit-focus", payload: { kind: "open-settings" } };
    case "app_menu:close_window":
      return { type: "close-window" };
    case "tray:allow_sleep":
      return { type: "emit-background", payload: { kind: "allow-sleep" } };
    case "tray:toggle_keep_running":
      return { type: "emit-background", payload: { kind: "toggle-keep-running" } };
    case "tray:toggle_prevent_sleep":
      return { type: "emit-background", payload: { kind: "toggle-prevent-sleep" } };
    case "tray:toggle_unattended":
      return { type: "emit-background", payload: { kind: "toggle-unattended" } };
    case "tray:quit":
    case "app_menu:quit":
      return { type: "quit" };
    default:
      return { type: "ignore" };
  }
}

/**
 * Generates the exact 44x44 (@2x Retina) monochrome template icon matching
 * `tray.rs::build_macos_template_icon` (BGRA byte order for Electron `createFromBitmap` on macOS,
 * wait: Electron `nativeImage.createFromBitmap` expects BGRA on macOS/Windows —
 * alpha channel is index 3 and RGB are all 0 for black template ink, so BGRA and RGBA are identical).
 */
export function buildMacOsTemplateIconBitmap(): {
  readonly size: number;
  readonly buffer: Buffer;
} {
  const SIZE = 44;
  const SAMPLES = 4;
  const buffer = Buffer.alloc(SIZE * SIZE * 4);

  const starCx = 0.62;
  const starCy = 0.39;
  const starR = 0.32;
  const dotCx = 0.26;
  const dotCy = 0.75;
  const dotR = 0.082;
  const arcDots: readonly (readonly [number, number, number])[] = [
    [0.285, 0.59, 0.032],
    [0.355, 0.485, 0.032],
    [0.455, 0.425, 0.032],
  ];

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const u = (x + (sx + 0.5) / SAMPLES) / SIZE;
          const v = (y + (sy + 0.5) / SAMPLES) / SIZE;

          const dx = Math.abs((u - starCx) / starR);
          const dy = Math.abs((v - starCy) / starR);
          const inStar = dx <= 1.0 && dy <= 1.0 && dx ** 0.54 + dy ** 0.54 <= 1.0;

          const ddx = u - dotCx;
          const ddy = v - dotCy;
          const inDot = ddx * ddx + ddy * ddy <= dotR * dotR;

          let inArc = false;
          for (const [ax, ay, ar] of arcDots) {
            const adx = u - ax;
            const ady = v - ay;
            if (adx * adx + ady * ady <= ar * ar) {
              inArc = true;
              break;
            }
          }

          if (inStar || inDot || inArc) {
            hits += 1;
          }
        }
      }

      const alpha = Math.floor((hits * 255 + (SAMPLES * SAMPLES) / 2) / (SAMPLES * SAMPLES));
      const idx = (y * SIZE + x) * 4;
      buffer[idx] = 0;
      buffer[idx + 1] = 0;
      buffer[idx + 2] = 0;
      buffer[idx + 3] = alpha;
    }
  }

  return { size: SIZE, buffer };
}
