import type { BrowserCursorEvent, BrowserDomHighlightBox, BrowserTabView } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { cursorReceivedAt, useBrowserStore } from "../../store/browser-store.ts";
import { BrowserActivityOverlay } from "./BrowserActivityOverlay.tsx";

const CURSOR_EFFECT_HOLD_MS = 1900;
// Planning the next step usually takes seconds to tens of seconds; past this the
// agent may be stalled, so the label stays but stops moving.
const THINKING_ANIMATION_MS = 30_000;

/** Localized step text derived from structured cursor fields (never show backend-built strings). */
function stepLabel(cursor: BrowserCursorEvent, t: TFunction): string | null {
  const name = cursor.box?.name?.trim();
  switch (cursor.kind) {
    case "click":
    case "dblclick":
    case "move":
      return name ? t("browser.step.clickNamed", { name }) : t("browser.step.click");
    case "hover":
      return name ? t("browser.step.hoverNamed", { name }) : t("browser.step.hover");
    case "fill":
      return name ? t("browser.step.fillNamed", { name }) : t("browser.step.fill");
    case "select":
      return name ? t("browser.step.selectNamed", { name }) : t("browser.step.select");
    case "scroll":
      return (cursor.deltaY ?? 1) >= 0
        ? t("browser.step.scrollDown")
        : t("browser.step.scrollUp");
    case "scan":
      return t("browser.scanningDom");
    case "thinking":
      return t("browser.step.opening");
    default:
      return null;
  }
}

export interface BrowserAgentActivityProps {
  readonly tabId: string;
  readonly controlState: BrowserTabView["controlState"];
  /** False while disconnected or the page failed to load. */
  readonly live: boolean;
  /** Fitted page rectangle inside the stage. */
  readonly place: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    /** Page size in CSS pixels, the space cursor coordinates are in. */
    readonly devW: number;
    readonly devH: number;
  } | null;
  readonly native: boolean;
  readonly overlayContainer: HTMLElement | null;
}

/**
 * Owns the cursor stream of one tab, so cursor events re-render this layer and
 * not the whole inspector. Mount it with `key={tabId}`.
 */
export function BrowserAgentActivity({
  tabId,
  controlState,
  live,
  place,
  native,
  overlayContainer,
}: BrowserAgentActivityProps) {
  const { t } = useTranslation();
  const cursor = useBrowserStore((s) => s.cursorsByTab[tabId]);
  // "step" plays the effects; "thinking" and "resting" are the wait for the next one.
  const [phase, setPhase] = useState<"step" | "thinking" | "resting">("resting");
  const [box, setBox] = useState<BrowserDomHighlightBox | null>(null);
  const [pointer, setPointer] = useState<{ readonly x: number; readonly y: number } | null>(null);
  // A resized page reflows, so positions measured before it point nowhere: drop them
  // and wait for the next step rather than rescale.
  const size = place ? `${place.devW}x${place.devH}` : "";
  const [seen, setSeen] = useState<{
    readonly size: string;
    readonly cursor: BrowserCursorEvent | undefined;
    readonly stale: BrowserCursorEvent | undefined;
  }>({ size, cursor, stale: undefined });
  if (size && (seen.size !== size || seen.cursor !== cursor)) {
    const resized = seen.size !== "" && seen.size !== size;
    setSeen({ size, cursor, stale: resized && seen.cursor === cursor ? cursor : seen.stale });
    if (resized) {
      setBox(null);
      setPointer(null);
    }
  }
  const placed = cursor === seen.stale ? undefined : cursor;

  useEffect(() => {
    if (!cursor) return;
    if (cursor.box) setBox(cursor.box);
    if (cursor.x !== undefined && cursor.y !== undefined) {
      setPointer({ x: cursor.x, y: cursor.y });
    }
    // A remount (resize, sidebar toggle) must not replay a finished step.
    const age = Date.now() - (cursorReceivedAt.get(cursor) ?? cursor.timestamp);
    const stepLeft = CURSOR_EFFECT_HOLD_MS - age;
    const thinkingLeft = stepLeft + THINKING_ANIMATION_MS;
    setPhase(stepLeft > 0 ? "step" : thinkingLeft > 0 ? "thinking" : "resting");
    const toThinking =
      stepLeft > 0 ? setTimeout(() => setPhase("thinking"), stepLeft) : undefined;
    const toResting =
      thinkingLeft > 0 ? setTimeout(() => setPhase("resting"), thinkingLeft) : undefined;
    return () => {
      clearTimeout(toThinking);
      clearTimeout(toResting);
    };
  }, [cursor]);

  if (!place || !live || controlState !== "agent") return null;
  const held = phase === "step";
  const overlay = (
    <BrowserActivityOverlay
      width={place.width}
      height={place.height}
      scale={place.scale}
      left={place.left}
      top={place.top}
      fill={native && overlayContainer !== null}
      activeSpotlight={held ? (placed?.box ?? box) : null}
      effectAlive={held}
      activeCursor={placed}
      pointer={pointer}
      thinking={phase === "thinking"}
      label={held ? (cursor && stepLabel(cursor, t)) || "" : t("browser.thinking")}
    />
  );
  if (native) return overlayContainer ? createPortal(overlay, overlayContainer) : null;
  return overlay;
}
