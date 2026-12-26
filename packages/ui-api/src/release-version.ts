/** GitHub repository that hosts the source code and releases. */
export const MIRA_REPOSITORY = "imhuso/mira";

/**
 * Release versions are `X.Y.Z`; whether one is stable is a mark of its GitHub Release. Older releases
 * also used `X.Y.Z-beta.N`, which installed copies may still report.
 */
export interface ReleaseVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Sequence number of an `X.Y.Z-beta.N` version. */
  readonly beta?: number;
}

const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.([1-9]\d*))?$/;

export function parseReleaseVersion(version: string): ReleaseVersion | undefined {
  const m = RELEASE_VERSION.exec(version);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    ...(m[4] !== undefined ? { beta: Number(m[4]) } : {}),
  };
}

const UNKNOWN_VERSION: ReleaseVersion = { major: 0, minor: 0, patch: 0 };

/** Orders `0.0.9 < 0.0.10-beta.1 < 0.0.10-beta.2 < 0.0.10`; anything unparsable counts as `0.0.0`. */
export function compareReleaseVersions(a: string, b: string): number {
  const va = parseReleaseVersion(a) ?? UNKNOWN_VERSION;
  const vb = parseReleaseVersion(b) ?? UNKNOWN_VERSION;
  const core = va.major - vb.major || va.minor - vb.minor || va.patch - vb.patch;
  if (core !== 0) return core;
  if (va.beta === vb.beta) return 0;
  if (va.beta === undefined) return 1;
  if (vb.beta === undefined) return -1;
  return va.beta - vb.beta;
}
