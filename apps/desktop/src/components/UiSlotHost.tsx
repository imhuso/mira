import type { UiSlotKind } from "@mira/ui-api";
import { AlertCircle, RotateCw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useEffect, useState } from "react";
import { i18n } from "../i18n/index.ts";
import {
  getSlotRenderers,
  subscribeSlotRegistry,
  type UiSlotRendererEntry,
} from "../lib/ui-slots.ts";
import { Button } from "./ui/button.tsx";

interface SlotBoundaryState {
  readonly error: Error | null;
}

class SlotErrorBoundary extends Component<
  { readonly title: string; readonly children: ReactNode },
  SlotBoundaryState
> {
  override state: SlotBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): SlotBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[mira:slot:${this.props.title}] render error`, error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }
    return (
      <div
        role="alert"
        data-testid="slot-error-fallback"
        className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--fg-muted)]"
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          <AlertCircle className="size-3.5 shrink-0 text-[var(--danger)]" strokeWidth={1.5} />
          <span className="truncate">
            {i18n.t("settings.plugins.slotCrashed", { title: this.props.title })}
          </span>
        </span>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => this.setState({ error: null })}
        >
          <RotateCw className="size-3" strokeWidth={1.5} />
          <span>{i18n.t("common.retry")}</span>
        </Button>
      </div>
    );
  }
}

/**
 * Renders all plugin-contributed UI renderers registered for `slot`, isolating
 * each entry inside its own ErrorBoundary so a crashing plugin never affects
 * sibling slots or the host UI.
 */
export function UiSlotHost({
  slot,
  slotProps,
}: {
  readonly slot: UiSlotKind;
  readonly slotProps?: Record<string, unknown>;
}) {
  const [items, setItems] = useState<readonly UiSlotRendererEntry[]>(() =>
    getSlotRenderers(slot),
  );

  useEffect(() => {
    setItems(getSlotRenderers(slot));
    return subscribeSlotRegistry(() => {
      setItems(getSlotRenderers(slot));
    });
  }, [slot]);

  if (items.length === 0) return null;

  return (
    <div data-testid={`ui-slot-host-${slot}`} className="space-y-1.5">
      {items.map((entry) => {
        const SlotComponent = entry.Component;
        return (
          <SlotErrorBoundary key={entry.id} title={entry.title}>
            <SlotComponent {...(slotProps ?? {})} />
          </SlotErrorBoundary>
        );
      })}
    </div>
  );
}
