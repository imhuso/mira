import type { BrowserCursorEvent, BrowserDomHighlightBox } from "@mira/ui-api";
import { cn } from "../../lib/cn.ts";
import { BrowserAgentPointer } from "./BrowserAgentPointer.tsx";

export interface BrowserActivityOverlayProps {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly left?: number;
  readonly top?: number;
  readonly fill?: boolean;
  readonly isAgentVisualActive: boolean;
  readonly activeSpotlight: BrowserDomHighlightBox | null;
  readonly effectAlive: boolean;
  readonly activeCursor: BrowserCursorEvent | undefined;
  readonly pointer: { readonly x: number; readonly y: number } | null;
  readonly label: string;
}

/**
 * Shared agent activity overlay rendered either in-place over the streamed canvas
 * or inside a transparent child window above the native `WebContentsView`.
 */
export function BrowserActivityOverlay({
  width,
  height,
  scale,
  left = 0,
  top = 0,
  fill = false,
  isAgentVisualActive,
  activeSpotlight,
  effectAlive,
  activeCursor,
  pointer,
  label,
}: BrowserActivityOverlayProps) {
  return (
    <div
      aria-hidden="true"
      style={
        fill
          ? undefined
          : {
              left: `${left}px`,
              top: `${top}px`,
              width: `${width}px`,
              height: `${height}px`,
            }
      }
      className={cn(
        "pointer-events-none absolute overflow-hidden rounded-[2px]",
        fill && "inset-0",
      )}
    >
      <div
        className={cn(
          "absolute inset-0 transition-opacity duration-[240ms] ease-[var(--ease)]",
          isAgentVisualActive ? "opacity-100" : "opacity-0",
        )}
      >
        {isAgentVisualActive && <div className="mira-browser-aura absolute inset-0" />}
      </div>

      {activeSpotlight && (
        <div
          style={{
            transform: `translate3d(${Math.round(activeSpotlight.x * scale)}px, ${Math.round(activeSpotlight.y * scale)}px, 0)`,
            width: `${Math.max(12, Math.round(activeSpotlight.width * scale))}px`,
            height: `${Math.max(12, Math.round(activeSpotlight.height * scale))}px`,
          }}
          className="mira-browser-spotlight absolute top-0 left-0 rounded-[6px] transition-[transform,width,height] duration-[240ms] ease-[var(--ease)]"
        />
      )}

      {effectAlive &&
        activeCursor &&
        (activeCursor.kind === "click" || activeCursor.kind === "dblclick") &&
        activeCursor.x !== undefined &&
        activeCursor.y !== undefined && (
          <span
            key={`ripple-${activeCursor.timestamp}`}
            style={{
              left: `${Math.round(activeCursor.x * scale)}px`,
              top: `${Math.round(activeCursor.y * scale)}px`,
            }}
            className="mira-browser-ripple absolute size-8 rounded-full border-[1.5px] border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_20%,transparent)]"
          />
        )}

      {isAgentVisualActive && pointer && (
        <BrowserAgentPointer
          x={Math.round(pointer.x * scale)}
          y={Math.round(pointer.y * scale)}
          stageWidth={width}
          stageHeight={height}
          kind={effectAlive ? activeCursor?.kind : undefined}
          pressKey={
            activeCursor?.kind === "click" || activeCursor?.kind === "dblclick"
              ? activeCursor.timestamp
              : undefined
          }
          label={label}
        />
      )}
    </div>
  );
}
