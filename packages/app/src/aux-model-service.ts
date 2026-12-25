import * as os from "node:os";
import type { Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelRef,
  ThinkingLevel,
} from "@mira/runtime-api";
import { AppError } from "./errors.ts";
import type { ModelService } from "./model-service.ts";
import {
  classifyModelError,
  inferFailureScope,
  parseErrorResetAt,
  quotaExhaustedUntil,
} from "./rate-limit-retry.ts";

export const AUX_MODEL_SERVICE_NAME = "auxModel";
export const DEFAULT_AUX_MODEL_TIMEOUT_MS = 45_000;

export interface AuxModelResolution {
  readonly model: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
  readonly matchedSpec?: string;
}

export interface AuxModelCompleteOptions {
  /** Model spec (`strong`/`slow`, `default`, `fast`/`smol`, `@role`, or `provider/model[:effort]`). Defaults to `"strong"`. */
  readonly model?: string;
  /**
   * Explicit resolved model reference that bypasses spec resolution, including
   * cooldown/half-open health filtering (used by `model.health.probe`).
   */
  readonly explicitModel?: ModelRef;
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly affinityKey?: string;
}

export interface AuxModelCompleteResult {
  readonly text: string;
  readonly model: ModelRef;
}

export interface AuxModelServiceOptions {
  readonly runtimeServiceName?: string;
}

/**
 * Shared model-spec resolver supporting `@role`, `provider/model[:effort]`,
 * and tier names/aliases (`strong`/`slow`, `default`, `fast`/`smol`).
 * Used by `AuxModelService`, `TeamWatchService`, and `MemoryService`.
 */
