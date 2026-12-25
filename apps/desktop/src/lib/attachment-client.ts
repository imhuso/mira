import type { UserAttachment } from "@mira/runtime-api";
import { invoke } from "@tauri-apps/api/core";
import { i18n } from "../i18n/index.ts";
import { getCoreClient } from "../store/session-store.ts";
import { BoundedCache } from "./bounded-cache.ts";
import { isTauriEnvironment } from "./core-client.ts";

export interface SavedImageAttachment {
  readonly path: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
}

export type ResolvedAttachmentKind = "image" | "file" | "directory" | "missing";

export interface ResolvedPathItem {
  readonly raw: string;
  readonly exists: boolean;
  readonly kind: ResolvedAttachmentKind;
  readonly path: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export interface ReadImageResponse {
  readonly exists: boolean;
  readonly path: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly dataUrl?: string;
}

export interface CachedImageEntry {
  readonly status: "ready" | "missing";
  readonly path: string;
  readonly src?: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?)$/i;
const MAX_PREVIEW_CACHE = 64;
/** Accreted source bytes across cached previews (decoded bitmaps can be larger). */
const MAX_PREVIEW_CACHE_BYTES = 32 * 1024 * 1024;

const previewCache = new BoundedCache<string, CachedImageEntry>({
  maxCost: MAX_PREVIEW_CACHE_BYTES,
  maxEntries: MAX_PREVIEW_CACHE,
  onEvict: (_key, entry) => releaseEntry(entry),
});
const entryRefs = new Map<CachedImageEntry, number>();
const inflightLoads = new Map<string, Promise<CachedImageEntry>>();

function cacheKey(rawPath: string, cwd?: string): string {
  const cleanPath = rawPath.trim();
  if (
    cleanPath.startsWith("/") ||
    cleanPath.startsWith("~/") ||
    cleanPath.startsWith("file://") ||
    /^[a-zA-Z]:[\\/]/.test(cleanPath)
  ) {
    return cleanPath;
  }
  return `${cwd ?? ""}::${cleanPath}`;
}

function revokeBlobUrl(src: string | undefined): void {
  if (
    src?.startsWith("blob:") &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    URL.revokeObjectURL(src);
  }
}

function releaseEntry(entry: CachedImageEntry): void {
  const remaining = (entryRefs.get(entry) ?? 1) - 1;
  if (remaining > 0) {
    entryRefs.set(entry, remaining);
    return;
  }
  entryRefs.delete(entry);
  revokeBlobUrl(entry.src);
}

function entryCost(entry: CachedImageEntry): number {
  if (typeof entry.size === "number" && entry.size > 0) return entry.size;
  return entry.src?.startsWith("blob:") ? 64 * 1024 : 0;
}

function setPreviewCache(key: string, entry: CachedImageEntry): void {
  if (previewCache.peek(key) === entry) return;
  if (previewCache.set(key, entry, entryCost(entry))) {
    entryRefs.set(entry, (entryRefs.get(entry) ?? 0) + 1);
  }
}

/**
 * Releases a composer-owned object URL immediately (attachment removed) and
 * drops any cached preview entries pointing at it so the blob is not pinned
 * for the rest of the session lifetime.
 */
export function releaseImagePreviewUrl(src: string | undefined): void {
  if (!src || !src.startsWith("blob:")) return;
  for (const key of [...previewCache.keys()]) {
    if (previewCache.peek(key)?.src === src) {
      previewCache.delete(key);
    }
  }
  revokeBlobUrl(src);
}

export function seedImagePreviewCache(
  resolvedPath: string,
  src: string,
  meta?: { readonly name?: string; readonly mimeType?: string; readonly size?: number },
): void {
  const entry: CachedImageEntry = {
    status: "ready",
    path: resolvedPath,
    src,
    ...(meta?.name ? { name: meta.name } : {}),
    ...(meta?.mimeType ? { mimeType: meta.mimeType } : {}),
    ...(meta?.size !== undefined ? { size: meta.size } : {}),
  };
  setPreviewCache(cacheKey(resolvedPath), entry);
}

/** Cache key of one version of a file, so an older version never replaces a newer one. */
function versionKey(key: string, size: number): string {
  return `${key}\0${size}`;
}

/**
 * With `expectedSize`, returns only an entry that stands for that version of the file:
 * one loaded for it, or a path entry of exactly that size.
 */
export function getCachedImageSrc(
  rawPath: string,
  cwd?: string,
  expectedSize?: number,
): CachedImageEntry | undefined {
  const key = cacheKey(rawPath, cwd);
  if (expectedSize !== undefined) {
    const versioned = previewCache.get(versionKey(key, expectedSize));
    if (versioned) return versioned;
  }
  const entry = previewCache.get(key) ?? previewCache.get(cacheKey(rawPath));
  return expectedSize === undefined || entry?.size === expectedSize ? entry : undefined;
}

function dataUrlToObjectUrl(dataUrl: string): string {
  if (
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof atob !== "function"
  ) {
    return dataUrl;
  }
  const match = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(dataUrl);
  if (!match) return dataUrl;
  try {
    const mime = match[1] || "image/png";
    const binary = atob(match[2] ?? "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  } catch {
    return dataUrl;
  }
}

/**
 * `expectedSize` reads the file again unless that version is cached. The result is kept for
 * that size even when the disk now differs, so each version is requested only once.
 */
export async function loadImageSrc(
  rawPath: string,
  cwd?: string,
  expectedSize?: number,
): Promise<CachedImageEntry> {
  const existing = getCachedImageSrc(rawPath, cwd, expectedSize);
  if (existing) {
    return existing;
  }
  if (rawPath.startsWith("data:") || rawPath.startsWith("blob:")) {
    return { status: "ready", path: rawPath, src: rawPath };
  }

  const pathKey = cacheKey(rawPath, cwd);
  const key = expectedSize === undefined ? pathKey : versionKey(pathKey, expectedSize);
  const pending = inflightLoads.get(key);
  if (pending) {
    return pending;
  }

  const req = (async (): Promise<CachedImageEntry> => {
    try {
      const scopedCwd = cwd && cwd !== "." ? cwd : undefined;
      const res = await getCoreClient().query<
        { path: string; cwd?: string },
        ReadImageResponse
      >({
        name: "attachment.read",
        params: {
          path: rawPath,
          ...(scopedCwd ? { cwd: scopedCwd } : {}),
        },
      });
      if (res?.exists && res.dataUrl) {
        const src = dataUrlToObjectUrl(res.dataUrl);
        const entry: CachedImageEntry = {
          status: "ready",
          path: res.path || rawPath,
          src,
          ...(res.name ? { name: res.name } : {}),
          ...(res.mimeType ? { mimeType: res.mimeType } : {}),
          ...(res.size !== undefined ? { size: res.size } : {}),
        };
        setPreviewCache(key, entry);
        if (expectedSize === undefined && res.path && res.path !== rawPath) {
          setPreviewCache(cacheKey(res.path), entry);
        }
        return entry;
      }
      const missing: CachedImageEntry = {
        status: "missing",
        path: res?.path || rawPath,
        ...(res?.name ? { name: res.name } : {}),
      };
      setPreviewCache(key, missing);
      return missing;
    } catch {
      return { status: "missing", path: rawPath };
    } finally {
      inflightLoads.delete(key);
    }
  })();

  inflightLoads.set(key, req);
  return req;
}

export function isLikelyImagePath(rawPath: string): boolean {
  const cleaned = stripPathDecorations(rawPath);
  if (!cleaned || /^https?:\/\//i.test(cleaned) || cleaned.startsWith("data:")) {
    return false;
  }
  return IMAGE_EXT_RE.test(cleaned);
}

function stripPathDecorations(raw: string): string {
  let s = raw.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("`") && s.endsWith("`")))
  ) {
    s = s.slice(1, -1).trim();
  }
  const mdMatch = /^!\[[^\]]*]\(([^)]+)\)$/.exec(s);
  if (mdMatch?.[1]) {
    s = mdMatch[1].trim();
  }
  if (s.startsWith("@") && s.length > 1) {
    s = s.slice(1);
  }
  if (s.startsWith("file://")) {
    const withoutScheme = s.replace(/^file:\/\/(?:localhost)?/i, "");
    try {
      s = decodeURIComponent(withoutScheme);
    } catch {
      s = withoutScheme;
    }
  }
  return s;
}

