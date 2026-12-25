import {
  findRunningAutopilotForSession,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { useSessionStore } from "../../store/session-store.ts";

/**
 * Restrained 1.5px Tesla Blue top guide line along the active chat pane while
 * Autopilot (AP) is driving the current session. No outer glow or box frame.
 */
export function AutopilotCockpitAura() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const active = useAutopilotStore(
    (s) => findRunningAutopilotForSession(s.byCwd, activeSessionId) !== null,
  );

  if (!active) return null;

  return (
    <div
      aria-hidden
      data-testid="autopilot-cockpit-aura"
      className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] overflow-hidden"
    >
      <div className="mira-ap-guide-line" />
    </div>
  );
}
