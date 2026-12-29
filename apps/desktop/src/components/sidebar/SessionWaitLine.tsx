import { CircleAlert } from "lucide-react";

/** Subtitle of a thread that waits for the user; the icon and words carry it, not colour. */
export function SessionWaitLine({ text }: { readonly text: string }) {
  return (
    <span
      data-session-wait-reason="true"
      className="flex min-w-0 items-center gap-1 text-[11px] font-normal leading-[15px] text-[var(--fg-muted)]"
    >
      <CircleAlert className="size-3 shrink-0 text-[var(--warning)]" strokeWidth={1.5} aria-hidden />
      <span className="truncate">{text}</span>
    </span>
  );
}