/**
 * Extracts candidate local image file paths from plain text pasted into Composer.
 * Returns `null` unless every non-empty line in `pastedText` looks like a local image
 * path (absolute, `~/`, `file://`, `@relative`, quoted, shell-escaped, or workspace-relative),
 * ensuring normal prose or remote `https://` URLs are never intercepted.
 */
export function extractPastedImagePathCandidates(
  pastedText: string,
): string[] | null {
  const trimmed = pastedText.trim();
  if (!trimmed || trimmed.length > 4096) {
    return null;
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || lines.length > 12) {
    return null;
  }

  for (const line of lines) {
    const cleaned = stripPathDecorations(line);
    if (
      !cleaned ||
      cleaned.length > 1024 ||
      /^https?:\/\//i.test(cleaned) ||
      cleaned.startsWith("data:") ||
      cleaned.startsWith("blob:")
    ) {
      return null;
    }
    if (!IMAGE_EXT_RE.test(cleaned)) {
      return null;
    }
    // Reject obvious sentences that happen to end with an image extension unless quoted/escaped/path-like.
    const unescaped = cleaned.replace(/\\ /g, "");
    const isExplicitPath =
      cleaned.startsWith("/") ||
      cleaned.startsWith("~/") ||
      cleaned.startsWith("./") ||
      cleaned.startsWith("../") ||
      line.startsWith("file://") ||
      line.startsWith("'") ||
      line.startsWith('"') ||
      line.startsWith("@") ||
      /^[a-zA-Z]:[\\/]/.test(cleaned) ||
      cleaned.includes("/") ||
      cleaned.includes("\\");
    if (!isExplicitPath && /\s/.test(unescaped)) {
      return null;
    }
  }

  return lines;
}

