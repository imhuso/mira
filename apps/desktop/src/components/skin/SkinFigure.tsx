import type { SkinFigure as SkinFigureSpec, SkinFigureState } from "@mira/ui-api";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  dwellDelay,
  figureAnimation,
  figureState,
  type FigureActivity,
} from "../../lib/skin-figure-state.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { useSkinPresenceStore, watchPresence } from "../../store/skin-presence-store.ts";
import { findActiveSkin, useSkinStore } from "../../store/skin-store.ts";
import { MiraLogo } from "../ui/mira-logo.tsx";

/** How long the figure celebrates a finished turn. */
const DONE_MS = 4000;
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
}: {
  readonly figure: SkinFigureSpec;
  readonly state: SkinFigureState;
}) {
  const animation = figureAnimation(figure.states, state);
  const image = useSkinStore((s) => s.images[animation.image]);
  const once = (state === "poke" || state === "greet") && figure.states[state] !== undefined;
  const style: CSSProperties = { width: figure.width, height: figure.height };
  if (image) {
    style.backgroundImage = `url("${image}")`;
    style.backgroundSize = `${animation.frames * 100}% 100%`;
    if (animation.frames > 1) {
      style.animation = `skin-figure ${animation.frames / animation.fps}s steps(${animation.frames}, jump-none) ${once ? "forwards" : "infinite"}`;
    }
  }
  return (
    <div
      // A new strip starts from its first frame.
      key={animation.image}
      data-skin-figure={state}
      style={style}
      className="skin-figure max-w-full shrink-0"
    />
  );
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
}: {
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

  return (
    // Decoration only: hidden from screen readers, out of the tab order, and it never takes focus.
    <div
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
        <Sprite figure={figure} state={state} />
      </div>
    </div>
  );
}

/** The skin's character on the empty home page, or the logo. */
export function HomeFigure() {
  const figure = useFigure("home.figure");
  if (!figure) return <MiraLogo className="mb-3 size-8 shrink-0" />;
  return (
    <div className="skin-home-figure mb-3 max-w-full">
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
}: {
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
  const running = activity !== undefined;
  const wasRunning = useRef(running);
  // The reply that was already there, so stopping or retracting a turn does not celebrate it again.
  const previousAnswer = useRef(running ? undefined : answerId);
  const [celebrating, setCelebrating] = useState(false);
  const previousDraft = useRef(draft);
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (running) {
      setCelebrating(false);
      return;
    }
    if (finished) setCelebrating(answerId !== undefined && answerId !== previousAnswer.current);
    previousAnswer.current = answerId;
  }, [running, answerId]);

  useEffect(() => {
    if (!celebrating) return;
    const timer = setTimeout(() => setCelebrating(false), DONE_MS);
    return () => clearTimeout(timer);
  }, [celebrating]);

  useEffect(() => {
    if (previousDraft.current === draft) return;
    previousDraft.current = draft;
    setTyping(draft !== "");
    const timer = setTimeout(() => setTyping(false), TYPING_MS);
    return () => clearTimeout(timer);
  }, [draft]);

  if (!figure || (home && homeFigure)) return null;
  return (
    <div className="pointer-events-none -mb-1.5 flex justify-end pr-6">
      <Character
        figure={figure}
        waiting={waiting}
        failed={failed}
        done={celebrating && !running}
        activity={activity}
        typing={typing}
      />
    </div>
  );
}
