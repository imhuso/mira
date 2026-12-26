import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { AutopilotEventRecord } from "@mira/store-api";
import { SECRETARY_CONTRIBUTION_POINT } from "@mira/ui-api";
import type { UnattendedService } from "../unattended-service.ts";

/**
 * Kernel contribution point for pluggable Autopilot drivers.
 * Any built-in module or plugin may contribute a driver; AutopilotService
 * delegates decision/supervision lifecycle strictly through this contract.
 */
export const AUTOPILOT_DRIVER_POINT = "autopilot.driver";

/** Default driver for backward compatibility when `driver` is omitted. */
export const DEFAULT_AUTOPILOT_DRIVER_ID = "unattended";

export interface AutopilotDriverRef {
  readonly id: string;
  readonly label: string;
}

export interface AutopilotDriverView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly builtin: boolean;
}

export interface AutopilotDriverAttachContext {
  readonly cwd: string;
  readonly driverLabel?: string;
}

export interface AutopilotDriverSessionContext {
  readonly cwd: string;
  readonly batch: number;
  readonly issueId: string;
  readonly sessionId: string;
  readonly driverLabel?: string;
}

export interface AutopilotDriverEventContext {
  readonly cwd: string;
  readonly driverLabel?: string;
}

export interface AutopilotDriverDetachContext {
  readonly cwd: string;
  readonly runningSessionIds: readonly string[];
  readonly reason: string;
  readonly driverLabel?: string;
}

export interface AutopilotDriverContribution {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly builtin?: boolean;
  onAttach?(ctx: AutopilotDriverAttachContext): Promise<void> | void;
  onSessionAttached?(ctx: AutopilotDriverSessionContext): Promise<void> | void;
  onEvent?(
    event: AutopilotEventRecord,
    ctx: AutopilotDriverEventContext,
  ): Promise<void> | void;
  onDetach?(ctx: AutopilotDriverDetachContext): Promise<void> | void;
}

export interface BuiltinAutopilotDriverDeps {
  readonly unattended: Pick<UnattendedService, "set">;
  readonly notifySecretary?: (event: AutopilotEventRecord) => Promise<void> | void;
}

/**
 * Formats a concise single-line summary for the Secretary driver.
 * Full details are fetched on demand via `autopilot_status` or `autopilot_batches`.
 */
export function formatSecretaryAutopilotNotice(event: AutopilotEventRecord): string {
  const parts: string[] = [
    `[Autopilot] kind=${event.kind}`,
    ...(event.issueId ? [`issueId=${event.issueId}`] : []),
    ...(event.sessionId ? [`sessionId=${event.sessionId}`] : []),
    `seq=${event.seq}`,
  ];
  return `${parts.join(" ")} (use autopilot_status or autopilot_batches for details)`;
}

/**
 * Registers the built-in peer drivers (`external`, `unattended`, `human`, and
 * `secretary` while `SECRETARY_CONTRIBUTION_POINT` has a contribution) onto
 * `autopilot.driver` so they follow the exact same extension path as plugin drivers.
 */
export function registerBuiltinAutopilotDrivers(
  kernel: Kernel,
  deps: BuiltinAutopilotDriverDeps,
): Unsubscribe {
  const existingIds = new Set(
    kernel.contributions
      .getAll<AutopilotDriverContribution>(AUTOPILOT_DRIVER_POINT)
      .map((d) => d.id),
  );

  const register = (driver: AutopilotDriverContribution): void => {
    if (existingIds.has(driver.id)) return;
    kernel.contributions.add(AUTOPILOT_DRIVER_POINT, driver, "core");
    existingIds.add(driver.id);
  };

  register({
    id: "external",
    label: "外部 AI / 脚本",
    description:
      "Expose state & decision events via the cursor event feed (`mira autopilot next` / `events`) for an external AI or controller.",
    builtin: true,
  });

  const secretaryDriver: AutopilotDriverContribution = {
    id: "secretary",
    label: "Mira 秘书",
    description:
      "Route actionable questions, stalls, and batch completions to the global Secretary inbox.",
    builtin: true,
    onEvent: async (event) => {
      if (!deps.notifySecretary) return;
      if (
        event.actionable ||
        event.kind === "batch_completed" ||
        event.kind === "autopilot_standby" ||
        event.kind === "autopilot_stopped"
      ) {
        await deps.notifySecretary(event);
      }
    },
  };

  let disposeSecretaryDriver: Unsubscribe | undefined;
  const syncSecretaryDriver = (): void => {
    const enabled =
      kernel.contributions.getAll(SECRETARY_CONTRIBUTION_POINT).length > 0;
    const registered = kernel.contributions
      .getAll<AutopilotDriverContribution>(AUTOPILOT_DRIVER_POINT)
      .some((d) => d.id === "secretary");
    if (enabled && !disposeSecretaryDriver && !registered) {
      disposeSecretaryDriver = kernel.contributions.add(
        AUTOPILOT_DRIVER_POINT,
        secretaryDriver,
        "core",
      );
    } else if (!enabled && disposeSecretaryDriver) {
      disposeSecretaryDriver();
      disposeSecretaryDriver = undefined;
    }
  };
  syncSecretaryDriver();

  register({
    id: "unattended",
    label: "Mira 无人值守",
    description:
      "Delegate per-session decisions to Mira's built-in single-session unattended mode.",
    builtin: true,
    onSessionAttached: async (ctx) => {
      await deps.unattended.set({ scope: ctx.sessionId, on: true });
    },
    onDetach: async (ctx) => {
      for (const sessionId of ctx.runningSessionIds) {
        try {
          await deps.unattended.set({ scope: sessionId, on: false });
        } catch (err) {
          console.error(
            `[autopilot] failed to disable unattended for ${sessionId}:`,
            err,
          );
        }
      }
    },
  });

  register({
    id: "human",
    label: "人工把关",
    description:
      "Auto-schedule batches and archive merged work, leaving all questions and approvals to you.",
    builtin: true,
  });

  const unsubContributions = kernel.contributions.onChange((point) => {
    if (point === SECRETARY_CONTRIBUTION_POINT) {
      syncSecretaryDriver();
    }
  });
  return () => {
    unsubContributions();
    if (disposeSecretaryDriver) {
      disposeSecretaryDriver();
      disposeSecretaryDriver = undefined;
    }
  };
}
