export interface ParsedDimVersion {
  readonly raw: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: readonly (string | number)[];
}

export const DEFAULT_MIN_DIM_VERSION = "0.0.0-alpha.29";

export function parseDimVersion(rawOutput: string): ParsedDimVersion | null {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(rawOutput);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const preRaw = match[4];
  const prerelease = preRaw
    ? preRaw.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : undefined;
  return {
    raw: match[0],
    major,
    minor,
    patch,
    ...(prerelease ? { prerelease } : {}),
  };
}

/**
 * Compares two parsed semver versions. Returns negative if a < b, 0 if equal, positive if a > b.
 */
export function compareDimVersions(
  a: ParsedDimVersion,
  b: ParsedDimVersion,
): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ap = a.prerelease[i];
    const bp = b.prerelease[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    if (ap === bp) continue;
    if (typeof ap === "number" && typeof bp === "number") {
      return ap - bp;
    }
    if (typeof ap === "number") return -1;
    if (typeof bp === "number") return 1;
    return ap < bp ? -1 : 1;
  }
  return 0;
}

export function isDimVersionCompatible(
  detectedRaw: string,
  minRaw = DEFAULT_MIN_DIM_VERSION,
): boolean {
  const detected = parseDimVersion(detectedRaw);
  const min = parseDimVersion(minRaw);
  if (!detected || !min) {
    return false;
  }
  return compareDimVersions(detected, min) >= 0;
}
