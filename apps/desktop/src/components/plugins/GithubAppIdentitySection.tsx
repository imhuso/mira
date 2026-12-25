import type { UiEvent } from "@mira/ui-api";
import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Input } from "../ui/input.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";

/** `github.app.status` result (subset this section renders). */
interface GithubAppStatusView {
  readonly configured: boolean;
  readonly appId?: string;
  readonly hasPrivateKey: boolean;
  readonly tokenAvailable: boolean;
  readonly botLogin?: string;
  readonly appSettingsUrl?: string;
  readonly repositories?: readonly string[];
  readonly rateLimit?: { readonly limit: number; readonly remaining: number; readonly resetAt: string };
  readonly pendingConnect?: { readonly mode: "create" | "install"; readonly url: string };
  readonly lastError?: string;
}

interface GithubAppConnectView {
  readonly url: string;
}

interface GithubAppUpdatedPayload {
  readonly connect?: { readonly outcome: string; readonly error?: string };
}

type Phase = "loading" | "none" | "created" | "pending" | "connected";

function phaseOf(status: GithubAppStatusView | null): Phase {
  if (!status) return "loading";
  if (status.pendingConnect) return "pending";
  if (status.configured) return "connected";
  return status.appId && status.hasPrivateKey ? "created" : "none";
}

const TONE: Record<Phase, StatusTone> = {
  loading: "idle",
  none: "idle",
  created: "waiting",
  pending: "running",
  connected: "ok",
};

/**
 * "GitHub identity" block of the GitHub Issues plugin settings: lets the user
 * create and install a private GitHub App so Mira's GitHub traffic uses the App's
 * own quota instead of their personal credentials.
 */
export function GithubAppIdentitySection() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<GithubAppStatusView | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(
        await getCoreClient().query<Record<string, never>, GithubAppStatusView>({
          name: "github.app.status",
          params: {},
        }),
      );
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  }, [t]);

  useEffect(() => {
    void load();
    return getCoreClient().onEvent((event: UiEvent) => {
      if (event.topic !== "github.app.updated") return;
      const outcome = (event.payload as GithubAppUpdatedPayload | undefined)?.connect;
      if (outcome?.outcome === "completed") {
        toast.success(t("settings.plugins.githubAppPanel.connected"));
      } else if (outcome?.outcome === "failed") {
        toast.error(formatUserError(outcome.error ?? "", t));
      } else if (outcome?.outcome === "expired") {
        toast.error(t("settings.plugins.githubAppPanel.expired"));
      }
      void load();
    });
  }, [load, t]);

  const connect = async () => {
    setBusy(true);
    try {
      const trimmed = name.trim();
      const res = await getCoreClient().dispatch<
        { name?: string; openBrowser: boolean },
        GithubAppConnectView
      >({
        name: "github.app.connect",
        payload: { ...(trimmed ? { name: trimmed } : {}), openBrowser: false },
      });
      await openExternalUrl(res.url);
      await load();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await getCoreClient().dispatch({ name: "github.app.clear", payload: {} });
      setConfirmDisconnect(false);
      await load();
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const phase = phaseOf(status);
  const k = "settings.plugins.githubAppPanel";
  const rate = status?.rateLimit;

  const title =
    phase === "connected"
      ? (status?.botLogin ?? t(`${k}.state.connected`))
      : t(`${k}.state.${phase}`);
  const description =
    phase === "connected"
      ? [
          t(`${k}.repositories`, { count: status?.repositories?.length ?? 0 }),
          rate
            ? t(`${k}.quota`, {
                remaining: rate.remaining.toLocaleString(),
                limit: rate.limit.toLocaleString(),
                time: new Date(rate.resetAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              })
            : (status?.lastError && formatUserError(status.lastError, t)) || undefined,
        ]
          .filter(Boolean)
          .join(" · ")
      : phase === "loading"
        ? ""
        : t(`${k}.description.${phase}`);

  return (
    <section className="space-y-2" data-testid="github-app-identity">
      <div>
        <h4 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">{t(`${k}.title`)}</h4>
        <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">{t(`${k}.hint`)}</p>
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div className="flex min-h-[60px] items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--fg)]">
              <StatusDot tone={TONE[phase]} size="sm" />
              <span className="truncate">{title}</span>
            </div>
            <div className="mt-0.5 min-h-[18px] text-[12px] text-[var(--fg-muted)]">{description}</div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {phase === "pending" && status?.pendingConnect && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void openExternalUrl(status.pendingConnect!.url)}
              >
                <ExternalLink />
                {t(`${k}.reopen`)}
              </Button>
            )}
            {phase === "created" && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void connect()}>
                {t(`${k}.finishInstall`)}
              </Button>
            )}
            {phase === "connected" && (
              <>
                {status?.appSettingsUrl && (
                  <Button
                    size="sm"
                    variant="secondary"
                    title={t(`${k}.manageHint`)}
                    onClick={() => void openExternalUrl(status.appSettingsUrl!)}
                  >
                    <ExternalLink />
                    {t(`${k}.manage`)}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  {t(`${k}.disconnect`)}
                </Button>
              </>
            )}
          </div>
        </div>
        {phase === "none" && (
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-[var(--fg)]">{t(`${k}.nameLabel`)}</div>
              <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">{t(`${k}.nameHint`)}</div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Input
                className="w-[200px]"
                value={name}
                maxLength={34}
                placeholder={t(`${k}.namePlaceholder`)}
                aria-label={t(`${k}.nameLabel`)}
                onChange={(e) => setName(e.target.value)}
              />
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void connect()}>
                {t(`${k}.connect`)}
              </Button>
            </div>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirmDisconnect}
        title={t(`${k}.disconnectTitle`)}
        description={t(`${k}.disconnectDescription`)}
        confirmLabel={t(`${k}.disconnect`)}
        cancelLabel={t("common.cancel")}
        busy={busy}
        onConfirm={() => void disconnect()}
        onCancel={() => setConfirmDisconnect(false)}
      />
    </section>
  );
}
