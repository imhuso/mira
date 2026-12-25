import { parseReleaseVersion } from "@mira/ui-api";
import { z } from "zod";

const updateManifestSchema = z.object({
  schema: z.literal(1),
  version: z.string().refine((v) => parseReleaseVersion(v) !== undefined, "invalid release version"),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  platform: z.literal("macos-arm64"),
  file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type UpdateManifest = z.infer<typeof updateManifestSchema>;

/** Throws when the content is malformed. */
export function parseUpdateManifest(text: string): UpdateManifest {
  return updateManifestSchema.parse(JSON.parse(text));
}
