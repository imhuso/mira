import { create } from "zustand";

/** How long without any input before the figure falls asleep. */
export const AWAY_MS = 5 * 60_000;

/** What the user is doing, as far as the skin's figure cares. */
export const useSkinPresenceStore = create(() => ({
  asleep: false,
  /** Grows each time there is someone to greet: the app opening, or the user coming back. */
  greetings: 1,
  sentAt: 0,
}));

export function noteMessageSent(): void {
  useSkinPresenceStore.setState({ sentAt: Date.now() });
}

const INPUT_EVENTS = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
let watchers = 0;
let lastInput = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function sleepWhenAway(): void {
  const left = lastInput + AWAY_MS - Date.now();
  if (left > 0) timer = setTimeout(sleepWhenAway, left);
  else useSkinPresenceStore.setState({ asleep: true });
}

function onInput(): void {
  lastInput = Date.now();
  const { asleep, greetings } = useSkinPresenceStore.getState();
  if (!asleep) return;
  useSkinPresenceStore.setState({ asleep: false, greetings: greetings + 1 });
  sleepWhenAway();
}

/** Listens for input while a figure is on screen. */
export function watchPresence(): () => void {
  if (watchers++ === 0) {
    lastInput = Date.now();
    useSkinPresenceStore.setState({ asleep: false });
    for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { passive: true });
    sleepWhenAway();
  }
  return () => {
    if (--watchers > 0) return;
    for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput);
    clearTimeout(timer);
  };
}
