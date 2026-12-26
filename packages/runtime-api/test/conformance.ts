import type {
  AgentRuntime,
  ModelRef,
  RuntimeEvent,
  RuntimeSession,
} from "../src/index.ts";

export interface ConformanceContext {
  readonly name: string;
  readonly cwd: string;
  readonly model: ModelRef;
  readonly altModel?: ModelRef;
  readonly createRuntime: () => Promise<AgentRuntime> | AgentRuntime;
  readonly cleanupRuntime?: (rt: AgentRuntime) => Promise<void> | void;
}

export interface ConformanceAssertionApi {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => Promise<void>, timeoutMs?: number): void;
  expect(actual: unknown): {
    toBe(expected: unknown): void;
    toContain(expected: unknown): void;
    toBeGreaterThan(expected: number): void;
    toBeDefined(): void;
    not: { toBe(expected: unknown): void };
  };
}

async function collectTurn(
  session: RuntimeSession,
  text: string,
): Promise<{ readonly events: readonly RuntimeEvent[]; readonly text: string }> {
  const events: RuntimeEvent[] = [];
  let out = "";
  for await (const ev of session.prompt({ text })) {
    events.push(ev);
    if (ev.type === "text.delta") {
      out += ev.text;
    }
  }
  return { events, text: out };
}

/**
 * Runtime-agnostic conformance suite with two-way capability
 * verification:
 * - Every capability declared `true` (or non-`"none"`) is verified live.
 * - Capabilities declared `false` are probed for drift so newly supported
 *   upstream capabilities are surfaced rather than silently left disabled.
 */
