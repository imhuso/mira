/**
 * Dependency-free parser for internal virtual URLs (`scheme://rest`).
 *
 * Kept separate from `internal-url.ts` so low-level services (e.g. the session
 * service) can recognise internal URLs without importing the URL handlers,
 * which depend back on those services.
 */
const INTERNAL_URL_RE = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i;

export function parseInternalUrl(
  raw: string,
): { readonly scheme: string; readonly rest: string } | undefined {
  const m = INTERNAL_URL_RE.exec(raw.trim());
  if (!m) return undefined;
  const scheme = m[1]!.toLowerCase();
  if (scheme === "http" || scheme === "https") return undefined;
  return { scheme, rest: m[2]! };
}
