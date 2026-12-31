/** Contributes a skin: a color theme with optional artwork. */
export const UI_SKIN_CONTRIBUTION_POINT = "ui.skin";
/** Emitted when the set of available skins changes. */
export const THEME_UPDATED_TOPIC = "theme.updated";

export type BuiltinColorThemeId =
  | "graphite"
  | "mint"
  | "sage"
  | "paper"
  | "amber"
  | "nord"
  | "tokyo"
  | "catppuccin"
  | "sakura";

/** Skin IDs are namespaced (`author.name`), so they never collide with a built-in theme. */
export type SkinId = `${string}.${string}`;
export type ColorThemeId = BuiltinColorThemeId | SkinId;

const SKIN_ID_RE = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;

export function isSkinId(value: unknown): value is SkinId {
  return typeof value === "string" && value.length <= 80 && SKIN_ID_RE.test(value);
}

/**
 * Colors a skin may change. Status colors (success, warning, danger) are left out on purpose:
 * their meaning must stay the same in every skin.
 */
export const SKIN_COLOR_TOKENS = [
  "bg",
  "bg-sidebar",
  "composer-tray",
  "surface",
  "surface-raised",
  "user-bubble",
  "hover",
  "selected",
  "border",
  "border-strong",
  "fg",
  "fg-muted",
  "fg-subtle",
  "accent",
  "accent-fg",
  "send-bg",
  "send-fg",
  "accent-ring",
  "accent-soft",
  "brand",
  "brand-fg",
  "brand-soft",
  "code-bg",
  "code-inline-bg",
  "code-inline-border",
  "code-inline-fg",
  "file-link-fg",
] as const;

export type SkinColorToken = (typeof SKIN_COLOR_TOKENS)[number];
export type SkinColors = Readonly<Partial<Record<SkinColorToken, string>>>;

/** One text for every language, or one per language. */
export type SkinText = string | { readonly en?: string; readonly zh?: string };

export interface SkinBackground {
  /** Image paths inside the skin. A mode without an image shows the plain color. */
  readonly light?: string;
  readonly dark?: string;
  readonly fit?: "cover" | "contain" | "tile";
  /** How much of the background color covers the image, 0.3 to 1. Default 0.7. */
  readonly dim?: number;
}

/**
 * A state without its own animation shows `idle`, except `thinking`, `reading`, `editing` and
 * `command`, which show `running` first. `poke` and `greet` play once.
 * `error` and `done` show for a few seconds after a turn ends; a click or work interrupts them.
 */
export const SKIN_FIGURE_STATES = [
  "idle",
  "running",
  "waiting",
  "done",
  "error",
  "thinking",
  "reading",
  "editing",
  "command",
  "typing",
  "sleeping",
  "hover",
  "poke",
  "greet",
] as const;
export type SkinFigureState = (typeof SKIN_FIGURE_STATES)[number];

/** The states that mean Mira is working. */
export const SKIN_WORK_STATES = [
  "running",
  "thinking",
  "reading",
  "editing",
  "command",
] as const satisfies readonly SkinFigureState[];

/** A horizontal strip of equally wide frames. */
export interface SkinAnimation {
  readonly image: string;
  readonly frames: number;
  readonly fps: number;
  /**
   * The character goes back and forth along the top of the message box while this plays; draw a
   * side-on walk or run cycle. Only for the work states of `composer.figure`. A state that falls
   * back to `running` takes this with it.
   */
  readonly roam?: boolean;
  /**
   * Which way the character faces in the picture, "right" if not set; it is mirrored to go the
   * other way. Allowed where `roam` is.
   */
  readonly facing?: "left" | "right";
}

export interface SkinFigure {
  /** Displayed size in CSS pixels. */
  readonly width: number;
  readonly height: number;
  readonly states: { readonly idle: SkinAnimation } & Readonly<
    Partial<Record<SkinFigureState, SkinAnimation>>
  >;
}

export interface SkinSlots {
  readonly "window.background"?: SkinBackground;
  readonly "sidebar.background"?: SkinBackground;
  /** A character sitting on the top edge of the message box. */
  readonly "composer.figure"?: SkinFigure;
  /** Replaces the logo on the empty home page. */
  readonly "home.figure"?: SkinFigure;
}

export interface SkinManifest {
  readonly schema: 1;
  readonly id: SkinId;
  readonly name: SkinText;
  readonly description?: SkinText;
  readonly author?: string;
  /** The built-in theme that supplies every color the skin does not set. */
  readonly extends: BuiltinColorThemeId;
  readonly colors?: { readonly light?: SkinColors; readonly dark?: SkinColors };
  readonly slots?: SkinSlots;
}

export interface SkinContribution {
  /** Checked by Core; an invalid skin is skipped with a warning. */
  readonly manifest: unknown;
  /**
   * Why the source could not read the skin; `manifest` then only carries the ID.
   * The skin is skipped and "skin check" reports this.
   */
  readonly problem?: string;
  /** Reads an image the manifest refers to. */
  readAsset(path: string): Uint8Array | Promise<Uint8Array>;
}

export interface SkinAsset {
  readonly dataUrl: string;
}
