import type { Kernel } from "@mira/kernel";
import {
  isSkinId,
  SKIN_COLOR_TOKENS,
  SKIN_FIGURE_STATES,
  SKIN_WORK_STATES,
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

/** An image the manifest refers to; `strip` is set for an animation that can be measured. */
interface ImageRef {
  readonly at: string;
  readonly path: string;
  readonly strip?: { readonly frames: number; readonly width: number; readonly height: number };
}

/** What validation found. It goes on past a mistake, so that all of them are reported at once. */
interface Inspection {
  readonly problems: string[];
  readonly images: ImageRef[];
}

function fail(message: string): never {
  throw new AppError("INVALID_SKIN", -32602, `Invalid skin: ${message}`);
}

function fields(
  value: unknown,
  at: string,
  allowed: readonly string[],
  found: Inspection,
): Fields | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    found.problems.push(`${at} must be an object`);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) found.problems.push(`unknown field "${key}" in ${at}`);
  }
  return value as Fields;
}

function numberIn(
  value: unknown,
  at: string,
  found: Inspection,
  min: number,
  max: number,
  integer = false,
): number | undefined {
  if (
    typeof value !== "number" ||
    !(value >= min && value <= max) ||
    (integer && !Number.isInteger(value))
  ) {
    found.problems.push(
      `${at} must be ${integer ? "a whole number" : "a number"} from ${min} to ${max}`,
    );
    return undefined;
  }
  return value;
}

function checkText(value: unknown, at: string, found: Inspection): void {
  const object = typeof value === "string" ? { en: value } : fields(value, at, ["en", "zh"], found);
  if (!object) return;
  const texts = Object.values(object);
  if (
    texts.length === 0 ||
    texts.some((text) => typeof text !== "string" || !text.trim() || text.length > 200)
  ) {
    found.problems.push(`${at} must be text of at most 200 characters`);
  }
}

