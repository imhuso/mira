import { cn } from "../../../lib/cn.ts";
import { Tooltip } from "../../ui/tooltip.tsx";

/** One truncated line whose full text shows on hover, keyboard focus or tap. */
export function HostingTruncatedText({
  text,
  testId,
  className,
}: {
  readonly text: string;
  readonly testId?: string;
  readonly className?: string;
}) {
  return (
    <Tooltip content={text} rich touchPopover contentClassName="max-w-[320px] break-words">
      {/* Above the row's jump target, so it can be focused and tapped. */}
      <button
        type="button"
        data-testid={testId}
        className={cn(
          "relative z-[1] block max-w-full cursor-default truncate rounded-[4px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]",
          className,
        )}
      >
        {text}
      </button>
    </Tooltip>
  );
}