export async function resolveAuxModelSpec(
  models: ModelService,
  spec: string,
  cwd?: string,
): Promise<AuxModelResolution | undefined> {
  const trimmed = spec.trim();
  if (!trimmed) return undefined;

  try {
    if (typeof models.resolveJudgeModelSpec === "function") {
      const resolved = await models.resolveJudgeModelSpec(trimmed, cwd);
      if (resolved?.model) {
        return {
          model: {
            id: resolved.model.id,
            ...(resolved.model.provider
              ? { provider: resolved.model.provider }
              : {}),
          },
          ...(resolved.thinkingLevel
            ? { thinkingLevel: resolved.thinkingLevel }
            : {}),
          ...(resolved.matchedSpec ? { matchedSpec: resolved.matchedSpec } : {}),
        };
      }
    }

    if (typeof models.resolveModelSpec === "function") {
      const resolved = await models.resolveModelSpec(trimmed, cwd);
      if (resolved?.model) {
        return {
          model: {
            id: resolved.model.id,
            ...(resolved.model.provider
              ? { provider: resolved.model.provider }
              : {}),
          },
          ...(resolved.thinkingLevel
            ? { thinkingLevel: resolved.thinkingLevel }
            : {}),
          ...(resolved.matchedSpec ? { matchedSpec: resolved.matchedSpec } : {}),
        };
      }
    }

    if (typeof models.getTiers === "function") {
      const lower = trimmed.toLowerCase();
      const normalizedTier =
        lower === "smol"
          ? "fast"
          : lower === "slow"
            ? "strong"
            : lower;
      const tiers = await models.getTiers(cwd);
      const matched = tiers.find(
        (t) =>
          (t.tier === trimmed || t.tier === normalizedTier) &&
          t.available &&
          t.model,
      );
      if (matched?.model) {
        return {
          model: {
            id: matched.model.id,
            ...(matched.model.provider
              ? { provider: matched.model.provider }
              : {}),
          },
          matchedSpec: trimmed,
        };
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/**
 * L4 Auxiliary Model Service (`auxModel`):
 * Executes ephemeral, tool-less, single-turn LLM completions via the active
 * `AgentRuntime` without creating user-visible sessions or leaking runtime details.
 */
export class AuxModelService {
  private readonly kernel: Kernel;
  private readonly runtimeServiceName: string;

  constructor(kernel: Kernel, options: AuxModelServiceOptions = {}) {
    this.kernel = kernel;
    this.runtimeServiceName = options.runtimeServiceName ?? "runtime";
  }

  async resolveModel(
    spec: string,
    cwd?: string,
  ): Promise<AuxModelResolution | undefined> {
    const models = this.kernel.services.tryGet<ModelService>("models");
    if (!models) return undefined;
    return resolveAuxModelSpec(models, spec, cwd);
  }

  async complete(
    options: AuxModelCompleteOptions,
  ): Promise<AuxModelCompleteResult> {
    const runtime = this.kernel.services.tryGet<AgentRuntime>(
      this.runtimeServiceName,
    );
    const models = this.kernel.services.tryGet<ModelService>("models");
    if (!runtime || !models) {
      throw new AppError(
        "RUNTIME_UNAVAILABLE",
        -32000,
        "Model service or active runtime is unavailable",
      );
    }

    const spec = options.model?.trim() || "fast";
    const resolved: AuxModelResolution | undefined = options.explicitModel
      ? { model: options.explicitModel }
      : await resolveAuxModelSpec(models, spec, options.cwd);
    if (!resolved?.model) {
      throw new AppError(
        "MODEL_UNAVAILABLE",
        -32000,
        `Unable to resolve auxiliary model "${spec}"`,
        { modelSpec: spec },
      );
    }

    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_AUX_MODEL_TIMEOUT_MS;

    if (typeof runtime.complete === "function") {
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          runtime
            .complete({
              model: resolved.model,
              prompt: options.prompt,
              ...(options.systemPrompt
                ? { systemPrompt: options.systemPrompt }
                : {}),
              ...(resolved.thinkingLevel
                ? { thinkingLevel: resolved.thinkingLevel }
                : {}),
              affinityKey: options.affinityKey ?? "aux:complete",
              ...(options.cwd ? { cwd: options.cwd } : {}),
              signal: ac.signal,
            })
            .catch((err: unknown) => {
              if (err instanceof AppError) throw err;
              throw new AppError(
                "RUNTIME_UNAVAILABLE",
                -32000,
                err instanceof Error
                  ? err.message
                  : "Auxiliary model completion failed",
              );
            }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              ac.abort();
              reject(
                new AppError(
                  "MODEL_TIMEOUT",
                  -32000,
                  `Auxiliary model completion timed out after ${timeoutMs}ms`,
                  { timeoutMs, modelSpec: spec },
                ),
              );
            }, timeoutMs);
          }),
        ]);
        if (resolved.model.provider && typeof models.recordModelSuccess === "function") {
          models.recordModelSuccess(resolved.model.provider, resolved.model.id);
        }
        return {
          text: result.text.trim(),
          model: resolved.model,
        };
      } catch (err: unknown) {
        this.recordAuxFailure(models, resolved.model, err);
        throw err;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    const session = await runtime.createSession({
      cwd: options.cwd ?? os.homedir(),
      model: resolved.model,
      ...(resolved.thinkingLevel
        ? { thinkingLevel: resolved.thinkingLevel }
        : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ephemeral: true,
      affinityKey: options.affinityKey ?? "aux:complete",
      tools: [],
      mcpServers: [],
      skills: [],
      contextFiles: [],
      permissionMode: "review",
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const runPrompt = async (): Promise<string> => {
        let text = "";
        for await (const ev of session.prompt({ text: options.prompt })) {
          if (ev.type === "text.delta" && ev.text) {
            text += ev.text;
          } else if (ev.type === "turn.end" && ev.reason === "error") {
            throw new AppError(
              "RUNTIME_UNAVAILABLE",
              -32000,
              ev.error ?? "Auxiliary model completion failed",
            );
          }
        }
        return text.trim();
      };

      const text = await Promise.race([
        runPrompt(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void session.abort().catch(() => {});
            reject(
              new AppError(
                "MODEL_TIMEOUT",
                -32000,
                `Auxiliary model completion timed out after ${timeoutMs}ms`,
                { timeoutMs, modelSpec: spec },
              ),
            );
          }, timeoutMs);
        }),
      ]);

      if (resolved.model.provider && typeof models.recordModelSuccess === "function") {
        models.recordModelSuccess(resolved.model.provider, resolved.model.id);
      }
      return {
        text,
        model: resolved.model,
      };
    } catch (err: unknown) {
      this.recordAuxFailure(models, resolved.model, err);
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await session.dispose().catch(() => {});
    }
  }

  private recordAuxFailure(models: ModelService, model: ModelRef, err: unknown): void {
    if (!model.provider || typeof models.recordModelFailure !== "function") return;
    const msg = err instanceof Error ? err.message : String(err);
    const classified = classifyModelError(msg);
    if (classified.kind === "other") return;
    const now = Date.now();
    const healthKind =
      classified.kind === "transient" ? "upstream-down" : classified.kind;
    const scope = inferFailureScope(msg, classified.kind, model.id);
    const parsedResetAt =
      classified.kind === "quota-exhausted" ? parseErrorResetAt(msg, now) : undefined;
    const until =
      classified.kind === "quota-exhausted"
        ? quotaExhaustedUntil(msg, now)
        : undefined;
    models.recordModelFailure({
      provider: model.provider,
      ...(model.id ? { modelId: model.id } : {}),
      scope,
      kind: healthKind,
      reason: msg,
      ...(until !== undefined ? { until } : {}),
      ...(classified.kind === "quota-exhausted"
        ? { resetSource: parsedResetAt !== undefined ? "error" : "heuristic" }
        : {}),
      now,
    });
  }
}
