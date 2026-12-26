import type { Kernel } from "@mira/kernel";
import type { ModelRef } from "@mira/runtime-api";
import {
  AUX_MODEL_SERVICE_NAME,
  AuxModelService,
} from "./aux-model-service.ts";
import type { ModelHealthEntry } from "./model-health.ts";
import type { ModelService } from "./model-service.ts";
import { classifyModelError } from "./rate-limit-retry.ts";

/** Max minimal completions one recheck may send. */
const MAX_RECHECK_PROBES = 3;
const RECHECK_PROBE_TIMEOUT_MS = 15_000;
const RECHECK_USAGE_TIMEOUT_MS = 8_000;

export interface ProviderHealthRecheck {
  /** Health keys whose automatic cooldown was lifted by this recheck. */
  readonly recovered: readonly string[];
  /** Automatic cooldowns of the provider that remain, with their latest reason and expiry. */
  readonly blocked: readonly ModelHealthEntry[];
}

/** Sends one minimal completion, bypassing cooldowns; the outcome updates model health. */
export async function probeModel(
  kernel: Kernel,
  model: ModelRef,
  timeoutMs: number,
): Promise<void> {
  const auxModel =
    kernel.services.tryGet<AuxModelService>(AUX_MODEL_SERVICE_NAME) ??
    new AuxModelService(kernel);
  await auxModel.complete({
    explicitModel: model,
    systemPrompt:
      "You are a connectivity health check. Reply with the single word OK.",
    prompt: "OK",
    timeoutMs,
    affinityKey: "model-health-probe",
  });
}

/**
 * User-initiated re-evaluation of a provider's automatic cooldowns: fresh usage first,
 * then a few minimal completions for whatever is still blocked. Returns `undefined`
 * (and sends no completion) when the provider has no automatic cooldown or is paused.
 */
export async function recheckProviderHealth(
  kernel: Kernel,
  models: ModelService,
  providerId: string,
): Promise<ProviderHealthRecheck | undefined> {
  await models.ensureHealthLoaded();
  const providerEntries = () =>
    models.listModelHealth().filter((e) => e.provider === providerId);
  const autoEntries = () =>
    providerEntries().filter((e) => e.kind !== "manual-pause");

  models.invalidateUsageCache(providerId);
  const before = autoEntries();
  const paused = providerEntries().filter((e) => e.kind === "manual-pause");
  if (before.length === 0 || paused.some((e) => e.scope === "provider")) {
    void models.getProviderUsage(providerId, {}, { forceRefresh: true });
    return undefined;
  }

  const pausedIds = new Set(paused.map((e) => e.modelId));
  const candidates = (
    await models.listModels({ provider: providerId, includeUnavailable: false })
  )
    .map((m) => m.id)
    .filter((id) => !pausedIds.has(id));
  const isActive = (key: string) => autoEntries().some((e) => e.key === key);
  // Usage is queried per model: a provider-wide report must not clear the quota of
  // gateway routes that have their own upstream account.
  const refreshUsage = (modelId: string) =>
    models.getProviderUsage(
      providerId,
      { modelId },
      { forceRefresh: true, timeoutMs: RECHECK_USAGE_TIMEOUT_MS },
    );

  let budget = MAX_RECHECK_PROBES;
  if (before.some((e) => e.scope === "provider") && candidates.length > 0) {
    const ownEntryIds = new Set(before.map((e) => e.modelId));
    const ordered = [
      ...candidates.filter((id) => !ownEntryIds.has(id)),
      ...candidates.filter((id) => ownEntryIds.has(id)),
    ];
    await refreshUsage(ordered[0]!);
    for (const id of ordered) {
      if (budget === 0 || !isActive(providerId)) break;
      budget -= 1;
      try {
        await probeModel(kernel, { provider: providerId, id }, RECHECK_PROBE_TIMEOUT_MS);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        // "other" (e.g. an image-only model) says nothing about the provider: try the next one.
        if (classifyModelError(msg).kind !== "other") break;
      }
    }
  }

  // Models under a provider that is still blocked would only fail the same way.
  if (!isActive(providerId)) {
    const available = new Set(candidates);
    const targets = autoEntries()
      .flatMap((e) => (e.modelId && available.has(e.modelId) ? [e.modelId] : []))
      .slice(0, budget);
    await Promise.all(
      targets.map(async (id) => {
        await refreshUsage(id);
        if (!isActive(`${providerId}/${id}`)) return;
        // Failure is already recorded in model health and reported through `blocked`.
        await probeModel(
          kernel,
          { provider: providerId, id },
          RECHECK_PROBE_TIMEOUT_MS,
        ).catch(() => undefined);
      }),
    );
  }

  const blocked = autoEntries();
  const blockedKeys = new Set(blocked.map((e) => e.key));
  return {
    recovered: before.map((e) => e.key).filter((key) => !blockedKeys.has(key)),
    blocked,
  };
}
