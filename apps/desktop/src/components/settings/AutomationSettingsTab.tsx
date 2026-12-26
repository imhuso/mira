import { formatTokenCount } from "@mira/ui-api";
import { Check, ChevronRight, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { useConfigKeyWritable } from "../../lib/use-config-key-writable.ts";
import { useAutomationsStore } from "../../store/automations-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { AutomationsPanel } from "../automations/AutomationsPanel.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";
import { DriverTakeoverSection } from "./DriverTakeoverSection.tsx";

interface HookMetricsView {
  readonly id: string;
  readonly label: string;
  readonly phase: "tool.before" | "session.before";
  readonly failMode: "open" | "closed";
  readonly calls: number;
  readonly blocks: number;
  readonly failures: number;
  readonly totalDurationMs: number;
  readonly lastError?: string;
}

interface HookVerdictView {
  readonly allow: boolean;
  readonly reason?: string;
}

const DEFAULT_CACHE_READ_WEIGHT = 0.1;
const DEFAULT_CACHE_WRITE_WEIGHT = 1.25;

function resolveStoredWeight(value: unknown, defaultVal: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value === defaultVal ? null : value;
}

function parseWeightInput(
  raw: string,
  defaultVal: number,
  fallbackSaved: number | null,
):
  | { readonly valid: true; readonly value: number | null }
  | { readonly valid: false; readonly revertTo: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, revertTo: fallbackSaved !== null ? String(fallbackSaved) : "" };
  }
  return { valid: true, value: num === defaultVal ? null : num };
}