export function extractFileUriListPaths(uriList: string): string[] {
  if (!uriList) return [];
  const out: string[] = [];
  for (const rawLine of uriList.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("file://")) {
      out.push(line);
    }
  }
  return out;
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "";
  }
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Failed to encode image as data URL"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("File read failed"));
    reader.readAsDataURL(blob);
  });
}

/** Models reject images above roughly 5 MB once base64-encoded. */
const MAX_UPLOAD_IMAGE_BYTES = 3.5 * 1024 * 1024;
/** Largest image whose base64 form still fits one Core message (16 MiB). */
const MAX_SENDABLE_IMAGE_BYTES = 11 * 1024 * 1024;
/** Tried in order until the photo fits `MAX_UPLOAD_IMAGE_BYTES`. */
const SHRINK_STEPS = [
  { edge: 2560, quality: 0.85 },
  { edge: 2048, quality: 0.75 },
  { edge: 1536, quality: 0.65 },
] as const;

/** One at a time: decoding several full-size photos at once exhausts a phone's memory. */
let shrinkQueue: Promise<unknown> = Promise.resolve();

async function encodeSmallerJpeg(blob: Blob): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D unavailable");
    let result = blob;
    for (const { edge, quality } of SHRINK_STEPS) {
      const scale = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      // JPEG has no transparency; without this, clear areas turn black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      result = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (out) => (out ? resolve(out) : reject(new Error("JPEG encode failed"))),
          "image/jpeg",
          quality,
        );
      });
      if (result.size <= MAX_UPLOAD_IMAGE_BYTES) break;
    }
    return result;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Shrinks large photos, and converts HEIC, which models cannot read. */
