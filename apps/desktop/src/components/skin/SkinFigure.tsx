import type { SkinFigure as SkinFigureSpec, SkinFigureState } from "@mira/ui-api";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  dwellDelay,
  figureAnimation,
  figureState,
  type FigureActivity,
} from "../../lib/skin-figure-state.ts";
import { useSkinRoam } from "../../lib/skin-roam.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { useSkinPresenceStore, watchPresence } from "../../store/skin-presence-store.ts";
import { findActiveSkin, useSkinStore } from "../../store/skin-store.ts";
import { MiraLogo } from "../ui/mira-logo.tsx";

/** How long the figure shows how a turn ended: celebrating, or upset. */
const OUTCOME_MS = 4000;
/** The message box figure's height in the compact layout. */
const COMPACT_HEIGHT = 56;
/** How long the figure takes to travel from the home page to the message box. */
const TRAVEL_MS = 300;

/**
 * Where and when the home figure left the page. The message box figure travels from there once;
 * remounted on the way, it carries on from where it was.
 */
let departure: { readonly rect: DOMRect; readonly at: number } | undefined;
/** How long after the last keystroke the user still counts as typing. */
const TYPING_MS = 2000;

/** The greeting already played; kept outside so switching sessions does not replay it. */
let greeted = 0;

function useFigure(slot: "composer.figure" | "home.figure"): SkinFigureSpec | undefined {
  const colorTheme = useSettingsStore((s) => s.colorTheme);
  return useSkinStore((s) => findActiveSkin(s.skins, colorTheme)?.slots?.[slot]);
}

/** Plays one strip of frames. Takes its full size before the image arrives, so nothing shifts. */
function Sprite({
  figure,
  state,
  scale,
}: {
  readonly figure: SkinFigureSpec;
  readonly state: SkinFigureState;
  readonly scale: number;
}) {
  const animation = figureAnimation(figure.states, state);
  const once = (state === "poke" || state === "greet") && figure.states[state] !== undefined;
  // The strip being replaced stays underneath while it fades out, so a change never flashes.
  const [strips, setStrips] = useState<{
    current: typeof animation;
    previous?: typeof animation | undefined;
  }>({ current: animation });
  if (strips.current.image !== animation.image) {
    setStrips({ current: animation, previous: strips.current });
  }
  const images = useSkinStore((s) => s.images);
  const styleOf = (strip: typeof animation, playOnce: boolean) => {
    const style: CSSProperties = { width: figure.width * scale, height: figure.height * scale };
    const image = images[strip.image];
    if (!image) return style;
    style.backgroundImage = `url("${image}")`;
    style.backgroundSize = `${strip.frames * 100}% 100%`;
    if (strip.frames > 1) {
      style.animation = `skin-figure ${strip.frames / strip.fps}s steps(${strip.frames}, jump-none) ${playOnce ? "forwards" : "infinite"}`;
    }
    return style;
  };
  const { previous } = strips;
  return (
    <>
      {previous && previous.image !== animation.image ? (
        <div
          key={previous.image}
          style={styleOf(previous, false)}
          className="skin-figure skin-figure-out absolute bottom-0 right-0 max-w-full"
          onAnimationEnd={(event) => {
            if (event.animationName === "skin-fade-out") setStrips({ current: animation });
          }}
        />
      ) : null}
      <div
        // A new strip starts from its first frame.
        key={animation.image}
        data-skin-figure={state}
        style={styleOf(animation, once)}
        className={`skin-figure max-w-full shrink-0${previous ? " skin-figure-in" : ""}`}
      />
    </>
  );
}

/** The departure still under way, if any. */
function travelling() {
  if (departure && Date.now() - departure.at >= TRAVEL_MS) departure = undefined;
  return departure;
}

/**
 * Moves and shrinks the element from where the home figure was. Transform only. The end is
 * measured on every frame, because the message box is still settling while the figure is under way.
 */
