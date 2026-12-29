import type { SessionLaunchOptions } from "@mira/store-api";
import { isValidTeamShape, VALID_TEAM_SHAPES } from "@mira/ui-api";
import { AppError } from "./errors.ts";

/** JSON schema properties for the options read by `parseSessionLaunchOptions`. */
export const SESSION_LAUNCH_SCHEMA_PROPERTIES = {
  teamMode: {
    type: "boolean",
    description:
      "Explicitly enable or disable team coordination mode for the new session before its first turn (omit for the project default)",
  },
  rigor: {
    type: "string",
    enum: ["strict"],
    description: "Optional upward-only rigor raise (strict) for the new session",
  },
  shape: {
    type: "string",
    enum: VALID_TEAM_SHAPES,
    description: `Optional explicit team shape (${VALID_TEAM_SHAPES.join(" | ")})`,
  },
} as const;

/** Reads the launch options every entry point shares, rejecting invalid values. */
export function parseSessionLaunchOptions(
  p: Readonly<Record<string, unknown>>,
): SessionLaunchOptions {
  const { teamMode, rigor, shape } = p;
  if (teamMode !== undefined && typeof teamMode !== "boolean") {
    throw new AppError("INVALID_PARAMS", -32602, 'Parameter "teamMode" must be a boolean');
  }
  if (rigor !== undefined && rigor !== "strict") {
    throw new AppError(
      "INVALID_PARAMS",
      -32602,
      'Invalid "rigor": expected "strict" (rigor can only be raised)',
    );
  }
  if (shape !== undefined && !isValidTeamShape(shape)) {
    throw new AppError(
      "INVALID_PARAMS",
      -32602,
      `Invalid "shape": expected ${VALID_TEAM_SHAPES.map((s) => `"${s}"`).join(" | ")}`,
    );
  }
  return {
    ...(teamMode !== undefined ? { teamMode } : {}),
    ...(rigor ? { rigor } : {}),
    ...(shape ? { shape } : {}),
  };
}

/** Same as `parseSessionLaunchOptions`, as an optional `launch` field for a prompt action. */
export function parseLaunchField(
  p: Readonly<Record<string, unknown>>,
  base?: SessionLaunchOptions,
): { readonly launch?: SessionLaunchOptions } {
  const launch = { ...base, ...parseSessionLaunchOptions(p) };
  return Object.keys(launch).length > 0 ? { launch } : {};
}
