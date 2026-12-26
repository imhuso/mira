import type { Kernel } from "@mira/kernel";
import type { ToolListModelRef } from "@mira/tool-api";
import type { LayeredConfigService } from "../../config/layered-config-service.ts";
import type { MiraConfigStore } from "../../mira-config.ts";

export type EditMode = "hashline" | "replace" | "patch";
export type ConfiguredEditMode = "auto" | EditMode;
export type EnforceSeenLinesMode = "off" | "warn" | "strict";

export interface ToolsEditConfig {
  readonly mode: ConfiguredEditMode;
  readonly fuzzyMatch: boolean;
  readonly enforceSeenLines: EnforceSeenLinesMode;
  readonly diagnosticsOnEdit: boolean;
  readonly modelOverrides: Readonly<Record<string, EditMode>>;
}

export const DEFAULT_TOOLS_EDIT_CONFIG: ToolsEditConfig = {
  mode: "auto",
  fuzzyMatch: true,
  enforceSeenLines: "warn",
  diagnosticsOnEdit: true,
  modelOverrides: {},
};

/**
 * Model families where exact/fuzzy string replacement (`old_string` -> `new_string`)
 * empirically outperforms line-number/hash patch arithmetic under `mode: "auto"`.
 */
const REPLACE_PREFERRED_MODEL_RE =
  /(?:^|[\/_-])(deepseek|kimi|moonshot|minimax|glm|zhipu|qwen|qwq|stepfun|step|mimo|yi|doubao|ernie|hunyuan|baichuan|codex-spark)(?:[\/_.:0-9-]|$)/i;

export function isValidEditMode(val: unknown): val is EditMode {
  return val === "hashline" || val === "replace" || val === "patch";
}

export function isValidConfiguredEditMode(
  val: unknown,
): val is ConfiguredEditMode {
  return val === "auto" || isValidEditMode(val);
}

export function isValidEnforceSeenLinesMode(
  val: unknown,
): val is EnforceSeenLinesMode {
  return val === "off" || val === "warn" || val === "strict";
}

/**
 * Resolves the effective `EditMode` (`"hashline"` | `"replace"` | `"patch"`)
 * for a given active model and `tools.edit` configuration.
 */
export function resolveEditMode(
  model?: ToolListModelRef,
  config?: Partial<ToolsEditConfig>,
): EditMode {
  const fullModelId = model
    ? model.provider
      ? `${model.provider}/${model.id}`
      : model.id
    : "";
  const lowerFull = fullModelId.trim().toLowerCase();
  const lowerBare = (model?.id ?? "").trim().toLowerCase();

  // 1. Longest matching entry in `modelOverrides` wins first
  const overrides = config?.modelOverrides;
  if (overrides && lowerFull.length > 0) {
    let bestPatternLen = -1;
    let bestMode: EditMode | undefined;
    for (const [pattern, targetMode] of Object.entries(overrides)) {
      if (!isValidEditMode(targetMode)) continue;
      const needle = pattern.trim().toLowerCase();
      if (!needle) continue;
      if (
        (lowerFull.includes(needle) || lowerBare.includes(needle)) &&
        needle.length > bestPatternLen
      ) {
        bestPatternLen = needle.length;
        bestMode = targetMode;
      }
    }
    if (bestMode) return bestMode;
  }

  // 2. Explicit pinned mode (`"hashline"` | `"replace"` | `"patch"`)
  const configuredMode = config?.mode ?? "auto";
  if (configuredMode !== "auto" && isValidEditMode(configuredMode)) {
    return configuredMode;
  }

  // 3. Adaptive `"auto"` routing by model family
  if (
    lowerFull.length > 0 &&
    (REPLACE_PREFERRED_MODEL_RE.test(lowerFull) ||
      REPLACE_PREFERRED_MODEL_RE.test(lowerBare))
  ) {
    return "replace";
  }

  return "hashline";
}

/**
 * Reads effective `tools.edit` settings from `LayeredConfigService` (with fallback to `MiraConfigStore`).
 */
export function readEffectiveEditConfig(
  kernel: Kernel | undefined,
  cwd?: string,
): ToolsEditConfig {
  if (!kernel) return DEFAULT_TOOLS_EDIT_CONFIG;

  const layered = kernel.services.tryGet<LayeredConfigService>("config.layered");
  if (layered) {
    try {
      const resolved = layered.getEffectiveConfig(cwd);
      if (resolved.tools?.edit) {
        const raw = resolved.tools.edit;
        return {
          mode: isValidConfiguredEditMode(raw.mode)
            ? raw.mode
            : DEFAULT_TOOLS_EDIT_CONFIG.mode,
          fuzzyMatch:
            typeof raw.fuzzyMatch === "boolean"
              ? raw.fuzzyMatch
              : DEFAULT_TOOLS_EDIT_CONFIG.fuzzyMatch,
          enforceSeenLines: isValidEnforceSeenLinesMode(raw.enforceSeenLines)
            ? raw.enforceSeenLines
            : DEFAULT_TOOLS_EDIT_CONFIG.enforceSeenLines,
          diagnosticsOnEdit:
            typeof raw.diagnosticsOnEdit === "boolean"
              ? raw.diagnosticsOnEdit
              : DEFAULT_TOOLS_EDIT_CONFIG.diagnosticsOnEdit,
          modelOverrides: raw.modelOverrides ?? {},
        };
      }
    } catch {
      // Fall back to config store below
    }
  }

  const store = kernel.services.tryGet<MiraConfigStore>("config");
  const rawEdit = (
    store?.read().tools as
      | { readonly edit?: Partial<ToolsEditConfig> }
      | undefined
  )?.edit;
  if (!rawEdit) return DEFAULT_TOOLS_EDIT_CONFIG;

  return {
    mode: isValidConfiguredEditMode(rawEdit.mode)
      ? rawEdit.mode
      : DEFAULT_TOOLS_EDIT_CONFIG.mode,
    fuzzyMatch:
      typeof rawEdit.fuzzyMatch === "boolean"
        ? rawEdit.fuzzyMatch
        : DEFAULT_TOOLS_EDIT_CONFIG.fuzzyMatch,
    enforceSeenLines: isValidEnforceSeenLinesMode(rawEdit.enforceSeenLines)
      ? rawEdit.enforceSeenLines
      : DEFAULT_TOOLS_EDIT_CONFIG.enforceSeenLines,
    diagnosticsOnEdit:
      typeof rawEdit.diagnosticsOnEdit === "boolean"
        ? rawEdit.diagnosticsOnEdit
        : DEFAULT_TOOLS_EDIT_CONFIG.diagnosticsOnEdit,
    modelOverrides: rawEdit.modelOverrides ?? {},
  };
}
