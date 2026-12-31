import type { Kernel } from "@mira/kernel";
import {
  isSkinId,
  SKIN_COLOR_TOKENS,
  SKIN_FIGURE_STATES,
  THEME_UPDATED_TOPIC,
  UI_SKIN_CONTRIBUTION_POINT,
  type SkinAsset,
  type SkinContribution,
  type SkinManifest,
} from "@mira/ui-api";
import { AppError } from "./errors.ts";
import { isBuiltinColorTheme } from "./mira-config.ts";

const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const COLOR_RE =
  /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})|rgb\(\d{1,3} \d{1,3} \d{1,3}(?: \/ \d{1,3}(?:\.\d+)?%)?\))$/i;
const ASSET_PATH_RE = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*\.(?:png|webp|jpe?g)$/i;

/** Text and the color behind it. Set together, so that a skin cannot make text unreadable. */
const CONTRAST_PAIRS = [
  ["fg", "bg", 4.5],
  ["fg", "bg-sidebar", 4.5],
  ["fg", "surface-raised", 4.5],
  ["fg", "user-bubble", 4.5],
  ["fg-muted", "bg", 4.5],
  ["brand-fg", "brand", 3],
  ["send-fg", "send-bg", 3],
] as const;

type Fields = Record<string, unknown>;

function fail(message: string): never {
  throw new AppError("INVALID_SKIN", -32602, `Invalid skin: ${message}`);
}

function fields(value: unknown, at: string, allowed: readonly string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${at} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`unknown field "${key}" in ${at}`);
  }
  return value as Fields;
}

function numberIn(value: unknown, at: string, min: number, max: number, integer = false): void {
  if (
    typeof value !== "number" ||
    !(value >= min && value <= max) ||
    (integer && !Number.isInteger(value))
  ) {
    fail(`${at} must be ${integer ? "a whole number" : "a number"} from ${min} to ${max}`);
  }
}

function checkText(value: unknown, at: string): void {
  const texts =
    typeof value === "string" ? [value] : Object.values(fields(value, at, ["en", "zh"]));
  if (
    texts.length === 0 ||
    texts.some((text) => typeof text !== "string" || !text.trim() || text.length > 200)
  ) {
    fail(`${at} must be text of at most 200 characters`);
  }
}

function checkAsset(value: unknown, at: string, assets: Set<string>): void {
  if (typeof value !== "string" || !ASSET_PATH_RE.test(value)) {
    fail(`${at} must be a PNG, WebP or JPEG path inside the skin`);
  }
  assets.add(value);
}

/** Relative luminance of an opaque hex color, or null when it cannot be measured. */
function luminance(color: string): number | null {
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color)) return null;
  const hex = color.length === 4 ? color.slice(1).replace(/./g, "$&$&") : color.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function checkColors(value: unknown, at: string): void {
  const colors = fields(value, at, SKIN_COLOR_TOKENS);
  for (const [token, color] of Object.entries(colors)) {
    if (typeof color !== "string" || !COLOR_RE.test(color)) {
      fail(`${at}.${token} must look like #2f7a4f or rgb(47 122 79 / 20%)`);
    }
  }
  for (const [text, behind, minimum] of CONTRAST_PAIRS) {
    const a = colors[text];
    const b = colors[behind];
    if (a === undefined && b === undefined) continue;
    if (a === undefined || b === undefined) {
      fail(`${at} must set "${text}" and "${behind}" together`);
    }
    const la = luminance(a as string);
    const lb = luminance(b as string);
    if (la === null || lb === null) {
      fail(`${at}: "${text}" and "${behind}" must be opaque hex colors`);
    }
    const ratio = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    if (ratio < minimum) {
      fail(`${at}: "${text}" on "${behind}" has contrast ${ratio.toFixed(2)}, needs ${minimum}`);
    }
  }
}

function checkBackground(value: unknown, at: string, assets: Set<string>): void {
  const bg = fields(value, at, ["light", "dark", "fit", "dim"]);
  if (bg.light === undefined && bg.dark === undefined) fail(`${at} needs a light or dark image`);
  for (const mode of ["light", "dark"]) {
    if (bg[mode] !== undefined) checkAsset(bg[mode], `${at}.${mode}`, assets);
  }
  if (bg.fit !== undefined && !["cover", "contain", "tile"].includes(bg.fit as string)) {
    fail(`${at}.fit must be cover, contain or tile`);
  }
  if (bg.dim !== undefined) numberIn(bg.dim, `${at}.dim`, 0.3, 1);
}

