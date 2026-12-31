import { parseReleaseVersion } from "@mira/ui-api";
import { z } from "zod";

const updateFileSchema = (extension: "zip" | "exe") =>
  z.object({
    file: z.string().regex(new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]*\\.${extension}$`)),
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  });

const macPackageSchema = updateFileSchema("zip");
const winPackageSchema = updateFileSchema("exe");

const updatePackagesSchema = z.object({
  "macos-arm64": macPackageSchema.optional(),
  "windows-x64": winPackageSchema.optional(),
});

/**
 * Top-level fields always describe `macos-arm64` so older macOS clients keep parsing newer
 * manifests unchanged; multi-platform entries live under `packages`.
 */
const updateManifestSchema = z
  .object({
    schema: z.literal(1),
    version: z.string().refine((v) => parseReleaseVersion(v) !== undefined, "invalid release version"),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    platform: z.literal("macos-arm64"),
    file: macPackageSchema.shape.file,
    size: macPackageSchema.shape.size,
    sha256: macPackageSchema.shape.sha256,
    packages: updatePackagesSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const mac = manifest.packages?.["macos-arm64"];
    if (
      mac &&
      (mac.file !== manifest.file || mac.size !== manifest.size || mac.sha256 !== manifest.sha256)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["packages", "macos-arm64"],
        message: "packages.macos-arm64 must match the top-level manifest fields",
      });
    }
  });

export type UpdatePlatform = "macos-arm64" | "windows-x64";
export type UpdatePackage = z.infer<typeof macPackageSchema>;
export type UpdateManifest = z.infer<typeof updateManifestSchema>;

/** Maps `<process.platform>-<process.arch>` to the release manifest platform key. */
export function updatePlatformForRuntime(runtimePlatform: string): UpdatePlatform | undefined {
  if (runtimePlatform === "darwin-arm64") return "macos-arm64";
  if (runtimePlatform === "win32-x64") return "windows-x64";
  return undefined;
}

/** Returns the package entry for `platform`, falling back to top-level fields for macOS manifests. */
export function resolveManifestPackage(
  manifest: UpdateManifest,
  platform: UpdatePlatform,
): UpdatePackage | undefined {
  const entry = manifest.packages?.[platform];
  if (entry) return entry;
  if (platform === manifest.platform) {
    return { file: manifest.file, size: manifest.size, sha256: manifest.sha256 };
  }
  return undefined;
}

/** Throws when the content is malformed. */
export function parseUpdateManifest(text: string): UpdateManifest {
  return updateManifestSchema.parse(JSON.parse(text));
}
