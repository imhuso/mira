import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ModelInfo,
  ModelRef,
  RuntimeModelProvider,
} from "@mira/runtime-api";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

export interface DimModelConfigEntry {
  readonly id: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly config: {
    readonly maxTokens: number;
  };
}

export interface DimProviderConfigEntry {
  readonly id: string;
  readonly kind: string;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly models: readonly DimModelConfigEntry[];
}

export interface DimModelConfigFile {
  readonly defaultModel?: {
    readonly providerId: string;
    readonly modelId: string;
  };
  readonly providers: readonly DimProviderConfigEntry[];
}

export interface DimModelBinding {
  readonly configPath?: string;
  readonly env: Readonly<Record<string, string>>;
  /** SHA-256 fingerprint of config JSON + env values to detect provider/key changes. */
  readonly fingerprint: string;
  readonly cleanup: () => void;
}

function sanitizeEnvSegment(id: string): string {
  const cleaned = id
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "PROVIDER";
}

function mapMiraApiToDimKind(api: string): string {
  const normalized = api.trim().toLowerCase();
  if (normalized === "anthropic-messages" || normalized === "anthropic") {
    return "anthropic";
  }
  if (normalized === "openai-responses") {
    return "openai-responses";
  }
  if (
    normalized === "google-generative-ai" ||
    normalized === "google" ||
    normalized === "gemini"
  ) {
    return "gemini";
  }
  if (normalized === "xai-responses") {
    return "xai-responses";
  }
  if (normalized === "xai") {
    return "xai";
  }
  return "openai-chat";
}

const MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS = 128_000;
const INFLATED_OUTPUT_TOKENS_FALLBACK = 65_536;
const INFLATED_CONTEXT_WINDOW_FLOOR = 32_768;

/**
 * Clamps a provider-declared maxOutputTokens that was really a context window
 * (or routing-group aggregate) down to the physical single-turn limit.
 * Small, legitimate declarations are preserved as-is.
 */
export function sanitizeDimMaxOutputTokens(
  rawMaxOutput: number | undefined,
  contextWindow?: number,
): number | undefined {
  if (
    typeof rawMaxOutput !== "number" ||
    !Number.isFinite(rawMaxOutput) ||
    rawMaxOutput <= 0
  ) {
    return undefined;
  }
  const floored = Math.floor(rawMaxOutput);
  if (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > INFLATED_CONTEXT_WINDOW_FLOOR &&
    floored >= Math.floor(contextWindow)
  ) {
    return Math.min(INFLATED_OUTPUT_TOKENS_FALLBACK, Math.floor(contextWindow));
  }
  if (floored > MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS) {
    return INFLATED_OUTPUT_TOKENS_FALLBACK;
  }
  return floored;
}

function toDimModelEntry(m: ModelInfo): DimModelConfigEntry {
  const contextWindow =
    typeof m.contextWindow === "number" && m.contextWindow > 0
      ? m.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const maxOutputTokens =
    sanitizeDimMaxOutputTokens(m.maxOutputTokens, contextWindow) ??
    DEFAULT_MAX_OUTPUT_TOKENS;
  return {
    id: m.id,
    contextWindow,
    maxOutputTokens,
    config: {
      maxTokens: maxOutputTokens,
    },
  };
}

/**
 * Generates a Dim `--model-config` JSON file (mode `0600`) from Mira's enabled
 * model providers. API keys are passed exclusively through daemon environment
 * variables (`apiKeyEnv`) and are never written to disk.
 */
export async function buildDimModelBinding(
  homeDir: string,
  providers: readonly RuntimeModelProvider[],
  preferredModel?: ModelRef,
): Promise<DimModelBinding> {
  if (providers.length === 0) {
    return {
      env: {},
      fingerprint: "empty",
      cleanup: () => {},
    };
  }

  const env: Record<string, string> = {};
  const entries: DimProviderConfigEntry[] = [];

  for (const provider of providers) {
    let models: readonly ModelInfo[] = provider.models ?? [];
    if (models.length === 0 && provider.listModels) {
      try {
        models = await provider.listModels();
      } catch {
        models = [];
      }
    }

    const orderedModels = [...models];
    if (
      preferredModel &&
      (!preferredModel.provider || preferredModel.provider === provider.id)
    ) {
      const idx = orderedModels.findIndex((m) => m.id === preferredModel.id);
      if (idx > 0) {
        const [picked] = orderedModels.splice(idx, 1);
        orderedModels.unshift(picked!);
      } else if (idx === -1 && preferredModel.provider === provider.id) {
        orderedModels.unshift({
          id: preferredModel.id,
          name: preferredModel.id,
          provider: provider.id,
        });
      }
    }

    if (orderedModels.length === 0) {
      continue;
    }

    const apiKey = await provider.apiKey().catch(() => undefined);
    let apiKeyEnv: string | undefined;
    if (apiKey && apiKey.length > 0) {
      apiKeyEnv = `MIRA_DIM_KEY_${sanitizeEnvSegment(provider.id)}`;
      env[apiKeyEnv] = apiKey;
    }

    const headers = provider.headers
      ? await provider.headers().catch(() => undefined)
      : undefined;

    entries.push({
      id: provider.id,
      kind: mapMiraApiToDimKind(provider.api),
      baseUrl: provider.baseUrl,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      models: orderedModels.map(toDimModelEntry),
    });
  }

  if (entries.length === 0) {
    return {
      env: {},
      fingerprint: "empty",
      cleanup: () => {},
    };
  }

  if (preferredModel) {
    const providerIdx = entries.findIndex((p) =>
      preferredModel.provider
        ? p.id === preferredModel.provider
        : p.models.some((m) => m.id === preferredModel.id),
    );
    if (providerIdx > 0) {
      const [picked] = entries.splice(providerIdx, 1);
      entries.unshift(picked!);
    }
  }

  const firstProvider = entries[0]!;
  const firstModel = firstProvider.models[0]!;
  const configPayload: DimModelConfigFile = {
    defaultModel: {
      providerId: firstProvider.id,
      modelId: firstModel.id,
    },
    providers: entries,
  };

  const serialized = `${JSON.stringify(configPayload, null, 2)}\n`;
  const fingerprint = crypto
    .createHash("sha256")
    .update(serialized)
    .update(
      JSON.stringify(
        Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
      ),
    )
    .digest("hex");

  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(homeDir, "model-config.json");
  fs.writeFileSync(filePath, serialized, { mode: 0o600 });

  return {
    configPath: filePath,
    env,
    fingerprint,
    cleanup: () => {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}
