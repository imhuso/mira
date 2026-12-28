import { useEffect, useRef, useState } from "react";
import type { ComposerCompletionResult } from "@mira/ui-api";
import { getCoreClient } from "../store/session-store.ts";

export interface ShownCompletion {
  /** Text up to the caret the suggestion was made for. */
  readonly before: string;
  readonly suffix: string;
}

/** Text up to the caret when a suggestion can go there: right after a letter, at the end of a line. */
export function completionContext(text: string, caret: number): string | null {
  const next = text[caret];
  if (next !== undefined && next !== "\n") return null;
  const before = text.slice(0, caret);
  return /[\p{L}\p{M}]$/u.test(before) ? before : null;
}

/** What is left of a suggestion after the user typed part of it. */
export function remainingSuffix(shown: ShownCompletion | null, before: string | null): string | null {
  if (!shown || before === null || !before.startsWith(shown.before)) return null;
  const typed = before.slice(shown.before.length);
  if (!shown.suffix.toLowerCase().startsWith(typed.toLowerCase())) return null;
  return shown.suffix.slice(typed.length) || null;
}

/** Languages written without spaces get none after an accepted word. */
export function needsTrailingSpace(suffix: string): boolean {
  return !/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]$/.test(suffix);
}

/**
 * Whether a key typed right after an accepted word takes the place of the space added there: a
 * space, closing punctuation, or a hyphen.
 */
export function replacesAddedSpace(key: string): boolean {
  return /^[-.,;:!?)\]} ]$/.test(key);
}

/** After a failure (e.g. a remote device without permission) do not ask on every keystroke. */
const RETRY_AFTER_MS = 30_000;

/** The suggested rest of the word at the caret. One request runs at a time; only the newest waits. */
export function useWordCompletion(text: string, caret: number, enabled: boolean): string | null {
  const before = enabled ? completionContext(text, caret) : null;
  const [shown, setShown] = useState<ShownCompletion | null>(null);
  const wanted = useRef<string | null>(null);
  const busy = useRef(false);
  const pausedUntil = useRef(0);

  useEffect(() => {
    wanted.current = before;
    if (before === null || busy.current) return;
    const run = async () => {
      busy.current = true;
      try {
        let asked: string | null = null;
        while (wanted.current !== null && wanted.current !== asked && Date.now() >= pausedUntil.current) {
          asked = wanted.current;
          const { suffix } = await getCoreClient().query<{ before: string }, ComposerCompletionResult>({
            name: "prompt.complete",
            params: { before: asked },
          });
          const answered = asked;
          if (suffix) setShown({ before: answered, suffix });
          else setShown((prev) => (prev?.before === answered ? null : prev));
        }
      } catch {
        pausedUntil.current = Date.now() + RETRY_AFTER_MS;
      } finally {
        busy.current = false;
      }
    };
    void run();
  }, [before]);

  useEffect(
    () => () => {
      wanted.current = null;
    },
    [],
  );

  return remainingSuffix(shown, before);
}