function checkAsset(
  value: unknown,
  at: string,
  found: Inspection,
  strip?: ImageRef["strip"],
): void {
  if (typeof value !== "string" || !ASSET_PATH_RE.test(value)) {
    found.problems.push(`${at} must be a PNG, WebP or JPEG path inside the skin`);
    return;
  }
  found.images.push(strip ? { at, path: value, strip } : { at, path: value });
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

function checkColors(value: unknown, at: string, found: Inspection): void {
  const colors = fields(value, at, SKIN_COLOR_TOKENS, found);
  if (!colors) return;
  const invalid = new Set<string>();
  for (const [token, color] of Object.entries(colors)) {
    if (typeof color !== "string" || !COLOR_RE.test(color)) {
      found.problems.push(`${at}.${token} must look like #2f7a4f or rgb(47 122 79 / 20%)`);
      invalid.add(token);
    }
  }
  for (const [text, behind, minimum] of CONTRAST_PAIRS) {
    const a = colors[text];
    const b = colors[behind];
    if (a === undefined && b === undefined) continue;
    if (invalid.has(text) || invalid.has(behind)) continue;
    if (a === undefined || b === undefined) {
      found.problems.push(`${at} must set "${text}" and "${behind}" together`);
      continue;
    }
    const la = luminance(a as string);
    const lb = luminance(b as string);
    if (la === null || lb === null) {
      found.problems.push(`${at}: "${text}" and "${behind}" must be opaque hex colors`);
      continue;
    }
    const ratio = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    if (ratio < minimum) {
      found.problems.push(
        `${at}: "${text}" on "${behind}" has contrast ${ratio.toFixed(2)}, needs ${minimum}`,
      );
    }
  }
}

function checkBackground(value: unknown, at: string, found: Inspection): void {
  const bg = fields(value, at, ["light", "dark", "fit", "dim"], found);
  if (!bg) return;
  if (bg.light === undefined && bg.dark === undefined) {
    found.problems.push(`${at} needs a light or dark image`);
  }
  for (const mode of ["light", "dark"]) {
    if (bg[mode] !== undefined) checkAsset(bg[mode], `${at}.${mode}`, found);
  }
  if (bg.fit !== undefined && !["cover", "contain", "tile"].includes(bg.fit as string)) {
    found.problems.push(`${at}.fit must be cover, contain or tile`);
  }
  if (bg.dim !== undefined) numberIn(bg.dim, `${at}.dim`, found, 0.3, 1);
}

function checkFigure(value: unknown, at: string, maxHeight: number, found: Inspection): void {
  const figure = fields(value, at, ["width", "height", "states"], found);
  if (!figure) return;
  const width = numberIn(figure.width, `${at}.width`, found, 16, 320);
  const height = numberIn(figure.height, `${at}.height`, found, 16, maxHeight);
  const states = fields(figure.states, `${at}.states`, SKIN_FIGURE_STATES, found);
  if (!states) return;
  if (states.idle === undefined) found.problems.push(`${at}.states needs "idle"`);
  for (const [state, raw] of Object.entries(states)) {
    const where = `${at}.states.${state}`;
    const animation = fields(raw, where, ["image", "frames", "fps", "roam", "facing"], found);
    if (!animation) continue;
    const { roam, facing } = animation;
    const canRoam =
      at === "composer.figure" && (SKIN_WORK_STATES as readonly string[]).includes(state);
    for (const key of ["roam", "facing"] as const) {
      if (!canRoam && animation[key] !== undefined) {
        found.problems.push(
          `${where}.${key} only works in composer.figure on ${SKIN_WORK_STATES.join(", ")}; remove it`,
        );
      }
    }
    if (canRoam && roam !== undefined && typeof roam !== "boolean") {
      found.problems.push(`${where}.roam must be true or false`);
    }
    if (canRoam && facing !== undefined && facing !== "left" && facing !== "right") {
      found.problems.push(`${where}.facing must be "left" or "right"`);
    }
    const frames = numberIn(animation.frames, `${where}.frames`, found, 1, 60, true);
    numberIn(animation.fps, `${where}.fps`, found, 1, 30);
    const strip = frames && width && height ? { frames, width, height } : undefined;
    checkAsset(animation.image, `${where}.image`, found, strip);
  }
}

export interface ParsedSkin {
  readonly manifest: SkinManifest;
  /** Images the manifest refers to; nothing else can be read. */
  readonly assets: ReadonlySet<string>;
}

function inspectManifest(value: unknown): Inspection {
  const found: Inspection = { problems: [], images: [] };
  const report = (message: string) => found.problems.push(message);
  const m = fields(
    value,
    "the manifest",
    ["schema", "id", "name", "description", "author", "extends", "colors", "slots"],
    found,
  );
  if (!m) return found;
  if (m.schema !== 1) report("schema must be 1");
  if (!isSkinId(m.id)) report('id must look like "author.name" in lowercase');
  checkText(m.name, "name", found);
  if (m.description !== undefined) checkText(m.description, "description", found);
  if (m.author !== undefined) checkText(m.author, "author", found);
  if (!isBuiltinColorTheme(m.extends)) report("extends must be a built-in theme");
  if (m.colors !== undefined) {
    const colors = fields(m.colors, "colors", ["light", "dark"], found);
    for (const mode of ["light", "dark"]) {
      if (colors?.[mode] !== undefined) checkColors(colors[mode], `colors.${mode}`, found);
    }
  }
  if (m.slots !== undefined) {
    const slots = fields(
      m.slots,
      "slots",
      ["window.background", "sidebar.background", "composer.figure", "home.figure"],
      found,
    );
    for (const slot of ["window.background", "sidebar.background"] as const) {
      if (slots?.[slot] !== undefined) checkBackground(slots[slot], slot, found);
    }
    for (const slot of ["composer.figure", "home.figure"] as const) {
      const maxHeight = slot === "composer.figure" ? 96 : 240;
      if (slots?.[slot] !== undefined) checkFigure(slots[slot], slot, maxHeight, found);
    }
  }
  return found;
}

export function parseSkinManifest(value: unknown): ParsedSkin {
  const { problems, images } = inspectManifest(value);
  if (problems.length > 0) fail(problems[0]!);
  return { manifest: value as SkinManifest, assets: new Set(images.map((image) => image.path)) };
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

/** Everything wrong with the images the manifest refers to. */
async function imageProblems(
  images: readonly ImageRef[],
  contribution: SkinContribution,
): Promise<string[]> {
  const problems: string[] = [];
  for (const { at, path, strip } of images) {
    let bytes: Uint8Array;
    try {
      bytes = await contribution.readAsset(path);
    } catch {
      problems.push(`${at}: cannot read "${path}"; add the file to the skin or correct the path`);
      continue;
    }
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      problems.push(`${at}: "${path}" is larger than 4 MB; make the image smaller`);
      continue;
    }
    const size = imageSize(bytes);
    if (!size) {
      problems.push(`${at}: "${path}" is not a PNG, WebP or JPEG image; export it again`);
      continue;
    }
    if (!strip) continue;
    if (size.width % strip.frames !== 0) {
      problems.push(
        `${at}: "${path}" is ${size.width} px wide, which does not divide into ${strip.frames} frames; correct "frames" or the image width`,
      );
      continue;
    }
    const frame = size.width / strip.frames;
    const ratio = frame / size.height / (strip.width / strip.height);
    if (Math.abs(ratio - 1) > 0.02) {
      problems.push(
        `${at}: each frame of "${path}" is ${frame}x${size.height} px, which would be stretched to ${strip.width}x${strip.height}; use the same proportions`,
      );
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
      const found = inspectManifest(item.manifest);
      if (duplicate) {
        found.problems.push(`"${skin}" is already provided by another skin; change the ID`);
      }
      found.problems.push(...(await imageProblems(found.images, item)));
      for (const problem of found.problems) problems.push({ skin, problem });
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
