import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { requestComposerDraft } from "../lib/composer-focus.ts";
import {
  buildArtifactDocument,
  isFullHtmlDocument,
} from "../lib/html-artifact.ts";
import { getCoreClient } from "../store/session-store.ts";

const MIN_HEIGHT = 48;
const MAX_INLINE_HEIGHT = 640;
const MAX_PROMPT_CHARS = 4_000;

export interface HtmlArtifactFrameProps {
  readonly source: string;
  readonly title: string;
  /** Follow the content's height (chat) instead of filling the container (viewer). */
  readonly autoHeight?: boolean;
}

/** Runs artifact HTML in Core's sandboxed host page: opaque origin, no network, no app access. */
export function HtmlArtifactFrame({
  source,
  title,
  autoHeight = false,
}: HtmlArtifactFrameProps) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(MIN_HEIGHT);
  const frameUrl = getCoreClient().getArtifactFrameUrl();

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return;
      const data = event.data as {
        readonly type?: unknown;
        readonly height?: unknown;
        readonly text?: unknown;
      } | null;
      if (data?.type === "mira-artifact:ready") {
        const styles = getComputedStyle(document.documentElement);
        frame.contentWindow.postMessage(
          {
            type: "mira-artifact:render",
            html: buildArtifactDocument(
              source,
              styles,
              styles.colorScheme.includes("dark") ? "dark" : "light",
            ),
          },
          // The sandboxed frame has an opaque origin, which no other target matches.
          "*",
        );
      } else if (
        data?.type === "mira-artifact:height" &&
        typeof data.height === "number" &&
        Number.isFinite(data.height)
      ) {
        setHeight(Math.min(MAX_INLINE_HEIGHT, Math.max(MIN_HEIGHT, data.height)));
      } else if (
        data?.type === "mira-artifact:prompt" &&
        typeof data.text === "string" &&
        data.text.trim() &&
        // Only after the user clicked into the frame; the draft is never sent for them.
        document.activeElement === frame
      ) {
        requestComposerDraft(
          data.text.trim().slice(0, MAX_PROMPT_CHARS),
          undefined,
          { append: true },
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [source]);

  if (!frameUrl) {
    return (
      <p className="px-3.5 py-3 text-[12.5px] text-[var(--fg-subtle)]">
        {t("markdown.html.unavailable")}
      </p>
    );
  }

  return (
    <iframe
      // The host page renders one document, so new content needs a new frame.
      key={source}
      ref={frameRef}
      src={frameUrl}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={{
        ...(autoHeight ? { height } : {}),
        // Full pages assume a browser's default light canvas.
        ...(isFullHtmlDocument(source)
          ? { colorScheme: "light", background: "Canvas" }
          : {}),
      }}
      className={cn("block w-full border-0", !autoHeight && "h-full")}
    />
  );
}