export async function prepareImageForUpload(
  blob: Blob,
  name?: string,
): Promise<{ readonly blob: Blob; readonly name?: string }> {
  const original = { blob, ...(name ? { name } : {}) };
  // Some web views report no type for HEIC files.
  const isHeic =
    /^image\/hei[cf]/i.test(blob.type) || (!blob.type && /\.hei[cf]$/i.test(name ?? ""));
  if (blob.size <= MAX_UPLOAD_IMAGE_BYTES && !isHeic) return original;
  const run = shrinkQueue.then(() => encodeSmallerJpeg(blob));
  shrinkQueue = run.catch(() => {});
  try {
    const smaller = await run;
    if (smaller.size >= blob.size && !isHeic) return original;
    return {
      blob: smaller,
      ...(name ? { name: `${name.replace(/\.[^.]+$/, "")}.jpg` } : {}),
    };
  } catch {
    if (blob.size > MAX_SENDABLE_IMAGE_BYTES) {
      throw new Error(i18n.t("attachments.tooLarge"));
    }
    return original;
  }
}

export async function saveClipboardImageBlob(
  source: Blob,
  sourceName?: string,
  previewUrl?: string,
): Promise<SavedImageAttachment> {
  const { blob, name: nameHint } = await prepareImageForUpload(source, sourceName);
  const dataUrl = await blobToDataUrl(blob);
  const saved = await getCoreClient().dispatch<
    { dataBase64: string; mimeType?: string; name?: string },
    SavedImageAttachment
  >({
    name: "attachment.save",
    payload: {
      dataBase64: dataUrl,
      ...(blob.type ? { mimeType: blob.type } : {}),
      ...(nameHint ? { name: nameHint } : {}),
    },
  });
  if (previewUrl) {
    seedImagePreviewCache(saved.path, previewUrl, {
      name: saved.name,
      mimeType: saved.mimeType,
      size: saved.size,
    });
  }
  return saved;
}

export async function resolveAttachmentPaths(
  paths: readonly string[],
  cwd?: string,
): Promise<readonly ResolvedPathItem[]> {
  if (paths.length === 0) return [];
  const scopedCwd = cwd && cwd !== "." ? cwd : undefined;
  const res = await getCoreClient().query<
    { paths: readonly string[]; cwd?: string },
    { items: readonly ResolvedPathItem[] }
  >({
    name: "attachment.resolve",
    params: {
      paths,
      ...(scopedCwd ? { cwd: scopedCwd } : {}),
    },
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function readNativeClipboardFiles(): Promise<string[]> {
  if (!isTauriEnvironment()) return [];
  try {
    return await invoke<string[]>("read_clipboard_files");
  } catch {
    return [];
  }
}

export async function classifyDroppedPaths(paths: readonly string[]): Promise<{
  readonly directories: readonly string[];
  readonly files: readonly string[];
}> {
  if (!isTauriEnvironment() || paths.length === 0) {
    return { directories: [], files: [] };
  }
  try {
    return await invoke<{ directories: string[]; files: string[] }>(
      "classify_dropped_paths",
      { paths },
    );
  } catch {
    return { directories: [], files: [] };
  }
}

export function toUserImageAttachment(item: {
  readonly path: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
}): UserAttachment {
  return {
    type: "image",
    path: item.path,
    ...(item.name ? { name: item.name } : {}),
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
    ...(item.size !== undefined ? { size: item.size } : {}),
  };
}

/**
 * Copies a rendered image (`blob:` or `data:`) to the system clipboard as `image/png`
 * so WebKit (macOS Tauri) and Chromium both accept `ClipboardItem`.
 */
export async function copyImageSrcToClipboard(src: string): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }
  try {
    const resp = await fetch(src);
    const rawBlob = await resp.blob();
    if (rawBlob.type === "image/png") {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": rawBlob }),
      ]);
      return true;
    }

    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      const img = new Image();
      const tempUrl = URL.createObjectURL(rawBlob);
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth || 512;
          canvas.height = img.naturalHeight || 512;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            URL.revokeObjectURL(tempUrl);
            reject(new Error("Canvas 2D unavailable"));
            return;
          }
          ctx.drawImage(img, 0, 0);
          canvas.toBlob((out) => {
            URL.revokeObjectURL(tempUrl);
            if (out) resolve(out);
            else reject(new Error("PNG encode failed"));
          }, "image/png");
        } catch (err) {
          URL.revokeObjectURL(tempUrl);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(tempUrl);
        reject(new Error("Image load failed"));
      };
      img.src = tempUrl;
    });

    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": pngBlob }),
    ]);
    return true;
  } catch {
    return false;
  }
}
