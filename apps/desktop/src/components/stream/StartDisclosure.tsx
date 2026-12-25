import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";

/** Collapsed-by-default section of a start prompt; its content mounts only once opened. */
export function StartDisclosure({
  id,
  showLabel,
  hideLabel,
  className,
  triggerClassName,
  children,
}: {
  readonly id: string;
  readonly showLabel: string;
  readonly hideLabel: string;
  readonly className?: string;
  readonly triggerClassName?: string;
  readonly children: ReactNode;
}) {
  const { open, toggle } = useStreamDisclosureItem(id, false);
  const presence = useDisclosurePresence(open);

  return (
    <div className={cn("flex min-w-0 flex-col", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className={cn(
          "touch-target inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] text-[11.5px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] ease-[var(--ease)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
          triggerClassName,
        )}
      >
        <span>{open ? hideLabel : showLabel}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-[120ms] ease-[var(--ease)]",
            open && "rotate-180",
          )}
          strokeWidth={1.5}
        />
      </button>
      <div className="ui-disclosure w-full min-w-0" data-open={open ? "true" : "false"}>
        <div className="ui-disclosure-inner min-w-0">{presence.mounted && children}</div>
      </div>
    </div>
  );
}
