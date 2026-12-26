/**
 * App deep-link routes (hash based). The native shell sends `navigate{route}`
 * with `/session/<id>`, `/inbox`, `/secretary` or `/control`; the same strings work as
 * `#/…` hashes in a plain browser tab. Unknown routes resolve to `none` (keep the view).
 */

export type AppRoute =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "inbox" }
  | { readonly kind: "secretary" }
  | { readonly kind: "control" }
  | { readonly kind: "none" };

const NONE: AppRoute = { kind: "none" };

/** Parses `/inbox`, `#/session/<id>`, `/control`, … into a route. */
export function parseAppRoute(raw: string | null | undefined): AppRoute {
  if (!raw) return NONE;
  const path = raw.replace(/^#/, "").replace(/^\/+/, "").split(/[?#]/)[0] ?? "";
  const [head, ...rest] = path.split("/").filter((p) => p.length > 0);
  switch (head) {
    case "session": {
      if (!rest[0]) return NONE;
      try {
        return { kind: "session", sessionId: decodeURIComponent(rest[0]) };
      } catch {
        return NONE;
      }
    }
    case "inbox":
    case "secretary":
    case "control":
      return { kind: head };
    default:
      return NONE;
  }
}

/** Hash for the visible state (`""` clears it). Only session and inbox are persistent views. */
export function formatAppRoute(route: AppRoute): string {
  switch (route.kind) {
    case "session":
      return `#/session/${encodeURIComponent(route.sessionId)}`;
    case "inbox":
      return "#/inbox";
    default:
      return "";
  }
}
