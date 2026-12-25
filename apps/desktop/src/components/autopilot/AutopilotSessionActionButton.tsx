import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { autopilotKey, useAutopilotStore } from "../../store/autopilot-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button, type ButtonProps } from "../ui/button.tsx";

/** Takes a managed session over, or hands a taken-over one back to Autopilot. */
export function AutopilotSessionActionButton({
  action,
  cwd,
  sessionId,
  children,
  ...buttonProps
}: {
  readonly action: "adopt" | "takeover";
  readonly cwd: string;
  readonly sessionId: string;
} & Pick<ButtonProps, "variant" | "className" | "children" | "aria-label">) {
  const { t } = useTranslation();
  const run = useAutopilotStore((s) => s[action]);
  const busy = useAutopilotStore((s) => s.busyCwd.includes(autopilotKey(cwd)));
  const connected = useSessionStore((s) => s.connectionState === "connected");

  const handleClick = async () => {
    try {
      await run(cwd, sessionId);
    } catch (err) {
      const title = t(
        action === "adopt" ? "autopilot.banner.adoptFailed" : "autopilot.banner.takeoverFailed",
      );
      toast.error(`${title}: ${formatUserError(err, t)}`);
    }
  };

  return (
    <Button
      size="sm"
      {...buttonProps}
      disabled={!connected || busy}
      onClick={() => void handleClick()}
    >
      {children}
    </Button>
  );
}
