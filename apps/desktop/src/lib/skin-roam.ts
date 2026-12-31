import { SKIN_WORK_STATES, type SkinFigure, type SkinFigureState } from "@mira/ui-api";
import { useEffect, useRef, useState } from "react";
import { figureAnimation } from "./skin-figure-state.ts";

/** Pixels per second, the same in a window of any width. */
export const ROAM_SPEED = 70;
/** How far from either end of the message box the figure turns around. */
export const ROAM_MARGIN = 24;
/** A longer gap between two frames (the window was hidden or busy) counts as this much. */
const MAX_STEP_S = 0.05;

/** How long the figure stands where it is when work is stopped, before it walks back. */
export const STOP_PAUSE_MS = 1000;

/** Going from one of these straight to a calm state means the work was stopped. */
const BUSY: ReadonlySet<SkinFigureState> = new Set<SkinFigureState>([
  ...SKIN_WORK_STATES,
  "waiting",
]);

/** The states that let the figure walk back to its place; in all others it stays where it is. */
const CALM: ReadonlySet<SkinFigureState> = new Set<SkinFigureState>([
  "idle",
  "typing",
  "sleeping",
  "hover",
  "greet",
]);

export interface RoamPosition {
  /** Distance to the left of the figure's own place at the right end. */
  readonly x: number;
  readonly direction: "left" | "right";
}

const HOME: RoamPosition = { x: 0, direction: "left" };

/** `roam` goes back and forth over `range`; `return` walks to the right until home. */
export function roamStep(
  { x, direction }: RoamPosition,
  mode: "roam" | "return",
  seconds: number,
  range: number,
): RoamPosition {
  if (range <= 0) return HOME;
  const distance = ROAM_SPEED * seconds;
  const from = Math.min(x, range);
  if (mode === "return") {
    return from > distance ? { x: from - distance, direction: "right" } : HOME;
  }
  const next = from + (direction === "left" ? distance : -distance);
  if (next >= range) return { x: range, direction: "right" };
  if (next <= 0) return HOME;
  return { x: next, direction };
}

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)");

/**
 * Moves `roamer` along its parent and turns `flip` to face the way it goes. Both are changed
 * directly, with transforms only, so a frame costs neither a render nor a layout.
 */
export function useSkinRoam(
  states: SkinFigure["states"],
  state: SkinFigureState,
  /** No movement before this time (`Date.now`), while the figure travels from the home page. */
  startAt: number,
) {
  const roamer = useRef<HTMLDivElement>(null);
  const flip = useRef<HTMLDivElement>(null);
  const position = useRef(HOME);
  const [away, setAway] = useState(false);
  const [still, setStill] = useState(() => reducedMotion()?.matches ?? false);

  useEffect(() => {
    const query = reducedMotion();
    if (!query?.addEventListener) return;
    const change = () => setStill(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);

  const [previous, setPrevious] = useState(state);
  const [paused, setPaused] = useState(false);
  if (previous !== state) {
    setPrevious(state);
    if (!CALM.has(state)) setPaused(false);
    else if (BUSY.has(previous)) setPaused(true);
  }
  useEffect(() => {
    if (!paused) return;
    const timer = setTimeout(() => setPaused(false), STOP_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [paused]);

  const mode = still
    ? "stay"
    : figureAnimation(states, state).roam
      ? "roam"
      : away && !paused && CALM.has(state)
        ? "return"
        : "stay";
  /** What the sprite shows: walking home uses the running strip. */
  const shown: SkinFigureState = mode === "return" ? "running" : state;
  const facing = figureAnimation(states, shown).facing ?? "right";

  useEffect(() => {
    const node = roamer.current;
    const row = node?.parentElement;
    if (!node || !row) return;
    if (still) {
      position.current = HOME;
      setAway(false);
    }
    const measure = () => row.clientWidth - node.offsetWidth - 2 * ROAM_MARGIN;
    let range = measure();
    const apply = () => {
      const { x, direction } = position.current;
      node.style.transform = x > 0 ? `translateX(${-x}px)` : "";
      if (flip.current) {
        flip.current.style.transform =
          mode !== "stay" && direction !== facing ? "scaleX(-1)" : "";
      }
    };
    apply();

    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => {
            range = measure();
            const { x, direction } = position.current;
            position.current = { x: Math.max(0, Math.min(x, range)), direction };
            apply();
          });
    observer?.observe(row);
    observer?.observe(node);
    if (mode === "stay") return () => observer?.disconnect();

    let last: number | undefined;
    let wasAway = position.current.x > 0;
    let frame = requestAnimationFrame(function step(now) {
      const seconds = last === undefined ? 0 : Math.min((now - last) / 1000, MAX_STEP_S);
      last = now;
      if (!document.hidden && Date.now() >= startAt) {
        position.current = roamStep(position.current, mode, seconds, range);
        apply();
        if (position.current.x > 0 !== wasAway) {
          wasAway = !wasAway;
          setAway(wasAway);
        }
      }
      frame = requestAnimationFrame(step);
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [mode, facing, still, startAt]);

  return { roamer, flip, shown };
}
