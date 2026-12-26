import type { ReactNode } from "react";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";

/**
 * Lazily mounts `children` while a `.ui-disclosure` section is open and keeps them
 * mounted until the collapse transition finishes, so collapsing never snaps away.
 * Use inside an existing `.ui-disclosure-inner` when the open flag is per-item in a
 * list (hooks cannot be called inside `.map`).
 */
export function DisclosurePresence({
  open,
  children,
}: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const presence = useDisclosurePresence(open);
  return presence.mounted ? children : null;
}
