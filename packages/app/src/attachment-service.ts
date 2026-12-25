import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { UserAttachment } from "@mira/runtime-api";
import { AppError } from "./errors.ts";
import { DEFAULT_MIRA_HOME_DIR, expandHomePath } from "./mira-config.ts";

export const DEFAULT_ATTACHMENTS_DIR = path.join(
  DEFAULT_MIRA_HOME_DIR,
  "attachments",
);
export const MAX_SAVED_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_READ_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MiB
const SNIFF_BYTES = 4100;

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

export interface ReadImageResult {
  readonly exists: boolean;
  readonly path: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly dataUrl?: string;
}

const EXT_TO_IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/tiff": "tiff",
};

export function isImageExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return Object.hasOwn(EXT_TO_IMAGE_MIME, ext);
}

export function sniffImageBufferMime(buf: Buffer): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    buf[2] === 0x01 &&
    buf[3] === 0x00
  ) {
    return "image/x-icon";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString("ascii") === "ftyp" &&
    (buf.subarray(8, 12).toString("ascii") === "avif" ||
      buf.subarray(8, 12).toString("ascii") === "avis")
  ) {
    return "image/avif";
  }
  if (!buf.includes(0)) {
    const head = buf.subarray(0, 1024).toString("utf8").trimStart();
    if (
      head.startsWith("<svg") ||
      (head.startsWith("<?xml") && head.includes("<svg"))
    ) {
      return "image/svg+xml";
    }
  }
  return undefined;
}

function normalizeMimeType(raw?: string): string | undefined {
  if (!raw) return undefined;
  const base = raw.split(";")[0]?.trim().toLowerCase();
  if (!base) return undefined;
  if (base === "image/jpg") return "image/jpeg";
  if (base === "image/vnd.microsoft.icon") return "image/x-icon";
  return base.startsWith("image/") ? base : undefined;
}

function stripMatchingQuotes(raw: string): string {
  if (
    raw.length >= 2 &&
    ((raw.startsWith("'") && raw.endsWith("'")) ||
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("`") && raw.endsWith("`")))
  ) {
    return raw.slice(1, -1).trim();
  }
  return raw;
}

function unescapePosixPath(raw: string): string {
  if (process.platform === "win32") return raw;
  return raw.replace(/\\([ "'()[\]{}&;!#$~`])/g, "$1");
}

function resolveAnchorCwd(cwd?: string): string {
  if (!cwd || cwd === "." || cwd.trim().length === 0) {
    return os.homedir();
  }
  const expanded = expandHomePath(cwd.trim());
  return path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(os.homedir(), expanded);
}

/**
 * Handles macOS screenshot Narrow No-Break Space (`\u202F`) mismatches when a
 * copied filename has `\u202F` normalized to a regular space ` ` (or vice versa).
 */
function tryResolveMacSpaceVariant(candidate: string): string {
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  const dir = path.dirname(candidate);
  const base = path.basename(candidate);
  if (!base.includes(" ") && !base.includes("\u202f")) {
    return candidate;
  }
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return candidate;
    }
    const normTarget = base.replace(/\u202f/g, " ");
    for (const entry of fs.readdirSync(dir)) {
      if (entry.replace(/\u202f/g, " ") === normTarget) {
        return path.join(dir, entry);
      }
    }
  } catch {
    // Ignore unreadable parent directories.
  }
  return candidate;
}

export function normalizeCandidatePath(raw: string, cwd?: string): string {
  let cleaned = stripMatchingQuotes(raw.trim());

  // Markdown image syntax `![alt](path)` pasted directly
  const mdMatch = /^!\[[^\]]*]\(([^)]+)\)$/.exec(cleaned);
  if (mdMatch?.[1]) {
    cleaned = stripMatchingQuotes(mdMatch[1].trim());
  }

  if (cleaned.startsWith("@") && cleaned.length > 1) {
    cleaned = cleaned.slice(1);
  }

  if (cleaned.startsWith("file://")) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      const stripped = cleaned.replace(/^file:\/\/(?:localhost)?/i, "");
      try {
        cleaned = decodeURIComponent(stripped);
      } catch {
        cleaned = stripped;
      }
    }
  }

  const anchor = resolveAnchorCwd(cwd);
  const resolveVariant = (p: string): string => {
    const expanded = expandHomePath(p);
    return path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(anchor, expanded);
  };

  const direct = tryResolveMacSpaceVariant(resolveVariant(cleaned));
  if (fs.existsSync(direct)) {
    return direct;
  }

  const unescaped = unescapePosixPath(cleaned);
  if (unescaped !== cleaned) {
    const alt = tryResolveMacSpaceVariant(resolveVariant(unescaped));
    if (fs.existsSync(alt)) {
      return alt;
    }
    return alt;
  }

  return direct;
}