export function registerRuntimeConformanceSuite(
  api: ConformanceAssertionApi,
  ctx: ConformanceContext,
): void {
  api.describe(`Runtime Conformance Suite: ${ctx.name}`, () => {
    api.it(
      "verifies descriptor, capabilities (two-way), streaming order, mid-turn model switch, steer, abort, usage/cost, rewind, and resume",
      async () => {
        const runtime = await ctx.createRuntime();
        const driftNotes: string[] = [];
        const allUsageEvents: Extract<RuntimeEvent, { type: "usage" }>[] = [];

        const recordUsage = (events: readonly RuntimeEvent[]) => {
          for (const ev of events) {
            if (ev.type === "usage") {
              allUsageEvents.push(ev);
            }
          }
        };

        try {
          // 1. Descriptor & capabilities contract
          const desc = await runtime.describe?.();
          api.expect(desc).toBeDefined();
          api.expect(desc?.state).toBe("ready");
          const caps = runtime.capabilities();
          api.expect(["none", "in-place", "fork"]).toContain(caps.rewind);
          api.expect(caps.permissionModes.length).toBeGreaterThan(0);

          // 2. listModels capability check
          const listedModels = await runtime.listModels();
          if (caps.listModels) {
            api.expect(listedModels.length).toBeGreaterThan(0);
          } else if (listedModels.length > 0) {
            driftNotes.push(
              `listModels returned ${listedModels.length} model(s) despite listModels=false`,
            );
          }

          // 3. Create session & first turn streaming order
          const session = await runtime.createSession({
            cwd: ctx.cwd,
            model: ctx.model,
            permissionMode: "review",
            systemPrompt:
              "You are a concise test assistant. Always follow output instructions literally.",
          });

          const token = `MIRA_CONF_${Date.now().toString(36)}`;
          const turn1 = await collectTurn(
            session,
            `Remember this code: ${token}. Reply with exactly: ACK ${token}`,
          );
          recordUsage(turn1.events);
          const turnEnds1 = turn1.events.filter((e) => e.type === "turn.end");
          api.expect(turnEnds1.length).toBe(1);
          api.expect(turn1.events.at(-1)?.type).toBe("turn.end");
          api.expect(turn1.text).toContain(token);

          // 4. Switch permission mode & idle model switch
          if (
            session.setPermissionMode &&
            caps.permissionModes.includes("default")
          ) {
            await session.setPermissionMode("default");
          }
          if (caps.modelSwitching) {
            await session.setModel(ctx.altModel ?? ctx.model);
            await session.setModel(ctx.model);
          }

          // 5. Mid-turn modelSwitchInTurn + abort two-way verification
          const midTurnEvents: RuntimeEvent[] = [];
          let midTurnModelSwitched = false;
          let midTurnModelSwitchError: unknown;
          for await (const ev of session.prompt({
            text: "Write a 500-word essay about the history of computing.",
          })) {
            midTurnEvents.push(ev);
            if (!midTurnModelSwitched && ev.type === "text.delta") {
              midTurnModelSwitched = true;
              try {
                await session.setModel(ctx.altModel ?? ctx.model);
              } catch (err) {
                midTurnModelSwitchError = err;
              }
              void session.abort();
            }
          }
          recordUsage(midTurnEvents);
          const abortEnds = midTurnEvents.filter((e) => e.type === "turn.end");
          api.expect(abortEnds.length).toBe(1);

          if (midTurnModelSwitched) {
            if (caps.modelSwitchInTurn) {
              api.expect(midTurnModelSwitchError).toBe(undefined);
            } else if (!midTurnModelSwitchError) {
              driftNotes.push(
                "setModel succeeded mid-turn despite modelSwitchInTurn=false",
              );
            }
          }

          // Follow-up after abort works
          const afterAbort = await collectTurn(
            session,
            "Reply with exactly: AFTER_ABORT_OK",
          );
          recordUsage(afterAbort.events);
          api.expect(afterAbort.events.at(-1)?.type).toBe("turn.end");
          api.expect(afterAbort.text).toContain("AFTER_ABORT_OK");

          // 6. Mid-turn steer two-way verification
          let steerAttempted = false;
          let steerError: unknown;
          const steerEvents: RuntimeEvent[] = [];
          for await (const ev of session.prompt({
            text: "Count slowly from 1 to 80, writing a short sentence for each number.",
          })) {
            steerEvents.push(ev);
            if (!steerAttempted && ev.type === "text.delta") {
              steerAttempted = true;
              try {
                for await (const _steerEv of session.prompt({
                  text: "Stop counting now and reply with STEER_ACK.",
                })) {
                  // Drain steer stream
                }
              } catch (err) {
                steerError = err;
              }
              void session.abort();
            }
          }
          recordUsage(steerEvents);
          if (steerAttempted) {
            if (caps.steer) {
              api.expect(steerError).toBe(undefined);
            } else if (!steerError) {
              driftNotes.push("mid-turn steer succeeded despite steer=false");
            }
          }

          // 7. costTracking / usage two-way verification
          const hasUsageEvents = allUsageEvents.length > 0;
          if (caps.costTracking) {
            api.expect(hasUsageEvents).toBe(true);
          } else if (hasUsageEvents) {
            driftNotes.push(
              "usage events emitted despite costTracking=false",
            );
          }

          // 8. Rewind semantics branched by capabilities.rewind
          if (caps.rewind === "fork" && session.rewindToTurn) {
            const origId = session.ref.sessionId;
            const res = await session.rewindToTurn(1);
            api.expect(res?.forkedRef?.sessionId).toBeDefined();
            api.expect(res?.forkedRef?.sessionId).not.toBe(origId);
          } else if (caps.rewind === "in-place" && session.rewindToTurn) {
            const origId = session.ref.sessionId;
            await session.rewindToTurn(1);
            api.expect(session.ref.sessionId).toBe(origId);
          } else if (caps.rewind === "none" && session.rewindToTurn) {
            let rewindSucceeded = false;
            try {
              await session.rewindToTurn(1);
              rewindSucceeded = true;
            } catch {
              // Expected rejection
            }
            if (rewindSucceeded) {
              driftNotes.push("rewindToTurn succeeded despite rewind='none'");
            }
          }

          // 9. Dispose & resumeSession preserves history
          const savedRef = { ...session.ref };
          await session.dispose();

          if (caps.sessionResume) {
            const resumed = await runtime.resumeSession(savedRef, {
              cwd: ctx.cwd,
              model: ctx.model,
            });
            const turnResume = await collectTurn(
              resumed,
              "What was the MIRA_CONF_ code from my first message? Reply with just that code.",
            );
            recordUsage(turnResume.events);
            api.expect(turnResume.events.at(-1)?.type).toBe("turn.end");
            api.expect(turnResume.text).toContain(token);
            await resumed.dispose();
          }

          if (driftNotes.length > 0) {
            console.warn(
              `[conformance:drift] ${ctx.name}:\n  - ${driftNotes.join("\n  - ")}`,
            );
          }
        } finally {
          if (ctx.cleanupRuntime) {
            await ctx.cleanupRuntime(runtime);
          } else {
            await runtime.dispose?.();
          }
        }
      },
      180_000,
    );
  });
}