function checkFigure(
  value: unknown,
  at: string,
  maxHeight: number,
  assets: Set<string>,
): void {
  const figure = fields(value, at, ["width", "height", "states"]);
  numberIn(figure.width, `${at}.width`, 16, 320);
  numberIn(figure.height, `${at}.height`, 16, maxHeight);
  const states = fields(figure.states, `${at}.states`, SKIN_FIGURE_STATES);
  if (states.idle === undefined) fail(`${at}.states needs "idle"`);
  for (const [state, raw] of Object.entries(states)) {
    const where = `${at}.states.${state}`;
    const animation = fields(raw, where, ["image", "frames", "fps"]);
    checkAsset(animation.image, `${where}.image`, assets);
    numberIn(animation.frames, `${where}.frames`, 1, 60, true);
    numberIn(animation.fps, `${where}.fps`, 1, 30);
  }
}

export interface ParsedSkin {
  readonly manifest: SkinManifest;
  /** Images the manifest refers to; nothing else can be read. */
  readonly assets: ReadonlySet<string>;
}

export function parseSkinManifest(value: unknown): ParsedSkin {
  const assets = new Set<string>();
  const m = fields(value, "the manifest", [
    "schema",
    "id",
    "name",
    "description",
    "author",
    "extends",
    "colors",
    "slots",
  ]);
  if (m.schema !== 1) fail("schema must be 1");
  if (!isSkinId(m.id)) fail('id must look like "author.name" in lowercase');
  checkText(m.name, "name");
  if (m.description !== undefined) checkText(m.description, "description");
  if (m.author !== undefined) checkText(m.author, "author");
  if (!isBuiltinColorTheme(m.extends)) fail("extends must be a built-in theme");
  if (m.colors !== undefined) {
    const colors = fields(m.colors, "colors", ["light", "dark"]);
    for (const [mode, set] of Object.entries(colors)) checkColors(set, `colors.${mode}`);
  }
  if (m.slots !== undefined) {
    const slots = fields(m.slots, "slots", [
      "window.background",
      "sidebar.background",
      "composer.figure",
      "home.figure",
    ]);
    for (const [slot, content] of Object.entries(slots)) {
      if (slot.endsWith(".background")) checkBackground(content, slot, assets);
      else checkFigure(content, slot, slot === "composer.figure" ? 96 : 240, assets);
    }
  }
  return { manifest: value as SkinManifest, assets };
}

function imageMime(bytes: Uint8Array): string | null {
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Pixel size from the file header, or null when the header cannot be read. */
function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mime = imageMime(bytes);
  if (mime === "image/png" && data.length >= 24) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (mime === "image/webp" && data.length >= 30) {
    const chunk = data.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
    }
    if (chunk === "VP8 ") {
      return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L") {
      const bits = data.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  if (mime === "image/jpeg") {
    // Walk the segments until the one that starts the frame.
    for (let at = 2; at + 9 <= data.length && data[at] === 0xff; ) {
      const marker = data[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
      }
      at += 2 + data.readUInt16BE(at + 2);
    }
  }
  return null;
}

export interface SkinProblem {
  readonly skin: string;
  readonly problem: string;
}

/** Everything wrong with the images of a skin whose manifest is valid. */
async function imageProblems(
  manifest: SkinManifest,
  contribution: SkinContribution,
): Promise<string[]> {
  const problems: string[] = [];
  const check = async (
    at: string,
    path: string,
    strip?: { frames: number; width: number; height: number },
  ) => {
    let bytes: Uint8Array;
    try {
      bytes = await contribution.readAsset(path);
    } catch {
      problems.push(`${at}: cannot read "${path}"; add the file to the skin or correct the path`);
      return;
    }
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      problems.push(`${at}: "${path}" is larger than 4 MB; make the image smaller`);
      return;
    }
    const size = imageSize(bytes);
    if (!size) {
      problems.push(`${at}: "${path}" is not a PNG, WebP or JPEG image; export it again`);
      return;
    }
    if (!strip) return;
    if (size.width % strip.frames !== 0) {
      problems.push(
        `${at}: "${path}" is ${size.width} px wide, which does not divide into ${strip.frames} frames; correct "frames" or the image width`,
      );
      return;
    }
    const frame = size.width / strip.frames;
    const ratio = frame / size.height / (strip.width / strip.height);
    if (Math.abs(ratio - 1) > 0.02) {
      problems.push(
        `${at}: each frame of "${path}" is ${frame}x${size.height} px, which would be stretched to ${strip.width}x${strip.height}; use the same proportions`,
      );
    }
  };
  for (const slot of ["window.background", "sidebar.background"] as const) {
    for (const mode of ["light", "dark"] as const) {
      const path = manifest.slots?.[slot]?.[mode];
      if (path !== undefined) await check(`${slot}.${mode}`, path);
    }
  }
  for (const slot of ["composer.figure", "home.figure"] as const) {
    const figure = manifest.slots?.[slot];
    for (const [state, { image, frames }] of Object.entries(figure?.states ?? {})) {
      const { width, height } = figure!;
      await check(`${slot}.states.${state}.image`, image, { frames, width, height });
    }
  }
  return problems;
}