function travelFromHome(element: HTMLElement) {
  const box = element.parentElement;
  if (!box || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  let frame = 0;
  const step = () => {
    const from = travelling();
    // The parent has the element's place in the layout, without the element's own transform.
    const to = from && box.getBoundingClientRect();
    if (!from || !to || to.width === 0) {
      element.style.transform = "";
      return;
    }
    const left = (1 - (Date.now() - from.at) / TRAVEL_MS) ** 2;
    const scale = 1 + (from.rect.width / to.width - 1) * left;
    element.style.transformOrigin = "0 0";
    element.style.transform = `translate(${(from.rect.left - to.left) * left}px, ${(from.rect.top - to.top) * left}px) scale(${scale})`;
    frame = requestAnimationFrame(step);
  };
  step();
  return () => cancelAnimationFrame(frame);
}

/** Turns a one-shot animation off again after it has played. Does nothing if the skin lacks it. */
function usePlayOnce(figure: SkinFigureSpec, state: "poke" | "greet") {
  const [playing, setPlaying] = useState(false);
  const animation = figure.states[state];
  const duration = animation ? (animation.frames / animation.fps) * 1000 : 0;
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => setPlaying(false), duration);
    return () => clearTimeout(timer);
  }, [playing, duration]);
  return [playing, () => duration > 0 && setPlaying(true)] as const;
}

/** Holds a working animation for a moment, so quick tool calls do not make it flicker. */
function useDwell(next: SkinFigureState): SkinFigureState {
  const [shown, setShown] = useState(next);
  const since = useRef(Date.now());
  useEffect(() => {
    if (next === shown) return;
    const apply = () => {
      since.current = Date.now();
      setShown(next);
    };
    const delay = dwellDelay(shown, next, Date.now() - since.current);
    if (delay === 0) return apply();
    const timer = setTimeout(apply, delay);
    return () => clearTimeout(timer);
  }, [next, shown]);
  return dwellDelay(shown, next, Date.now() - since.current) > 0 ? shown : next;
}

type Motion = "squash" | "hop" | "cheer";

/** The character itself: it reacts to the pointer, and to messages being sent and finished. */
function Character({
  figure,
  waiting,
  failed,
  done,
  activity,
  typing,
  scale = 1,
  arriving,
}: {
  readonly scale?: number;
  /** Travel in from the home page, if the home figure has only just left. */
  readonly arriving?: boolean;
  readonly figure: SkinFigureSpec;
  readonly waiting?: boolean;
  readonly failed?: boolean;
  readonly done?: boolean;
  readonly activity?: FigureActivity | undefined;
  readonly typing?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const [motion, setMotion] = useState<Motion>();
  const [poked, poke] = usePlayOnce(figure, "poke");
  const [greeting, greet] = usePlayOnce(figure, "greet");
  const asleep = useSkinPresenceStore((s) => s.asleep);
  const greetings = useSkinPresenceStore((s) => s.greetings);
  const sentAt = useSkinPresenceStore((s) => s.sentAt);

  // Greet only once the strip is here, or it could be over before it shows.
  const greetingReady = useSkinStore(
    (s) => figure.states.greet !== undefined && s.images[figure.states.greet.image] !== undefined,
  );

  const element = useRef<HTMLDivElement>(null);
  // Roaming waits for the travel. On the first mount the home figure has not left yet.
  const [startAt] = useState(() =>
    arriving ? (travelling()?.at ?? Date.now()) + TRAVEL_MS : 0,
  );

  useLayoutEffect(() => {
    if (arriving && element.current) return travelFromHome(element.current);
  }, [arriving]);
  useEffect(watchPresence, []);
  useEffect(() => {
    if (greetings === greeted || !greetingReady) return;
    greeted = greetings;
    greet();
  }, [greetings, greetingReady]);
  useEffect(() => {
    // Also on mount: the first message of a new session remounts the figure.
    if (Date.now() - sentAt < 1000) setMotion("hop");
  }, [sentAt]);
  useEffect(() => {
    if (done) setMotion("cheer");
  }, [done]);

  const state = useDwell(
    figureState({
      waiting,
      failed,
      done,
      activity,
      poked,
      greeting,
      hovered,
      typing,
      sleeping: asleep,
    }),
  );
  const { roamer, flip, shown } = useSkinRoam(figure.states, state, startAt);

  return (
    // Moving along the box, travelling from home, reacting and facing each transform their own node.
    <div ref={roamer} className="skin-roamer max-w-full">
      {/* Decoration only: hidden from screen readers, out of the tab order, never takes focus. */}
      <div
        ref={element}
        aria-hidden="true"
        className="skin-character pointer-events-auto relative max-w-full select-none"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setMotion("squash");
          poke();
        }}
      >
        <div
          className="skin-motion"
          data-motion={motion}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setMotion(undefined);
          }}
        >
          <div ref={flip} className="skin-flip">
            <Sprite figure={figure} state={shown} scale={scale} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** The skin's character on the empty home page, or the logo. */
