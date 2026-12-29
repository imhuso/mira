import {
  ChevronRight,
  FolderPlus,
  Loader2,
  Play,
  RotateCw,
  Unplug,
} from "lucide-react";
import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { formatKeybindingDisplay } from "../lib/keybindings.ts";
import { useIsCoarsePointer } from "../lib/layout-mode.ts";
import { openProjectFolder } from "../lib/project-actions.ts";
import { useRetryCountdown } from "../lib/use-retry-countdown.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { useProjectsStore } from "../store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { Button } from "./ui/button.tsx";
import { MiraLogo } from "./ui/mira-logo.tsx";
import { Kbd } from "./ui/tooltip.tsx";

/** Rounded icon tile that anchors disconnected / onboarding states (max 32x32). */
function HomeMark({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-3 flex size-8 items-center justify-center rounded-[8px] bg-[var(--surface)] text-[var(--fg-muted)] [&_svg]:size-4">
      {children}
    </div>
  );
}

/**
 * Empty-thread home: renders the canvas above the bottom-docked
 * Composer when a project is active, or full-height onboarding / auto-reconnect states otherwise.
 */
export const EmptyHome = memo(function EmptyHome({
  secretary = false,
}: {
  /** The secretary works across projects, so it needs no open folder. */
  readonly secretary?: boolean;
}) {
  const { t } = useTranslation();
  const keybindings = useKeybindingsStore((s) => s.bindings);
  const coarsePointer = useIsCoarsePointer();
  const connectionState = useSessionStore((s) => s.connectionState);
  const connectionError = useSessionStore((s) => s.connectionError);
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const reconnectAttempt = useSessionStore((s) => s.reconnectAttempt);
  const nextRetryAt = useSessionStore((s) => s.nextRetryAt);
  const wsUrl = useSessionStore((s) => s.wsUrl);
  const connect = useSessionStore((s) => s.connect);
  const customWsUrl = useSettingsStore((s) => s.customWsUrl);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const projects = useProjectsStore((s) => s.projects);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const [startPromptInfo, setStartPromptInfo] = useState<{
    readonly configured: boolean;
    readonly prompt: string | null;
  }>({ configured: false, prompt: null });
  const [startingWork, setStartingWork] = useState(false);
  const [showConnDetails, setShowConnDetails] = useState(false);
  const [showStartPrompt, setShowStartPrompt] = useState(false);

  const secondsLeft = useRetryCountdown(nextRetryAt);

  const hasActiveProject = Boolean(activeProject);
  const isCoreOffline =
    connectionState === "disconnected" ||
    (connectionState === "connecting" && reconnectAttempt > 0);

  useEffect(() => {
    setStartPromptInfo({ configured: false, prompt: null });
    setShowStartPrompt(false);
    if (isCoreOffline || !activeProject?.path) {
      return;
    }
    let cancelled = false;
    void getCoreClient()
      .query<
        { cwd: string },
        { configured: boolean; prompt: string | null }
      >({
        name: "commands.startPrompt",
        params: { cwd: activeProject.path },
      })
      .then((res) => {
        if (!cancelled && res) {
          setStartPromptInfo({
            configured: Boolean(res.configured && res.prompt),
            prompt: res.prompt ?? null,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStartPromptInfo({ configured: false, prompt: null });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isCoreOffline, activeProject?.path]);

  const handleStartWork = async () => {
    if (!activeProject?.path || startingWork) return;
    setStartingWork(true);
    try {
      const res = await getCoreClient().dispatch<
        { cwd: string },
        { sessionId?: string }
      >({
        name: "commands.startWork",
        payload: { cwd: activeProject.path },
      });
      if (res?.sessionId) {
        void selectSession(res.sessionId);
      }
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setStartingWork(false);
    }
  };

  let body;
  if (isCoreOffline) {
    const isRetryingNow = connectionState === "connecting";
    const statusSubtitle = isRetryingNow
      ? reconnectAttempt > 0
        ? t("home.reconnectingAttempt", { attempt: reconnectAttempt })
        : t("home.connectingSubtitle")
      : secondsLeft !== null && secondsLeft > 0
        ? t("home.autoRetryCountdown", {
            seconds: secondsLeft,
            attempt: Math.max(1, reconnectAttempt),
          })
        : t("home.disconnectedSubtitle");

    const diagnosticDetail =
      connectionError || (customWsUrl.trim() ? wsUrl : null);

    body = (
      <div className="mx-auto flex w-full max-w-[420px] flex-col items-center px-6 text-center">
        <HomeMark>
          {isRetryingNow ? (
            <Loader2 className="status-arc-spin" strokeWidth={1.5} />
          ) : (
            <Unplug strokeWidth={1.5} />
          )}
        </HomeMark>

        <h1 className="text-[19px] font-medium leading-7 tracking-[-0.02em] text-[var(--fg)]">
          {isRetryingNow
            ? t("home.reconnectingTitle")
            : t("home.disconnectedTitle")}
        </h1>

        <p
          role="status"
          aria-live="polite"
          className="mt-1.5 text-[13px] leading-5 text-[var(--fg-muted)] tabular-nums"
        >
          {statusSubtitle}
        </p>

        {diagnosticDetail && (
          <div className="mt-2.5 flex w-full flex-col items-center">
            <button
              type="button"
              aria-expanded={showConnDetails}
              onClick={() => setShowConnDetails((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                  showConnDetails && "rotate-90",
                )}
                strokeWidth={1.5}
              />
              <span>{t("home.connectionDetails")}</span>
            </button>
            <div
              className="ui-disclosure w-full"
              data-open={showConnDetails ? "true" : "false"}
              inert={!showConnDetails || undefined}
            >
              <div className="ui-disclosure-inner">
                <div className="mt-1.5 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-left font-mono text-[11px] leading-4.5 break-all text-[var(--fg-subtle)] select-text">
                  {diagnosticDetail}
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="mt-5 flex items-center justify-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={isRetryingNow}
            onClick={() => void connect(customWsUrl.trim() || undefined)}
          >
            <RotateCw
              className={isRetryingNow ? "status-arc-spin" : undefined}
              strokeWidth={1.5}
            />
            {t("composer.reconnectNow")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void openProjectFolder()}
          >
            <FolderPlus strokeWidth={1.5} />
            {t("home.openFolder")}
          </Button>
        </div>
      </div>
    );
  } else if (secretary) {
    body = (
      <div className="mx-auto flex w-full max-w-[440px] flex-col items-center px-6 text-center select-none">
        <MiraLogo className="mb-3 size-8 shrink-0" />
        <h1 className="text-[19px] font-medium leading-7 tracking-[-0.02em] text-[var(--fg)]">
          {t("secretary.emptyTitle")}
        </h1>
        <p className="mt-1.5 text-[13px] leading-5 text-[var(--fg-muted)]">
          {t("secretary.emptyHint")}
        </p>
      </div>
    );
  } else if (!hasActiveProject) {
    body = (
      <div className="mx-auto flex w-full max-w-[440px] flex-col items-center px-6 text-center">
        <MiraLogo className="mb-3 size-8 shrink-0" />
        <h1 className="text-[19px] font-medium leading-7 tracking-[-0.02em] text-[var(--fg)]">
          {t("home.noProjectTitle")}
        </h1>
        <p className="mt-1.5 text-[13px] leading-5 text-[var(--fg-muted)]">
          {t("home.noProjectHint")}
        </p>

        <button
          type="button"
          onClick={() => void openProjectFolder()}
          className="group mt-6 flex w-full cursor-pointer flex-col items-center rounded-[16px] border border-dashed border-[var(--border-strong)] bg-transparent px-6 py-7 transition-[border-color,background-color] duration-[120ms] hover:border-[var(--fg-subtle)] hover:bg-[var(--surface-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <span className="flex size-8 items-center justify-center rounded-[8px] bg-[var(--surface)] text-[var(--fg-muted)] transition-colors duration-[120ms] group-hover:text-[var(--fg)] [&_svg]:size-4">
            <FolderPlus strokeWidth={1.5} />
          </span>
          <span className="mt-3 flex items-center gap-2 text-[13px] font-medium text-[var(--fg)]">
            {t("home.openFolder")}
            {!coarsePointer && <Kbd>{formatKeybindingDisplay(keybindings.openFolder)}</Kbd>}
          </span>
          <span className="mt-1 text-[11.5px] text-[var(--fg-subtle)]">
            {t("home.dropHintIdle")}
          </span>
        </button>
      </div>
    );
  } else {
    body = (
      <div className="mx-auto flex w-full max-w-[840px] flex-col items-center px-6 text-center select-none">
        <MiraLogo className="mb-3 size-8 shrink-0" />
        <h1 className="text-[19px] font-medium leading-7 tracking-[-0.018em] text-[var(--fg)]">
          {t("stream.emptyTitle")}
        </h1>
        {connectionState === "connected" && modelEntries.length === 0 && (
          <div className="mt-4 flex max-w-[440px] flex-col items-center gap-2.5 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3.5 text-center shadow-[var(--shadow-card)]">
            <p className="text-[12.5px] leading-5 text-[var(--fg-muted)]">
              {t("models.defaultModelsNoProviderHint")}
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => openSettings("models")}
            >
              {t("stream.addModel")}
            </Button>
          </div>
        )}
        {startPromptInfo.configured && startPromptInfo.prompt && (
          <div className="mt-4 flex w-full max-w-[460px] flex-col items-center">
            <div className="flex items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={startingWork}
                onClick={() => void handleStartWork()}
              >
                <Play className="size-3.5" strokeWidth={1.5} />
                {startingWork
                  ? t("startWork.starting")
                  : t("startWork.button")}
              </Button>
              <button
                type="button"
                aria-expanded={showStartPrompt}
                onClick={() => setShowStartPrompt((v) => !v)}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
                    showStartPrompt && "rotate-90",
                  )}
                  strokeWidth={1.5}
                />
                <span>{t("startWork.previewPrompt")}</span>
              </button>
            </div>
            <div
              className="ui-disclosure w-full"
              data-open={showStartPrompt ? "true" : "false"}
              inert={!showStartPrompt || undefined}
            >
              <div className="ui-disclosure-inner">
                <div className="mt-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5 text-left text-[12px] leading-5 whitespace-pre-wrap text-[var(--fg-muted)] select-text">
                  {startPromptInfo.prompt}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="min-h-6 flex-[2]" />
      {body}
      <div className="min-h-6 flex-[3]" />
    </div>
  );
});
