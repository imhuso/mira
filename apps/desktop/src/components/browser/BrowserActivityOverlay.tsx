import { BROWSER_POINTER_GLIDE_MS, type BrowserCursorEvent, type BrowserDomHighlightBox } from "@mira/ui-api";
import { ChevronsDown } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { BrowserAgentPointer } from "./BrowserAgentPointer.tsx";

export interface BrowserActivityOverlayProps {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly left?: number;
  readonly top?: number;
  readonly fill?: boolean;
  readonly activeSpotlight: BrowserDomHighlightBox | null;
  readonly effectAlive: boolean;
  /** Waiting for the next step: the pointer stays, with an animated label. */
  readonly thinking: boolean;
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
  activeSpotlight,
  effectAlive,
  thinking,
  activeCursor,
  pointer,
  label,
}: BrowserActivityOverlayProps) {
  const motion = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const kind = effectAlive ? activeCursor?.kind : undefined;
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
          effectAlive ? "opacity-100" : "opacity-0",
        )}
      >
        {effectAlive && (
          <div className={cn("mira-browser-aura absolute inset-0", motion && "mira-browser-aura-breathe")} />
        )}
      </div>

      {activeSpotlight && (
        <div
          style={{
            transform: `translate3d(${Math.round(activeSpotlight.x * scale)}px, ${Math.round(activeSpotlight.y * scale)}px, 0)`,
            width: `${Math.max(12, Math.round(activeSpotlight.width * scale))}px`,
            height: `${Math.max(12, Math.round(activeSpotlight.height * scale))}px`,
          }}
          className="absolute top-0 left-0"
        >
          {/* Keyed per step so the highlight closes in on every new target. */}
          <div
            key={activeCursor?.timestamp}
            className={cn(
              "mira-browser-spotlight absolute inset-0 rounded-[6px]",
              motion && "mira-browser-target-in",
            )}
          />
          {motion && kind === "fill" && (
            <span className="mira-browser-typing absolute right-1.5 bottom-1 flex gap-0.5">
              {[0, 1, 2].map((dot) => (
                <span
                  key={dot}
                  style={{ animationDelay: `${dot * 120}ms` }}
                  className="size-1.5 rounded-full bg-[var(--accent)]"
                />
              ))}
            </span>
          )}
        </div>
      )}

      {motion &&
        (kind === "click" || kind === "dblclick") &&
        activeCursor?.x !== undefined &&
        activeCursor.y !== undefined &&
        // Two rings, starting once the pointer has arrived.
        [0, 110].map((delay) => (
          <span
            key={`ripple-${activeCursor.timestamp}-${delay}`}
            style={{
              left: `${Math.round(activeCursor.x! * scale)}px`,
              top: `${Math.round(activeCursor.y! * scale)}px`,
              animationDelay: `${BROWSER_POINTER_GLIDE_MS + delay}ms`,
            }}
            className="mira-browser-ripple absolute size-10 rounded-full border-[3px] border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_28%,transparent)] opacity-0"
          />
        ))}

      {motion && kind === "scroll" && pointer && (
        <span
          key={`scroll-${activeCursor?.timestamp}`}
          style={{
            left: `${Math.round(pointer.x * scale) - 30}px`,
            top: `${Math.round(pointer.y * scale) - 16}px`,
          }}
          className={cn(
            "absolute flex size-6 items-center justify-center text-[var(--accent)]",
            (activeCursor?.deltaY ?? 1) < 0 && "rotate-180",
          )}
        >
          <ChevronsDown className="mira-browser-scroll-hint size-6" strokeWidth={2.25} />
        </span>
      )}

      {/* Stays mounted between steps so the next one glides from here. */}
      {pointer && (
        <div className="absolute inset-0">
          <BrowserAgentPointer
            x={Math.min(width, Math.max(0, Math.round(pointer.x * scale)))}
            y={Math.min(height, Math.max(0, Math.round(pointer.y * scale)))}
            stageWidth={width}
            stageHeight={height}
            kind={kind}
            pressKey={
              effectAlive && (activeCursor?.kind === "click" || activeCursor?.kind === "dblclick")
                ? activeCursor.timestamp
                : undefined
            }
            motion={motion}
            pulse={motion && thinking}
            label={label}
          />
        </div>
      )}
    </div>
  );
}
