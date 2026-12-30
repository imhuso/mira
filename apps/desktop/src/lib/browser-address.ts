/** Local / LAN hosts default to http; everything else to https. */
const LOCAL_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^/:\s]+\.(local|localhost|test))(:\d+)?([/?#]|$)/i;
const HOST_RE = /^([^\s/:?#@]+\.)+([a-z]{2,}|xn--[a-z0-9-]+|\d{1,3}|[^\x00-\x7f]+)\.?(:\d+)?([/?#]|$)/i;
const HOST_PORT_RE = /^[\w-]+:\d{2,5}([/?#]|$)/;

// Schemes the built-in browser does not open, and local paths that must not reach a search engine.
const UNSUPPORTED_RE =
  /^(?:(?!https?:)[a-z][a-z0-9+.-]*:\/\/|(?:file|data|javascript|chrome|about|view-source|blob|ftp|mailto|tel):\S|~\/|\/(?:Users|home|private|var|tmp|etc|Volumes)\/|[a-z]:\\)/i;

/**
 * Turns address-bar text into a URL; anything that is not an address becomes a web search.
 * Returns null for local files and other schemes the browser does not open.
 */
export function resolveBrowserAddress(text: string): string | null {
  const input = text.trim();
  if (/^https?:\/\/\S+$/i.test(input) || input === "about:blank") return input;
  if (UNSUPPORTED_RE.test(input)) return null;
  if (LOCAL_HOST_RE.test(input) || HOST_PORT_RE.test(input)) return `http://${input}`;
  if (HOST_RE.test(input)) return `https://${input}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(input)}`;
}

export type BrowserConnectionSecurity = "secure" | "local" | "insecure" | "none";

export function browserConnectionSecurity(url: string): BrowserConnectionSecurity {
  if (/^https:/i.test(url)) return "secure";
  if (!/^http:/i.test(url)) return "none";
  return LOCAL_HOST_RE.test(url.slice("http://".length)) ? "local" : "insecure";
}
