import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { DisclosurePresence } from "../ui/disclosure.tsx";

/** Expandable row of the storage page. */
export function StorageDisclosure({
  summary,
  children,
}: {
  readonly summary: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-[var(--border)] first:border-t-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
      >
        <span className="min-w-0 flex-1">{summary}</span>
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
          strokeWidth={1.5}
        />
      </button>
      <div className="ui-disclosure" data-open={open}>
        <div className="ui-disclosure-inner" inert={!open || undefined}>
          <DisclosurePresence open={open}>
            <div className="px-4 pb-3">{children}</div>
          </DisclosurePresence>
        </div>
      </div>
    </div>
  );
}
