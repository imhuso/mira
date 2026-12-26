import { useEffect, useState } from "react";

/**
 * Returns remaining whole seconds until `nextRetryAt` (updating every 250ms),
 * or `null` when no retry is scheduled.
 */
export function useRetryCountdown(nextRetryAt: number | null): number | null {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(() =>
    nextRetryAt !== null
      ? Math.max(1, Math.ceil((nextRetryAt - Date.now()) / 1000))
      : null,
  );

  useEffect(() => {
    if (nextRetryAt === null) {
      setSecondsLeft(null);
      return;
    }
    const update = () => {
      const remainingMs = nextRetryAt - Date.now();
      setSecondsLeft(remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0);
    };
    update();
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [nextRetryAt]);

  return secondsLeft;
}
