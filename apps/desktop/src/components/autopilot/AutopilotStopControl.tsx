import { ListChecks, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  autopilotKey,
  type AutopilotStatusView,
  useAutopilotStore,
} from "../../store/autopilot-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button, type ButtonProps } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

/**
 * The one way to stop Autopilot: a menu offering "finish current work" or "stop now".
 * Without a menu `label` (next to the intake switch), or once finishing up, only
 * "stop now" is left, so the button acts directly.
 */
export function AutopilotStopControl({
  status,
  label,
  onStopped,
  ...buttonProps
}: {
  readonly status: AutopilotStatusView;
  readonly label?: string;
  readonly onStopped?: () => void;
} & Pick<ButtonProps, "variant" | "className">) {
  const { t } = useTranslation();
  const stop = useAutopilotStore((s) => s.stop);
  const busy = useAutopilotStore((s) => s.busyCwd.includes(autopilotKey(status.cwd)));
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const disabled = !connected || busy;

  const run = async (afterCurrent: boolean) => {
    try {
      const next = await stop(status.cwd, { afterCurrent });
      if (!next.enabled) onStopped?.();
    } catch (err) {
      toast.error(`${t("autopilot.start.stopFailed")}: ${formatUserError(err, t)}`);
    }
  };

  const icon = <Square className="!size-2.5" fill="currentColor" strokeWidth={1.5} />;

  if (label === undefined || status.draining) {
    return (
      <Button size="sm" {...buttonProps} disabled={disabled} onClick={() => void run(false)}>
        {icon}
        {t("autopilot.panel.stopNow")}
      </Button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          {...buttonProps}
          aria-label={t("autopilot.panel.stop")}
          disabled={disabled}
        >
          {icon}
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          className="[@media(pointer:coarse)]:h-11"
          onSelect={() => void run(true)}
        >
          <ListChecks strokeWidth={1.5} />
          {t("autopilot.panel.finishAfterCurrent")}
        </DropdownMenuItem>
        <DropdownMenuItem
          danger
          className="[@media(pointer:coarse)]:h-11"
          onSelect={() => void run(false)}
        >
          <Square strokeWidth={1.5} />
          {t("autopilot.panel.stopNow")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
