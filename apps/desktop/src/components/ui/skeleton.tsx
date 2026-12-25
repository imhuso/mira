import { cn } from "../../lib/cn.ts";

export function Skeleton({ className }: { readonly className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "animate-pulse rounded-[6px] bg-[var(--surface)]",
        className,
      )}
    />
  );
}

/** Calm code/document skeleton shown only after 300ms delayed loading threshold. */
export function CodeSkeleton({
  lines = 7,
  className,
}: {
  readonly lines?: number;
  readonly className?: string;
}) {
  const widths = ["w-2/5", "w-4/5", "w-3/5", "w-11/12", "w-1/2", "w-3/4", "w-2/3"];
  return (
    <div
      role="status"
      aria-busy="true"
      className={cn("ui-fade-in flex flex-col gap-2.5 px-5 py-5", className)}
    >
      {Array.from({ length: lines }, (_, idx) => (
        <Skeleton
          key={idx}
          className={cn("h-3", widths[idx % widths.length])}
        />
      ))}
    </div>
  );
}

/** Compact list skeleton for searchable modals & sidebars after 300ms threshold. */
export function ListSkeleton({
  rows = 5,
  className,
}: {
  readonly rows?: number;
  readonly className?: string;
}) {
  const widths = ["w-3/5", "w-4/5", "w-1/2", "w-2/3", "w-3/4"];
  return (
    <div
      role="status"
      aria-busy="true"
      className={cn("ui-fade-in flex flex-col gap-1.5 px-3 py-2.5", className)}
    >
      {Array.from({ length: rows }, (_, idx) => (
        <div
          key={idx}
          className="flex h-8 items-center gap-2.5 rounded-[7px] px-2"
        >
          <Skeleton className="size-3.5 shrink-0 rounded-[4px]" />
          <Skeleton className={cn("h-3", widths[idx % widths.length])} />
        </div>
      ))}
    </div>
  );
}