function detectFileImageMime(filePath: string, size: number): string | undefined {
  if (size <= 0) return undefined;
  let head: Buffer;
  const fd = fs.openSync(filePath, "r");
  try {
    const toRead = Math.min(SNIFF_BYTES, size);
    head = Buffer.alloc(toRead);
    const bytesRead = fs.readSync(fd, head, 0, toRead, 0);
    head = head.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }

  const sniffed = sniffImageBufferMime(head);
  if (sniffed) {
    return sniffed;
  }

  // Fallback for valid SVG with comments/doctype before <svg>
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".svg" && !head.includes(0)) {
    const text = head.toString("utf8");
    if (text.includes("<svg")) {
      return "image/svg+xml";
    }
  }
  return undefined;
}

export class AttachmentService {
  readonly attachmentsDir: string;

  constructor(attachmentsDir = DEFAULT_ATTACHMENTS_DIR) {
    this.attachmentsDir = attachmentsDir;
  }

  saveImage(input: {
    readonly dataBase64: string;
    readonly mimeType?: string;
    readonly name?: string;
  }): SavedImageAttachment {
    const rawPayload = input.dataBase64.trim();
    if (!rawPayload) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Image payload cannot be empty",
      );
    }

    let dataUrlMime: string | undefined;
    let b64 = rawPayload;
    const dataUrlMatch = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(rawPayload);
    if (dataUrlMatch) {
      dataUrlMime = dataUrlMatch[1];
      b64 = dataUrlMatch[2] ?? "";
    }

    const bytes = Buffer.from(b64.replace(/\s+/g, ""), "base64");
    if (bytes.length === 0) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Decoded image payload is empty",
      );
    }
    if (bytes.length > MAX_SAVED_IMAGE_BYTES) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Image exceeds maximum size of ${Math.round(MAX_SAVED_IMAGE_BYTES / (1024 * 1024))} MB`,
      );
    }

    const sniffed = sniffImageBufferMime(bytes);
    const fallbackMime =
      normalizeMimeType(input.mimeType) ??
      normalizeMimeType(dataUrlMime) ??
      (input.name
        ? EXT_TO_IMAGE_MIME[path.extname(input.name).toLowerCase()]
        : undefined);
    const mimeType = sniffed ?? fallbackMime;
    if (!mimeType) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Unsupported or unrecognized image format",
      );
    }

    const ext = MIME_TO_EXT[mimeType] ?? "png";
    const hash = crypto
      .createHash("sha256")
      .update(bytes)
      .digest("hex")
      .slice(0, 20);
    fs.mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });
    const fileName = `img-${hash}.${ext}`;
    const targetPath = path.join(this.attachmentsDir, fileName);
    if (!fs.existsSync(targetPath)) {
      fs.writeFileSync(targetPath, bytes, { mode: 0o600 });
    }

    const cleanName = input.name?.trim()
      ? path.basename(input.name.trim())
      : `pasted-${hash.slice(0, 8)}.${ext}`;

    return {
      path: targetPath,
      name: cleanName,
      mimeType,
      size: bytes.length,
    };
  }

  resolvePaths(
    rawPaths: readonly string[],
    cwd?: string,
  ): readonly ResolvedPathItem[] {
    const out: ResolvedPathItem[] = [];
    for (const raw of rawPaths) {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        continue;
      }
      const resolved = normalizeCandidatePath(raw, cwd);
      const name = path.basename(resolved) || resolved;
      try {
        if (!fs.existsSync(resolved)) {
          out.push({ raw, exists: false, kind: "missing", path: resolved, name });
          continue;
        }
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
          out.push({
            raw,
            exists: true,
            kind: "directory",
            path: resolved,
            name,
          });
          continue;
        }
        if (stat.isFile()) {
          const mimeType = detectFileImageMime(resolved, stat.size);
          if (mimeType) {
            out.push({
              raw,
              exists: true,
              kind: "image",
              path: resolved,
              name,
              mimeType,
              size: stat.size,
            });
          } else {
            out.push({
              raw,
              exists: true,
              kind: "file",
              path: resolved,
              name,
              size: stat.size,
            });
          }
          continue;
        }
        out.push({ raw, exists: false, kind: "missing", path: resolved, name });
      } catch {
        out.push({ raw, exists: false, kind: "missing", path: resolved, name });
      }
    }
    return out;
  }

  readImage(rawPath: string, cwd?: string): ReadImageResult {
    const resolved = normalizeCandidatePath(rawPath, cwd);
    const name = path.basename(resolved) || resolved;
    try {
      if (!fs.existsSync(resolved)) {
        return { exists: false, path: resolved, name };
      }
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_READ_IMAGE_BYTES) {
        return { exists: false, path: resolved, name };
      }
      const mimeType = detectFileImageMime(resolved, stat.size);
      if (!mimeType) {
        return { exists: false, path: resolved, name };
      }
      const bytes = fs.readFileSync(resolved);
      return {
        exists: true,
        path: resolved,
        name,
        mimeType,
        size: bytes.length,
        dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
      };
    } catch {
      return { exists: false, path: resolved, name };
    }
  }

  /**
   * Augments `attachments` with any `@<path>` tokens inside `text` that point to
   * existing local image files, ensuring `@img.png` mentions from CLI or keyboard
   * also deliver vision blocks to the runtime and render as images in the UI.
   */
  enrichPromptAttachments(
    text: string,
    cwd: string,
    existing?: readonly UserAttachment[],
  ): readonly UserAttachment[] | undefined {
    const list: UserAttachment[] = existing ? [...existing] : [];
    const seenPaths = new Set<string>();

    for (let i = 0; i < list.length; i++) {
      const att = list[i]!;
      if (att.type === "image") {
        if (!att.path && att.content) {
          try {
            const saved = this.saveImage({
              dataBase64: att.content,
              ...(att.mimeType ? { mimeType: att.mimeType } : {}),
              ...(att.name ? { name: att.name } : {}),
            });
            seenPaths.add(saved.path);
            list[i] = {
              type: "image",
              path: saved.path,
              name: saved.name,
              mimeType: saved.mimeType,
              size: saved.size,
            };
            continue;
          } catch {
            // Keep inline attachment if saving fails.
          }
        }
        if (att.path) {
          const resolved = normalizeCandidatePath(att.path, cwd);
          seenPaths.add(resolved);
          const [meta] = this.resolvePaths([resolved], cwd);
          if (meta?.exists && meta.kind === "image") {
            list[i] = {
              type: "image",
              path: meta.path,
              name: att.name ?? meta.name,
              ...(att.mimeType || meta.mimeType
                ? { mimeType: att.mimeType ?? meta.mimeType }
                : {}),
              ...(att.size !== undefined || meta.size !== undefined
                ? { size: att.size ?? meta.size }
                : {}),
            };
          } else {
            list[i] = {
              type: "image",
              path: resolved,
              ...(att.name ? { name: att.name } : {}),
              ...(att.mimeType ? { mimeType: att.mimeType } : {}),
              ...(att.size !== undefined ? { size: att.size } : {}),
              ...(att.content ? { content: att.content } : {}),
            };
          }
        }
      }
    }

    if (text.includes("@")) {
      const tokenRe = /(?:^|[\s([{"'`,;:!?，。！？：；、（【「『《])@([^\s"'`()<>[\]{};,]+)/g;
      let match: RegExpExecArray | null;
      while ((match = tokenRe.exec(text)) !== null) {
        const candidate = match[1];
        if (!candidate || candidate.startsWith("git:") || !isImageExtension(candidate)) {
          continue;
        }
        const [meta] = this.resolvePaths([candidate], cwd);
        if (meta?.exists && meta.kind === "image" && !seenPaths.has(meta.path)) {
          seenPaths.add(meta.path);
          list.push({
            type: "image",
            path: meta.path,
            name: meta.name,
            ...(meta.mimeType ? { mimeType: meta.mimeType } : {}),
            ...(meta.size !== undefined ? { size: meta.size } : {}),
          });
        }
      }
    }

    return list.length > 0 ? list : undefined;
  }
}