export function HomeFigure() {
  const figure = useFigure("home.figure");
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    departure = undefined;
    const node = element.current;
    if (!node) return;
    // Layout cleanups run while the node is still on the page.
    return () => {
      const rect = node.getBoundingClientRect();
      departure = { rect, at: Date.now() };
    };
  }, [figure]);
  if (!figure) return <MiraLogo className="mb-3 size-8 shrink-0" />;
  return (
    <div ref={element} className="skin-home-figure mb-3 max-w-full">
      <Character figure={figure} />
    </div>
  );
}

/** The skin's character on the message box. Mount with the session as `key`. */
export function ComposerFigure({
  home,
  activity,
  waiting,
  failed,
  answerId,
  draft,
  compact,
}: {
  /** The narrow layout, where the figure is smaller. */
  readonly compact?: boolean;
  /** The empty home page, which may have a figure of its own. */
  readonly home: boolean;
  /** Set while the turn, or a teammate, is running. */
  readonly activity: FigureActivity | undefined;
  readonly waiting: boolean;
  readonly failed: boolean;
  /** The last message, when it is a reply that completed normally. */
  readonly answerId: string | undefined;
  readonly draft: string;
}) {
  const figure = useFigure("composer.figure");
  const homeFigure = useFigure("home.figure");
  const slot = useSkinStore((s) => s.figureSlot);
  const running = activity !== undefined;
  const wasRunning = useRef(running);
  // The reply that was already there, so stopping or retracting a turn does not celebrate it again.
  const previousAnswer = useRef(running ? undefined : answerId);
  // Only a turn seen running here ends with a reaction, so an old failure is not replayed.
  const hasRun = useRef(running);
  const wasFailed = useRef(failed);
  const [celebrating, setCelebrating] = useState(false);
  const [upset, setUpset] = useState(false);
  const previousDraft = useRef(draft);
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (running) {
      hasRun.current = true;
      setCelebrating(false);
      return;
    }
    if (finished) setCelebrating(answerId !== undefined && answerId !== previousAnswer.current);
    previousAnswer.current = answerId;
  }, [running, answerId]);

  useEffect(() => {
    if (failed && !wasFailed.current && hasRun.current) setUpset(true);
    if (!failed) setUpset(false);
    wasFailed.current = failed;
  }, [failed]);

  useEffect(() => {
    if (!celebrating && !upset) return;
    const timer = setTimeout(() => {
      setCelebrating(false);
      setUpset(false);
    }, OUTCOME_MS);
    return () => clearTimeout(timer);
  }, [celebrating, upset]);

  useEffect(() => {
    if (previousDraft.current === draft) return;
    previousDraft.current = draft;
    setTyping(draft !== "");
    const timer = setTimeout(() => setTyping(false), TYPING_MS);
    return () => clearTimeout(timer);
  }, [draft]);

  if (!figure || (home && homeFigure)) return null;
  // Out of the flow, so it takes no height. In the slot it stands on whatever is docked above the
  // message box; without a message list it stands on the message box itself.
  const row = (
    <div className="pointer-events-none absolute inset-x-0 bottom-full z-[5] flex justify-end pr-6">
      <Character
        figure={figure}
        scale={compact ? Math.min(1, COMPACT_HEIGHT / figure.height) : 1}
        arriving={!home}
        waiting={waiting}
        failed={upset}
        done={celebrating && !running}
        activity={activity}
        typing={typing}
      />
    </div>
  );
  return slot ? createPortal(row, slot) : row;
}
