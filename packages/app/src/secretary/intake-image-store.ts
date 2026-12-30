import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UserAttachment } from "@mira/runtime-api";
import type { SecretaryProposalImage } from "@mira/ui-api";

const IMAGE_ID_RE = /^[0-9a-f]{64}$/;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether the leading bytes are those of the declared image type; unknown types never match. */
export function matchesImageType(data: Uint8Array, mimeType: string): boolean {
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 12)).toString(
    "latin1",
  );
  switch (mimeType) {
    case "image/png":
      return head.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg":
      return head.startsWith("\xff\xd8\xff");
    case "image/gif":
      return head.startsWith("GIF87a") || head.startsWith("GIF89a");
    case "image/webp":
      return head.startsWith("RIFF") && head.slice(8) === "WEBP";
    default:
      return false;
  }
}

/** Content-addressed images kept with external proposals until the owner decides on them. */
export class IntakeImageStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async save(attachments: readonly UserAttachment[]): Promise<SecretaryProposalImage[]> {
    const saved: SecretaryProposalImage[] = [];
    if (attachments.length === 0) return saved;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.prune();
    for (const attachment of attachments) {
      if (attachment.type !== "image" || !attachment.content) continue;
      const data = Buffer.from(attachment.content, "base64");
      const id = createHash("sha256").update(data).digest("hex");
      if (saved.some((image) => image.id === id)) continue;
      const file = path.join(this.dir, id);
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, file);
      await chmod(file, 0o600);
      const now = new Date();
      await utimes(file, now, now);
      saved.push({
        id,
        mimeType: attachment.mimeType ?? "image/png",
        sizeBytes: data.byteLength,
      });
    }
    return saved;
  }

  /** Throws when an image is missing or its bytes no longer match the approved id. */
  async load(images: readonly SecretaryProposalImage[]): Promise<UserAttachment[]> {
    return Promise.all(
      images.map(async (image, index) => {
        if (!IMAGE_ID_RE.test(image.id)) throw new Error("Invalid proposal image id.");
        const data = await readFile(path.join(this.dir, image.id)).catch(() => {
          throw new Error("A proposal image is no longer available.");
        });
        if (createHash("sha256").update(data).digest("hex") !== image.id) {
          throw new Error("A proposal image does not match its recorded id.");
        }
        if (!matchesImageType(data, image.mimeType)) {
          throw new Error("A proposal image does not match its declared type.");
        }
        return {
          type: "image" as const,
          mimeType: image.mimeType,
          name: `image-${index + 1}.${image.mimeType.split("/")[1] ?? "png"}`,
          size: data.byteLength,
          content: data.toString("base64"),
        };
      }),
    );
  }

  private async prune(): Promise<void> {
    const cutoff = Date.now() - RETENTION_MS;
    for (const name of await readdir(this.dir)) {
      const file = path.join(this.dir, name);
      const info = await stat(file).catch(() => undefined);
      if (info && info.mtimeMs < cutoff) await rm(file, { force: true });
    }
  }
}
