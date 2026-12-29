import type { ModelRef, PermissionMode, ThinkingLevel } from "@mira/runtime-api";
import { getEffectiveReasoningLevels } from "../components/models/model-display.ts";
import type { DesktopModelEntry, SessionSummary } from "../store/session/types.ts";

export type UnavailableSetting = "model" | "thinking" | "permission";

export interface ThreadSettings {
  /** Project directory: a thread in its own worktree hands on the project, never the worktree. */
  readonly cwd: string;
  /** Null lets the new thread use the default. */
  readonly model: ModelRef | null;
  readonly thinkingLevel: ThinkingLevel | null;
  readonly permissionMode: PermissionMode | null;
  /** Settings the thread had that cannot be used any more. */
  readonly unavailable: readonly UnavailableSetting[];
}

/** What a new thread takes over from `session`. History, attachments and notes are never part of it. */
export function inheritThreadSettings(
  session: SessionSummary,
  available: {
    readonly models: readonly DesktopModelEntry[];
    /** Undefined when the runtime does not say which modes it has. */
    readonly permissionModes?: readonly PermissionMode[];
  },
): ThreadSettings {
  const unavailable: UnavailableSetting[] = [];

  const wanted =
    session.modelSource === "auto" ? undefined : (session.routedFromModel ?? session.model);
  const entry = wanted
    ? available.models.find(
        (m) => m.id === wanted.id && (!wanted.provider || m.provider === wanted.provider),
      )
    : undefined;
  let model = wanted ?? null;
  // An empty catalogue has not loaded yet and says nothing about the model.
  if (wanted && available.models.length > 0 && (!entry || !entry.available || entry.disabled)) {
    model = null;
    unavailable.push("model");
  }

  let thinkingLevel = session.thinkingLevel ?? null;
  if (unavailable.includes("model")) {
    thinkingLevel = null;
  } else if (thinkingLevel && entry) {
    const levels = getEffectiveReasoningLevels(entry);
    if (levels.length > 0 && !levels.includes(thinkingLevel)) {
      thinkingLevel = null;
      unavailable.push("thinking");
    }
  }

  // A thread that follows the settings default keeps following it.
  let permissionMode =
    session.permissionSource === "settings" ? null : (session.permissionMode ?? null);
  if (
    permissionMode &&
    available.permissionModes &&
    !available.permissionModes.includes(permissionMode)
  ) {
    permissionMode = null;
    unavailable.push("permission");
  }

  return {
    cwd: session.projectCwd ?? session.cwd,
    model,
    thinkingLevel,
    permissionMode,
    unavailable,
  };
}
