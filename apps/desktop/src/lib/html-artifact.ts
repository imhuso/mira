import { loadImageSrc } from "./attachment-client.ts";
import { resolveAndFetchWorkspaceFile } from "./diff-parser.ts";

const FULL_DOCUMENT_RE = /<!doctype\s+html|<html[\s>]/i;
const RUNNABLE_RE = /<!doctype\s+html|<html[\s>]|<script[\s>]|<style[\s>]/i;

const THEME_VARS = [
  "--bg",
  "--surface",
  "--border",
  "--fg",
  "--fg-muted",
  "--brand",
  "--success",
  "--warning",
  "--danger",
  "--font-sans",
  "--font-mono",
] as const;

/** Whether an ```html fence is a page worth running rather than a markup excerpt. */
export function isRunnableHtml(source: string): boolean {
  return RUNNABLE_RE.test(source);
}

export function isFullHtmlDocument(source: string): boolean {
  return FULL_DOCUMENT_RE.test(source);
}

/** Wraps a fragment in a document that uses the app's theme; full documents keep their own look. */
export function buildArtifactDocument(
  source: string,
  styles: Pick<CSSStyleDeclaration, "getPropertyValue">,
  colorScheme: "light" | "dark",
): string {
  if (isFullHtmlDocument(source)) return source;
  const vars = THEME_VARS.map(
    (name) => `${name}:${styles.getPropertyValue(name).trim()}`,
  ).join(";");
  return `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:${colorScheme};${vars}}body{margin:0;padding:12px;color:var(--fg);font:13px/1.6 var(--font-sans)}</style>${source}`;
}

/** Resolves a relative reference against the HTML file; `null` for URLs, anchors and data. */
export function resolveArtifactAsset(
  htmlPath: string,
  ref: string,
): string | null {
  const clean = ref.trim().replace(/[?#].*$/, "");
  if (!clean || clean.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(clean)) {
    return null;
  }
  const absolute = htmlPath.startsWith("/");
  const parts = htmlPath.split("/").filter(Boolean).slice(0, -1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    return null;
  }
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}

/**
 * Inlines the stylesheets, scripts and images an HTML file loads by relative
 * path, since the sandboxed frame cannot read the workspace. References that
 * cannot be read stay as they are.
 */
export async function inlineArtifactAssets(
  source: string,
  htmlPath: string,
  cwd?: string,
  projectCwd?: string,
  sessionId?: string | null,
): Promise<string> {
  const doc = new DOMParser().parseFromString(source, "text/html");
  const readText = async (ref: string): Promise<string | null> => {
    const path = resolveArtifactAsset(htmlPath, ref);
    if (!path) return null;
    const file = await resolveAndFetchWorkspaceFile(path, cwd, projectCwd, {
      force: true,
      ...(sessionId ? { sessionId } : {}),
    });
    return file?.result.exists && !file.result.binary
      ? file.result.content
      : null;
  };

  const jobs: Promise<boolean>[] = [];
  for (const link of doc.querySelectorAll<HTMLLinkElement>(
    'link[rel~="stylesheet"][href]',
  )) {
    jobs.push(
      readText(link.getAttribute("href")!).then((css) => {
        if (css === null) return false;
        const style = doc.createElement("style");
        if (link.media) style.media = link.media;
        style.textContent = css.replace(/<\/style/gi, "<\\/style");
        link.replaceWith(style);
        return true;
      }),
    );
  }
  for (const script of doc.querySelectorAll<HTMLScriptElement>("script[src]")) {
    // Inline scripts ignore `defer`; running last in the body keeps its timing.
    if (script.defer && resolveArtifactAsset(htmlPath, script.getAttribute("src")!)) {
      doc.body.append(script);
    }
    jobs.push(
      readText(script.getAttribute("src")!).then((js) => {
        if (js === null) return false;
        script.removeAttribute("src");
        script.textContent = js.replace(/<\/script/gi, "<\\/script");
        return true;
      }),
    );
  }
  for (const img of doc.querySelectorAll<HTMLImageElement>("img[src]")) {
    const path = resolveArtifactAsset(htmlPath, img.getAttribute("src")!);
    if (!path) continue;
    jobs.push(
      loadImageSrc(path, cwd ?? projectCwd).then((entry) => {
        if (!entry.src?.startsWith("data:")) return false;
        img.setAttribute("src", entry.src);
        return true;
      }),
    );
  }

  const changed = (await Promise.all(jobs)).some(Boolean);
  if (!changed) return source;
  return `${doc.doctype ? "<!doctype html>" : ""}${doc.documentElement.outerHTML}`;
}