export function AutomationSettingsTab({
  onOpenSession,
}: {
  readonly onOpenSession?: (sessionId: string) => void;
} = {}) {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const selectSession = useSessionStore((s) => s.selectSession);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  // Budget keys are not remote-preference keys: a paired phone may read them but
  // only the Mac may write them, so gate each control by its own key.
  const canSetGlobalBudget = useConfigKeyWritable("automations.maxTokensPerDay");
  const canSetBudgetWeights = useConfigKeyWritable("automations.budgetWeights");
  const canListHooks = useCommandAllowed("hook.list");
  const canTestHook = useCommandAllowed("hook.test");

  const [hooks, setHooks] = useState<readonly HookMetricsView[]>([]);
  const [loading, setLoading] = useState(false);

  const [testCommand, setTestCommand] = useState("");
  const [testingHook, setTestingHook] = useState(false);
  const [testResult, setTestResult] = useState<HookVerdictView | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [inAutomationDetail, setInAutomationDetail] = useState(false);

  const globalBudget = useAutomationsStore((s) => s.budget?.global);
  const refreshAutomations = useAutomationsStore((s) => s.refresh);
  const [globalMaxTokensInput, setGlobalMaxTokensInput] = useState("");
  const [savedGlobalMaxTokens, setSavedGlobalMaxTokens] = useState<number | null>(null);
  const [cacheReadWeightInput, setCacheReadWeightInput] = useState("");
  const [savedCacheReadWeight, setSavedCacheReadWeight] = useState<number | null>(null);
  const [cacheWriteWeightInput, setCacheWriteWeightInput] = useState("");
  const [savedCacheWriteWeight, setSavedCacheWriteWeight] = useState<number | null>(null);
  const [showBudgetBreakdown, setShowBudgetBreakdown] = useState(false);
  const [showBudgetWeights, setShowBudgetWeights] = useState(false);
  const [showHookTester, setShowHookTester] = useState(false);

  const loadGlobalBudgetConfig = useCallback(async () => {
    if (connectionState !== "connected") return;
    try {
      const [limitRes, weightsRes] = await Promise.all([
        getCoreClient().query<{ key: string }, { value?: number | null }>({
          name: "config.get",
          params: { key: "automations.maxTokensPerDay" },
        }),
        getCoreClient().query<
          { key: string },
          { value?: { cacheRead?: number; cacheWrite?: number } | null }
        >({
          name: "config.get",
          params: { key: "automations.budgetWeights" },
        }),
      ]);
      const val =
        typeof limitRes?.value === "number" &&
        Number.isFinite(limitRes.value) &&
        limitRes.value >= 1
          ? Math.floor(limitRes.value)
          : null;
      setSavedGlobalMaxTokens(val);
      setGlobalMaxTokensInput(val !== null ? String(val) : "");

      const nextCacheRead = resolveStoredWeight(
        weightsRes?.value?.cacheRead,
        DEFAULT_CACHE_READ_WEIGHT,
      );
      const nextCacheWrite = resolveStoredWeight(
        weightsRes?.value?.cacheWrite,
        DEFAULT_CACHE_WRITE_WEIGHT,
      );
      setSavedCacheReadWeight(nextCacheRead);
      setCacheReadWeightInput(nextCacheRead !== null ? String(nextCacheRead) : "");
      setSavedCacheWriteWeight(nextCacheWrite);
      setCacheWriteWeightInput(nextCacheWrite !== null ? String(nextCacheWrite) : "");
      if (nextCacheRead !== null || nextCacheWrite !== null) {
        setShowBudgetWeights(true);
      }
    } catch {
      // Ignore transient query errors
    }
  }, [connectionState]);

  useEffect(() => {
    void loadGlobalBudgetConfig();
    if (connectionState !== "connected") return;
    const unsub = getCoreClient().subscribe("config.updated", (payload) => {
      const rec = payload as { key?: string } | undefined;
      if (
        rec?.key === "automations.maxTokensPerDay" ||
        rec?.key === "automations.budgetWeights" ||
        rec?.key === "automations.budgetWeights.cacheRead" ||
        rec?.key === "automations.budgetWeights.cacheWrite"
      ) {
        void loadGlobalBudgetConfig();
      }
    });
    return () => unsub();
  }, [connectionState, loadGlobalBudgetConfig]);

  const commitGlobalMaxTokens = async () => {
    if (connectionState !== "connected" || !canSetGlobalBudget) return;
    const trimmed = globalMaxTokensInput.trim();
    const nextVal =
      trimmed.length === 0
        ? null
        : Number.isFinite(Number(trimmed)) && Number(trimmed) >= 1
          ? Math.floor(Number(trimmed))
          : null;
    if (trimmed.length > 0 && nextVal === null) {
      setGlobalMaxTokensInput(savedGlobalMaxTokens !== null ? String(savedGlobalMaxTokens) : "");
      return;
    }
    if (nextVal === savedGlobalMaxTokens) {
      setGlobalMaxTokensInput(nextVal !== null ? String(nextVal) : "");
      return;
    }
    try {
      setErrorText(null);
      await getCoreClient().dispatch({
        name: "config.set",
        payload: {
          key: "automations.maxTokensPerDay",
          value: nextVal,
          scope: "global",
        },
      });
      setSavedGlobalMaxTokens(nextVal);
      setGlobalMaxTokensInput(nextVal !== null ? String(nextVal) : "");
      await refreshAutomations();
    } catch (err) {
      setErrorText(formatUserError(err, t));
    }
  };

  const commitBudgetWeights = async () => {
    if (connectionState !== "connected" || !canSetBudgetWeights) return;
    const parsedRead = parseWeightInput(
      cacheReadWeightInput,
      DEFAULT_CACHE_READ_WEIGHT,
      savedCacheReadWeight,
    );
    if (!parsedRead.valid) {
      setCacheReadWeightInput(parsedRead.revertTo);
      return;
    }
    const parsedWrite = parseWeightInput(
      cacheWriteWeightInput,
      DEFAULT_CACHE_WRITE_WEIGHT,
      savedCacheWriteWeight,
    );
    if (!parsedWrite.valid) {
      setCacheWriteWeightInput(parsedWrite.revertTo);
      return;
    }
    const nextRead = parsedRead.value;
    const nextWrite = parsedWrite.value;
    if (nextRead === savedCacheReadWeight && nextWrite === savedCacheWriteWeight) {
      setCacheReadWeightInput(nextRead !== null ? String(nextRead) : "");
      setCacheWriteWeightInput(nextWrite !== null ? String(nextWrite) : "");
      return;
    }
    try {
      setErrorText(null);
      await getCoreClient().dispatch({
        name: "config.set",
        payload: {
          key: "automations.budgetWeights",
          value:
            nextRead === null && nextWrite === null
              ? null
              : { cacheRead: nextRead, cacheWrite: nextWrite },
          scope: "global",
        },
      });
      setSavedCacheReadWeight(nextRead);
      setCacheReadWeightInput(nextRead !== null ? String(nextRead) : "");
      setSavedCacheWriteWeight(nextWrite);
      setCacheWriteWeightInput(nextWrite !== null ? String(nextWrite) : "");
      await refreshAutomations();
    } catch (err) {
      setErrorText(formatUserError(err, t));
    }
  };

  const loadHooks = useCallback(async () => {
    if (connectionState !== "connected" || !canListHooks) return;
    setLoading(true);
    try {
      const hookList = await getCoreClient().query<undefined, HookMetricsView[]>({
        name: "hook.list",
      });
      setHooks(Array.isArray(hookList) ? hookList : []);
    } catch {
      // Keep current view if disconnected transiently
    } finally {
      setLoading(false);
    }
  }, [connectionState, canListHooks]);

  useEffect(() => {
    void loadHooks();
  }, [loadHooks]);

  const handleTestHook = async () => {
    const cmd = testCommand.trim();
    if (!cmd || testingHook) return;
    setTestingHook(true);
    setErrorText(null);
    try {
      const res = await getCoreClient().dispatch<{ command: string }, HookVerdictView>({
        name: "hook.test",
        payload: { command: cmd },
      });
      setTestResult(res);
      await loadHooks();
    } catch (err) {
      setErrorText(formatUserError(err, t));
    } finally {
      setTestingHook(false);
    }
  };

  return (
    <div className="space-y-6">
      {errorText && (
        <div
          role="alert"
          className="ui-fade-in flex items-center gap-2 rounded-xl border border-[var(--border-strong)] bg-[color-mix(in_srgb,var(--danger)_8%,var(--surface-raised))] px-3.5 py-2.5 text-[12.5px] text-[var(--danger)]"
        >
          <ShieldAlert className="size-4 shrink-0" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 break-words">{errorText}</span>
        </div>
      )}

      {/* Global Automations */}
      <div data-setting-id="automation.schedules">
        <AutomationsPanel
          mode="global"
          onSubViewChange={setInAutomationDetail}
          onJumpToSession={(sid) => {
            if (onOpenSession) {
              onOpenSession(sid);
            } else {
              closeSettings();
              selectSession(sid);
            }
          }}
        />
      </div>

      {!inAutomationDetail && <DriverTakeoverSection />}

      {/* Global Daily Token Budget (shown on list view) */}
      {!inAutomationDetail && (
        <section data-setting-id="automation.budget" className="ui-fade-in space-y-2">
          <div className="px-0.5">
            <h3 className="text-[12.5px] font-medium text-[var(--fg)]">
              {t("automation.globalBudgetSection")}
            </h3>
          </div>
          <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3.5 shadow-[var(--shadow-card)] space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-[var(--fg)]">
                    {t("automation.globalMaxTokensPerDay")}
                  </span>
                  <span className="text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                    {savedGlobalMaxTokens !== null
                      ? t("automations.budgetTodayWithLimit", {
                          used: formatTokenCount(globalBudget?.used ?? 0),
                          limit: formatTokenCount(savedGlobalMaxTokens),
                        })
                      : t("automations.budgetTodayUnlimited", {
                          used: formatTokenCount(globalBudget?.used ?? 0),
                        })}
                  </span>
                </div>
                <p className="text-[12px] text-[var(--fg-muted)]">
                  {t("automation.globalMaxTokensPerDayDesc")}
                </p>
                {globalBudget?.breakdown && (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => setShowBudgetBreakdown((v) => !v)}
                      className="text-[11.5px] text-[var(--fg-subtle)] hover:text-[var(--fg)] transition-colors duration-[120ms]"
                    >
                      {showBudgetBreakdown
                        ? t("automation.hideTokenBreakdown")
                        : t("automation.showTokenBreakdown")}
                    </button>
                    {showBudgetBreakdown && (
                      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                        <span>
                          {t("automation.breakdownInput", {
                            count: formatTokenCount(globalBudget.breakdown.inputTokens),
                          })}
                        </span>
                        <span>
                          {t("automation.breakdownOutput", {
                            count: formatTokenCount(globalBudget.breakdown.outputTokens),
                          })}
                        </span>
                        <span>
                          {t("automation.breakdownCacheRead", {
                            count: formatTokenCount(globalBudget.breakdown.cacheReadTokens),
                          })}
                        </span>
                        <span>
                          {t("automation.breakdownCacheWrite", {
                            count: formatTokenCount(globalBudget.breakdown.cacheWriteTokens),
                          })}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-col items-end gap-1">
                <Input
                  type="number"
                  min={1}
                  size="sm"
                  tabular
                  disabled={connectionState !== "connected" || !canSetGlobalBudget}
                  placeholder={t("automation.globalBudgetPlaceholder")}
                  value={globalMaxTokensInput}
                  onChange={(e) => setGlobalMaxTokensInput(e.target.value)}
                  onBlur={() => void commitGlobalMaxTokens()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.currentTarget.blur();
                    }
                  }}
                  aria-label={t("automation.globalMaxTokensPerDay")}
                  className="w-40"
                />
                {!canSetGlobalBudget && (
                  <p className="text-[11.5px] text-[var(--fg-subtle)]">
                    {t("settings.remote.configReadOnlyHint")}
                  </p>
                )}
              </div>
            </div>

            <div className="border-t border-[var(--border)] pt-2.5">
              <button
                type="button"
                onClick={() => setShowBudgetWeights((v) => !v)}
                aria-expanded={showBudgetWeights}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1 py-0.5 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <ChevronRight
                  className={cn(
                    "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                    showBudgetWeights && "rotate-90",
                  )}
                  strokeWidth={1.5}
                />
                <span>{t("automation.budgetWeightsLabel")}</span>
              </button>

              <div className="ui-disclosure" data-open={showBudgetWeights}>
                <div className="ui-disclosure-inner">
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5">
                    <p className="min-w-0 flex-1 text-[12px] text-[var(--fg-muted)]">
                      {t("automation.budgetWeightsDesc")}
                    </p>
                    <div className="flex shrink-0 items-center gap-3">
                      <label className="flex items-center gap-1.5 text-[12px] text-[var(--fg-muted)]">
                        <span>{t("automation.weightCacheRead")}</span>
                        <Input
                          type="number"
                          min={0}
                          step="any"
                          size="sm"
                          tabular
                          disabled={connectionState !== "connected" || !canSetBudgetWeights}
                          placeholder={String(DEFAULT_CACHE_READ_WEIGHT)}
                          value={cacheReadWeightInput}
                          onChange={(e) => setCacheReadWeightInput(e.target.value)}
                          onBlur={() => void commitBudgetWeights()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.currentTarget.blur();
                            }
                          }}
                          aria-label={t("automation.weightCacheRead")}
                          className="w-20"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-[12px] text-[var(--fg-muted)]">
                        <span>{t("automation.weightCacheWrite")}</span>
                        <Input
                          type="number"
                          min={0}
                          step="any"
                          size="sm"
                          tabular
                          disabled={connectionState !== "connected" || !canSetBudgetWeights}
                          placeholder={String(DEFAULT_CACHE_WRITE_WEIGHT)}
                          value={cacheWriteWeightInput}
                          onChange={(e) => setCacheWriteWeightInput(e.target.value)}
                          onBlur={() => void commitBudgetWeights()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.currentTarget.blur();
                            }
                          }}
                          aria-label={t("automation.weightCacheWrite")}
                          className="w-20"
                        />
                      </label>
                    </div>
                    {!canSetBudgetWeights && (
                      <p className="text-[11.5px] text-[var(--fg-subtle)]">
                        {t("settings.remote.configReadOnlyHint")}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Safety & Execution Hooks (shown on list view, hidden while editing an automation) */}
      {!inAutomationDetail && canListHooks && (
        <section data-setting-id="automation.hooks" className="ui-fade-in space-y-2">
          <div className="flex items-center justify-between px-0.5">
            <div>
              <h3 className="text-[12.5px] font-medium text-[var(--fg)]">
                {t("automation.hooksSection")}
              </h3>
              <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                {t("automation.hooksDesc")}
              </p>
            </div>
            <IconButton
              small
              label={t("automation.refresh")}
              disabled={loading || connectionState !== "connected"}
              onClick={() => void loadHooks()}
            >
              <RefreshCw
                className={cn("size-3.5", loading && "status-arc-spin")}
                strokeWidth={1.5}
              />
            </IconButton>
          </div>

          <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
            {hooks.length === 0 ? (
              <div className="px-4 py-5 text-center text-[12.5px] text-[var(--fg-subtle)]">
                {connectionState === "connected"
                  ? t("automation.hooksEmpty")
                  : t("automation.disconnected")}
              </div>
            ) : (
              hooks.map((hook) => {
                const displayLabel =
                  hook.id === "core.danger-floor" ? t("automation.builtinDangerFloor") : hook.label;
                const avgMs =
                  hook.calls > 0 ? Math.round((hook.totalDurationMs / hook.calls) * 10) / 10 : 0;
                return (
                  <div
                    key={hook.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        {hook.failMode === "closed" ? (
                          <ShieldCheck
                            className="size-3.5 shrink-0 text-[var(--success)]"
                            strokeWidth={1.5}
                          />
                        ) : (
                          <ShieldAlert
                            className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                            strokeWidth={1.5}
                          />
                        )}
                        <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                          {displayLabel}
                        </span>
                        <span className="rounded-[5px] bg-[var(--hover)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-muted)]">
                          {hook.phase}
                        </span>
                        <span
                          className={cn(
                            "rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium",
                            hook.failMode === "closed"
                              ? "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]"
                              : "bg-[var(--hover)] text-[var(--fg-muted)]",
                          )}
                        >
                          {hook.failMode === "closed"
                            ? t("automation.failClosed")
                            : t("automation.failOpen")}
                        </span>
                      </div>
                      {hook.lastError && (
                        <p className="mt-1 truncate text-[11.5px] text-[var(--danger)]">
                          {formatUserError(hook.lastError, t)}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-3 text-[11.5px] tabular-nums text-[var(--fg-muted)]">
                      <span>{t("automation.metricCalls", { count: hook.calls })}</span>
                      <span>{t("automation.metricBlocks", { count: hook.blocks })}</span>
                      <span>{t("automations.hookAvgMs", { ms: avgMs })}</span>
                    </div>
                  </div>
                );
              })
            )}

            {/* On-demand command dry-run tester */}
            {canTestHook && (
              <div className="border-t border-[var(--border)] px-4 py-2.5">
                <button
                  type="button"
                  onClick={() => setShowHookTester((v) => !v)}
                  aria-expanded={showHookTester}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1 py-0.5 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                >
                  <ChevronRight
                    className={cn(
                      "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                      showHookTester && "rotate-90",
                    )}
                    strokeWidth={1.5}
                  />
                  <span>{t("automation.testToggleLabel")}</span>
                </button>

                <div className="ui-disclosure" data-open={showHookTester}>
                  <div className="ui-disclosure-inner">
                    <div className="space-y-2 pt-2">
                      <div className="flex items-center gap-2">
                        <Input
                          size="sm"
                          mono
                          value={testCommand}
                          onChange={(e) => setTestCommand(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void handleTestHook();
                          }}
                          placeholder={t("automation.testPlaceholder")}
                          className="flex-1"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={
                            !testCommand.trim() || testingHook || connectionState !== "connected"
                          }
                          onClick={() => void handleTestHook()}
                        >
                          {t("automation.testAction")}
                        </Button>
                      </div>
                      {testResult && (
                        <div
                          className={cn(
                            "flex items-center gap-1.5 rounded-[7px] px-2.5 py-1.5 text-[12px]",
                            testResult.allow
                              ? "bg-[color-mix(in_srgb,var(--success)_10%,transparent)] text-[var(--success)]"
                              : "bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] text-[var(--danger)]",
                          )}
                        >
                          {testResult.allow ? (
                            <Check className="size-3.5 shrink-0" strokeWidth={1.7} />
                          ) : (
                            <ShieldAlert className="size-3.5 shrink-0" strokeWidth={1.5} />
                          )}
                          <span>
                            {testResult.allow
                              ? t("automation.testAllowed")
                              : t("automation.testBlocked", {
                                  reason: testResult.reason ?? "",
                                })}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