interface Skin extends ParsedSkin {
  readonly pluginId: string;
  readonly contribution: SkinContribution;
}

/** Checks contributed skins and serves their images. */
export class SkinService {
  private readonly kernel: Kernel;
  private cache: ReadonlyMap<string, Skin> | undefined;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
    kernel.contributions.onChange((point) => {
      if (point !== UI_SKIN_CONTRIBUTION_POINT) return;
      this.cache = undefined;
      kernel.events.emit(THEME_UPDATED_TOPIC, { timestamp: Date.now() });
    });
  }

  list(): readonly { readonly pluginId: string; readonly manifest: SkinManifest }[] {
    return [...this.skins().values()].map(({ pluginId, manifest }) => ({ pluginId, manifest }));
  }

  /** Whether a color theme can be selected now. */
  has(id: string): boolean {
    return isBuiltinColorTheme(id) || this.skins().has(id);
  }

  /** Looks for problems in one skin, or in all of them, including those left out of the list. */
  async check(id?: string): Promise<{ checked: number; problems: SkinProblem[] }> {
    const problems: SkinProblem[] = [];
    const seen = new Set<string>();
    let checked = 0;
    for (const { owner, item } of this.kernel.contributions.getEntries<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
    )) {
      const declared = (item.manifest as { id?: unknown } | null)?.id;
      const skin = typeof declared === "string" ? declared : `a skin from "${owner}"`;
      const duplicate = seen.has(skin);
      // A skin that could not be read does not take its ID.
      if (item.problem === undefined) seen.add(skin);
      if (id !== undefined && skin !== id) continue;
      checked++;
      if (item.problem !== undefined) {
        problems.push({ skin, problem: item.problem });
        continue;
      }
      try {
        const { manifest } = parseSkinManifest(item.manifest);
        if (duplicate) fail(`"${skin}" is already provided by another skin; change the ID`);
        for (const problem of await imageProblems(manifest, item)) {
          problems.push({ skin, problem });
        }
      } catch (err) {
        problems.push({ skin, problem: (err as Error).message });
      }
    }
    if (id !== undefined && checked === 0) {
      throw new AppError(
        "SKIN_NOT_FOUND",
        -32602,
        `No skin with the ID "${id}". For your own skin, run "mira skin reload": it lists folders that could not be read`,
        { id },
      );
    }
    return { checked, problems };
  }

  async asset(id: string, path: string): Promise<SkinAsset> {
    const skin = this.skins().get(id);
    if (!skin?.assets.has(path)) {
      throw new AppError("SKIN_ASSET_NOT_FOUND", -32602, "Skin image not found", { id, path });
    }
    const bytes = await skin.contribution.readAsset(path);
    if (bytes.byteLength > MAX_ASSET_BYTES) fail(`"${path}" is larger than 4 MB`);
    const mime = imageMime(bytes);
    if (!mime) fail(`"${path}" is not a PNG, WebP or JPEG image`);
    return { dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` };
  }

  private skins(): ReadonlyMap<string, Skin> {
    if (this.cache) return this.cache;
    const skins = new Map<string, Skin>();
    for (const { owner, item } of this.kernel.contributions.getEntries<SkinContribution>(
      UI_SKIN_CONTRIBUTION_POINT,
    )) {
      try {
        if (item.problem !== undefined) fail(item.problem);
        const parsed = parseSkinManifest(item.manifest);
        const { id } = parsed.manifest;
        if (skins.has(id)) fail(`"${id}" is already provided by another plugin`);
        skins.set(id, { ...parsed, pluginId: owner, contribution: item });
      } catch (err) {
        console.warn(`[skins] Skipped a skin from "${owner}":`, (err as Error).message);
      }
    }
    this.cache = skins;
    return skins;
  }
}
