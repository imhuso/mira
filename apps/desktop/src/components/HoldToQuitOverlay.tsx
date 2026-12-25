import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isTauriEnvironment } from "../lib/core-client.ts";
import {
  HOLD_TO_QUIT_DURATION_MS,
  HoldToQuitController,
  isQuitShortcutKeyDown,
  isQuitShortcutReleaseKey,
  type HoldToQuitSnapshot,
} from "../lib/hold-to-quit.ts";
import { isMacPlatform } from "../lib/keybindings.ts";
import { holdQuitDesktopApp } from "../lib/tray-bridge.ts";
import { usePresence } from "../lib/use-ui-motion.ts";

const RING_SIZE = 15;
const RING_STROKE = 1.8;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function HoldToQuitOverlay() {
  const { t } = useTranslation();
  const isMac = useMemo(() => isMacPlatform(), []);
  const shortcutLabel = isMac ? "⌘Q" : "Ctrl+Q";

  const [snapshot, setSnapshot] = useState<HoldToQuitSnapshot>({
    phase: "hidden",
    progress: 0,
    visible: false,
  });
  const { mounted, closing } = usePresence(snapshot.visible, 130);
  const lastProgressRef = useRef(0);
  if (snapshot.visible) {
    lastProgressRef.current = snapshot.progress;
  } else if (snapshot.phase === "completed") {
    lastProgressRef.current = 1;
  }

  const controllerRef = useRef<HoldToQuitController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new HoldToQuitController({
      onChange: (next) => setSnapshot(next),
      onComplete: () => {
        void holdQuitDesktopApp();
      },
    });
  }

  useEffect(() => {
    const controller = controllerRef.current!;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && controller.snapshot().visible) {
        e.preventDefault();
        controller.cancel();
        return;
      }
      if (isQuitShortcutKeyDown(e, isMac)) {
        e.preventDefault();
        if (!e.repeat) {
          controller.pressStart(performance.now());
        }
        return;
      }
      if (controller.snapshot().phase === "holding") {
        controller.release();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (isQuitShortcutReleaseKey(e, isMac)) {
        controller.release();
      }
    };

    const onBlur = () => {
      controller.cancel();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);

    let unlistenDown: (() => void) | null = null;
    let unlistenUp: (() => void) | null = null;
    let cancelled = false;

    if (isTauriEnvironment()) {
      void listen<{ repeat?: boolean }>("app:quit-key-down", (ev) => {
        if (cancelled) return;
        if (!ev.payload?.repeat) {
          controller.pressStart(performance.now());
        }
      }).then((fn) => {
        if (cancelled) fn();
        else unlistenDown = fn;
      });

      void listen("app:quit-key-up", () => {
        if (cancelled) return;
        controller.release();
      }).then((fn) => {
        if (cancelled) fn();
        else unlistenUp = fn;
      });
    }

    return () => {
      cancelled = true;
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      unlistenDown?.();
      unlistenUp?.();
    };
  }, [isMac]);

  useEffect(() => {
    if (!snapshot.visible) {
      return;
    }
    const controller = controllerRef.current!;
    let rafId = 0;

    const frame = () => {
      const next = controller.tick(performance.now());
      if (next.visible) {
        rafId = window.requestAnimationFrame(frame);
      }
    };
    rafId = window.requestAnimationFrame(frame);

    const intervalId = window.setInterval(() => {
      controller.tick(performance.now());
    }, 16);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearInterval(intervalId);
    };
  }, [snapshot.visible]);

  if (!mounted) {
    return null;
  }

  const displayProgress = snapshot.visible
    ? snapshot.progress
    : lastProgressRef.current;
  const dashOffset = RING_CIRCUMFERENCE * (1 - displayProgress);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={t("quit.ariaLabel")}
      className="pointer-events-none fixed inset-x-0 top-14 z-[100] flex justify-center px-4 select-none"
    >
      <div
        data-closing={closing ? "true" : undefined}
        className="ui-pop ui-menu-surface flex items-center gap-2 rounded-full border border-[var(--border-strong)] px-3.5 py-1.5"
      >
        <svg
          width={RING_SIZE}
          height={RING_SIZE}
          viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
          className="shrink-0 -rotate-90"
          aria-hidden
        >
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke="var(--border-strong)"
            strokeWidth={RING_STROKE}
          />
          <circle
            key={snapshot.phase === "holding" ? "holding" : "idle"}
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke="var(--brand)"
            strokeWidth={RING_STROKE}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={snapshot.phase === "completed" ? 0 : dashOffset}
            className={snapshot.phase === "holding" ? "hold-to-quit-ring" : undefined}
            style={
              {
                "--hold-ring-c": RING_CIRCUMFERENCE,
                "--hold-ring-ms": `${HOLD_TO_QUIT_DURATION_MS}ms`,
              } as React.CSSProperties
            }
          />
        </svg>

        <span className="text-[12.5px] font-medium tracking-[-0.005em] text-[var(--fg)]">
          {t("quit.holdLabel", { shortcut: shortcutLabel })}
        </span>
      </div>
    </div>
  );
}
