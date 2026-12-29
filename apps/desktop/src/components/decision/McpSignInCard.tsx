import { ExternalLink, KeyRound, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DecisionSurface } from "../../lib/approval-display.ts";
import { loginMcpServerRpc } from "../../lib/capabilities-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { Button } from "../ui/button.tsx";

/**
 * Sign-in to an MCP server the agent is waiting for. Core closes the decision itself once
 * the server connects, so a successful sign-in needs no reply from here.
 */
export function McpSignInCard({
  target,
  description,
  surface,
  onDismiss,
}: {
  readonly target: { readonly server: string; readonly cwd?: string };
  readonly description?: string;
  readonly surface: DecisionSurface;
  readonly onDismiss: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the latest attempt reports back: "open again" leaves the older one to time out.
  const attemptRef = useRef(0);
  useEffect(
    () => () => {
      attemptRef.current = -1;
    },
    [],
  );

  const signIn = async () => {
    const attempt = ++attemptRef.current;
    setWaiting(true);
    setError(null);
    try {
      await loginMcpServerRpc({
        name: target.server,
        ...(target.cwd ? { cwd: target.cwd } : {}),
      });
    } catch (err) {
      if (attemptRef.current !== attempt) return;
      setError(formatUserError(err, t));
      setWaiting(false);
    }
  };

  const dismiss = async () => {
    try {
      await onDismiss();
    } catch (err) {
      setError(formatUserError(err, t));
    }
  };

  return (
    <section
      data-testid="mcp-sign-in-card"
      aria-label={t("decision.mcpSignIn.title", { server: target.server })}
      className={
        surface === "sheet"
          ? "flex min-w-0 flex-col"
          : "flex min-w-0 flex-col overflow-hidden rounded-[16px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-composer)]"
      }
    >
      <div className="flex min-w-0 items-start gap-2.5 px-3.5 py-3">
        <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-[7px] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)]">
          <KeyRound className="size-3.5 text-[var(--brand)]" strokeWidth={1.65} />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="break-words text-[13px] font-medium leading-6 text-[var(--fg)]">
            {t("decision.mcpSignIn.title", { server: target.server })}
          </h3>
          {description && (
            <p className="whitespace-pre-line break-words text-[12.5px] leading-[19px] text-[var(--fg)]">
              {description}
            </p>
          )}
          <p role="status" className="text-[12px] leading-[18.5px] text-[var(--fg-muted)]">
            {waiting ? t("decision.mcpSignIn.waiting") : t("decision.mcpSignIn.hint")}
          </p>
          {error && (
            <p role="alert" className="break-words text-[12px] leading-[18.5px] text-[var(--danger)]">
              {t("decision.mcpSignIn.failed", { reason: error })}
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] px-3.5 py-2.5">
        <Button variant="ghost" className="touch-target" onClick={() => void dismiss()}>
          {t("decision.mcpSignIn.notNow")}
        </Button>
        <Button
          variant={waiting ? "secondary" : "primary"}
          className="touch-target"
          onClick={() => void signIn()}
        >
          {waiting ? <LoaderCircle className="animate-spin" /> : <ExternalLink />}
          {waiting
            ? t("decision.mcpSignIn.openAgain")
            : error
              ? t("decision.mcpSignIn.retry")
              : t("decision.mcpSignIn.signIn")}
        </Button>
      </div>
    </section>
  );
}
