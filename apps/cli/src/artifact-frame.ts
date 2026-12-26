/**
 * Host page for HTML artifacts. The desktop UI embeds it in an iframe and posts
 * the document to it, because `srcdoc` and `blob:` frames inherit the UI's own
 * CSP, which forbids inline scripts.
 *
 * The page holds no data and needs no token. The `sandbox` directive gives it an
 * opaque origin, and `default-src 'none'` leaves artifact code without network.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export const ARTIFACT_FRAME_PATH = "/artifact-frame";

const ARTIFACT_FRAME_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

// `document.open()` keeps the window, its globals and the CSP, but drops event
// listeners, so everything that listens is attached after the write.
const ARTIFACT_FRAME_HTML = `<!doctype html>
<meta charset="utf-8">
<script>
(() => {
  const post = (message) => parent.postMessage(message, "*");
  window.sendPrompt = (text) => post({ type: "mira-artifact:prompt", text: String(text) });
  const onMessage = (event) => {
    if (event.source !== parent || event.data?.type !== "mira-artifact:render") return;
    removeEventListener("message", onMessage);
    document.open();
    document.write(event.data.html);
    document.close();
    const root = document.documentElement;
    const report = () =>
      post({ type: "mira-artifact:height", height: Math.ceil(root.getBoundingClientRect().height) });
    new ResizeObserver(report).observe(root);
    report();
    document.addEventListener("click", (e) => {
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (link && !link.getAttribute("href").startsWith("#")) e.preventDefault();
    });
  };
  addEventListener("message", onMessage);
  post({ type: "mira-artifact:ready" });
})();
</script>
`;

/** Handle `GET|HEAD /artifact-frame`. Returns `true` when the request was handled. */
export function serveArtifactFrame(
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (req.url !== ARTIFACT_FRAME_PATH) return false;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": ARTIFACT_FRAME_CSP,
    "cache-control": "no-cache",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : ARTIFACT_FRAME_HTML);
  return true;
}
