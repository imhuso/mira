/** Finds published releases. Shared by the updater and `scripts/release.ts`, which checks a release the same way. */
import {
  MIRA_REPOSITORY,
  compareReleaseVersions,
  parseReleaseVersion,
  type UpdateChannel,
  type UpdateErrorCode,
} from "@mira/ui-api";
import { UPDATE_MANIFEST_ASSET } from "./update-asset.ts";
import {
  parseUpdateManifest,
  resolveManifestPackage,
  type UpdateManifest,
  type UpdatePlatform,
} from "./update-manifest.ts";

/**
 * Releases are read from github.com, not the GitHub API: the API allows 60 anonymous requests an
 * hour per IP address, and everyone behind the same proxy or office network shares them.
 */
export const RELEASES_URL = `https://github.com/${MIRA_REPOSITORY}/releases`;

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_MANIFEST_BYTES = 64 * 1024;

export class UpdateError extends Error {
  readonly code: UpdateErrorCode;

  constructor(code: UpdateErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Resolves to a successful response, or to the redirect itself with `manual`; anything else throws. */
export type ReleaseRequest = (url: string, redirect?: "follow" | "manual") => Promise<Response>;

export function createReleaseRequest(options: {
  readonly fetch: FetchLike;
  readonly userAgent: string;
  readonly signal?: AbortSignal;
}): ReleaseRequest {
  return async (url, redirect = "follow") => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await options.fetch(url, {
        headers: { "user-agent": options.userAgent },
        redirect,
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch (err) {
      throw new UpdateError("network", err instanceof Error ? err.message : String(err));
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => {});
    if (redirect === "manual" && res.status >= 300 && res.status < 400) return res;
    if (res.status === 403 || res.status === 429) {
      throw new UpdateError("rate-limited", "GitHub is limiting requests; try again later");
    }
    if (res.status === 404) {
      throw new UpdateError("no-release", "No published release was found");
    }
    throw new UpdateError("network", `GitHub answered with status ${res.status}`);
  };
}

/** Version of a release page URL (`…/releases/tag/v1.2.3`). */
function versionOfTagUrl(url: string): string | undefined {
  const version = /\/releases\/tag\/v([^/]+)$/.exec(url)?.[1];
  return version && parseReleaseVersion(version) ? version : undefined;
}

export function assetUrl(version: string, name: string): string {
  return `${RELEASES_URL}/download/v${version}/${name}`;
}

/** Published versions a channel may install, highest first: beta also receives stable ones. */
async function listVersions(channel: UpdateChannel, request: ReleaseRequest): Promise<readonly string[]> {
  if (channel === "stable") {
    // `latest` never leads to a prerelease, so stable is found however many betas came after it.
    const res = await request(`${RELEASES_URL}/latest`, "manual");
    const version = versionOfTagUrl(res.headers.get("location") ?? "");
    return version ? [version] : [];
  }
  const feed = await (await request(`${RELEASES_URL}.atom`)).text();
  // Release notes are escaped in the feed, so only the entries' own links match.
  return [...feed.matchAll(/<link [^>]*href="([^"]+)"/g)]
    .flatMap((m) => versionOfTagUrl(m[1]!) ?? [])
    .sort((a, b) => compareReleaseVersions(b, a));
}

async function downloadManifest(version: string, request: ReleaseRequest): Promise<UpdateManifest> {
  const res = await request(assetUrl(version, UPDATE_MANIFEST_ASSET));
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_MANIFEST_BYTES) {
    throw new UpdateError("verification-failed", `${UPDATE_MANIFEST_ASSET} is unexpectedly large`);
  }
  let manifest: UpdateManifest;
  try {
    manifest = parseUpdateManifest(bytes.toString("utf8"));
  } catch (err) {
    throw new UpdateError("verification-failed", err instanceof Error ? err.message : String(err));
  }
  // A manifest of another release must not pass as this one.
  if (manifest.version !== version) {
    throw new UpdateError("verification-failed", `Manifest is for v${manifest.version}, not v${version}`);
  }
  return manifest;
}

/** Highest release on the channel whose build covers `targetPlatform`; undefined while none does. */
export async function findRelease(
  channel: UpdateChannel,
  request: ReleaseRequest,
  targetPlatform: UpdatePlatform = "macos-arm64",
): Promise<UpdateManifest | undefined> {
  const versions = await listVersions(channel, request);
  if (versions.length === 0) throw new UpdateError("no-release", "No published release was found");
  for (const version of versions) {
    try {
      const manifest = await downloadManifest(version, request);
      if (resolveManifestPackage(manifest, targetPlatform)) return manifest;
    } catch (err) {
      // No manifest: the release is still being built, or was withdrawn and only its tag is left.
      if (!(err instanceof UpdateError && err.code === "no-release")) throw err;
    }
  }
  return undefined;
}
