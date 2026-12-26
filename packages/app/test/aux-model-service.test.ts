import { describe, expect, it, vi } from "vitest";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import {
  AuxModelService,
  resolveAuxModelSpec,
} from "../src/aux-model-service.ts";
import type { ModelService } from "../src/model-service.ts";

describe("AuxModelService", () => {
  it("resolves tier aliases (strong/slow, fast/smol, default), @role, and provider/model specs", async () => {
    const mockModelService = {
      async resolveModelSpec(spec: string) {
        if (spec === "@reviewer") {
          return {
            model: { provider: "anthropic", id: "claude-sonnet-4" },
            matchedSpec: spec,
          };
        }
        if (spec === "openai/gpt-5") {
          return {
            model: { provider: "openai", id: "gpt-5" },
            matchedSpec: spec,
          };
        }
        return undefined;
      },
      async getTiers() {
        return [
          {
            tier: "strong",
            available: true,
            model: { provider: "anthropic", id: "claude-opus-4" },
          },
          {
            tier: "fast",
            available: true,
            model: { provider: "google", id: "gemini-2.5-flash" },
          },
          {
            tier: "default",
            available: true,
            model: { provider: "openai", id: "gpt-5-mini" },
          },
        ];
      },
    } as unknown as ModelService;

    const strongRes = await resolveAuxModelSpec(mockModelService, "strong");
    expect(strongRes?.model).toEqual({
      provider: "anthropic",
      id: "claude-opus-4",
    });

    const slowRes = await resolveAuxModelSpec(mockModelService, "slow");
    expect(slowRes?.model).toEqual({
      provider: "anthropic",
      id: "claude-opus-4",
    });

    const smolRes = await resolveAuxModelSpec(mockModelService, "smol");
    expect(smolRes?.model).toEqual({
      provider: "google",
      id: "gemini-2.5-flash",
    });

    const roleRes = await resolveAuxModelSpec(mockModelService, "@reviewer");
    expect(roleRes?.model).toEqual({
      provider: "anthropic",
      id: "claude-sonnet-4",
    });

    const directRes = await resolveAuxModelSpec(
      mockModelService,
      "openai/gpt-5",
    );
    expect(directRes?.model).toEqual({
      provider: "openai",
      id: "gpt-5",
    });
  });

  it("completes text via ephemeral tool-less session and disposes afterwards", async () => {
    const kernel = createKernel();
    const dispose = vi.fn(async () => {});
    const createSession = vi.fn(async () => ({
      ref: { runtimeId: "mock", sessionId: "ephem_1" },
      async *prompt(): AsyncIterable<RuntimeEvent> {
        yield { type: "text.delta", text: '{"risk":"low",' };
        yield { type: "text.delta", text: '"reasons":[],"concerns":[]}' };
        yield { type: "turn.end", reason: "done" };
      },
      abort: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      respond: vi.fn(async () => {}),
      dispose,
    }));

    kernel.services.register("runtime", {
      id: "mock",
      createSession,
    } as unknown as AgentRuntime);

    kernel.services.register("models", {
      async resolveModelSpec() {
        return {
          model: { provider: "anthropic", id: "claude-opus-4" },
          matchedSpec: "strong",
        };
      },
    } as unknown as ModelService);

    const aux = new AuxModelService(kernel);
    const result = await aux.complete({
      model: "strong",
      systemPrompt: "Be strict",
      prompt: "Evaluate",
      affinityKey: "aux:test",
    });

    expect(result.text).toBe('{"risk":"low","reasons":[],"concerns":[]}');
    expect(result.model).toEqual({
      provider: "anthropic",
      id: "claude-opus-4",
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        tools: [],
        mcpServers: [],
        skills: [],
        permissionMode: "review",
      }),
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("fails with timeout, aborts session, and disposes on slow response", async () => {
    const kernel = createKernel();
    const abort = vi.fn(async () => {});
    const dispose = vi.fn(async () => {});

    kernel.services.register("runtime", {
      id: "mock",
      createSession: vi.fn(async () => ({
        ref: { runtimeId: "mock", sessionId: "ephem_slow" },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          yield { type: "text.delta", text: "too late" };
        },
        abort,
        setModel: vi.fn(async () => {}),
        respond: vi.fn(async () => {}),
        dispose,
      })),
    } as unknown as AgentRuntime);

    kernel.services.register("models", {
      async resolveModelSpec() {
        return {
          model: { provider: "anthropic", id: "claude-opus-4" },
          matchedSpec: "strong",
        };
      },
    } as unknown as ModelService);

    const aux = new AuxModelService(kernel);
    await expect(
      aux.complete({
        model: "strong",
        prompt: "slow",
        timeoutMs: 30,
      }),
    ).rejects.toThrow(/timed out/i);

    expect(abort).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("prefers stateless runtime.complete() over createSession() and aborts signal on timeout", async () => {
    const kernel = createKernel();
    const createSession = vi.fn();
    let aborted = false;
    const complete = vi.fn(
      async (req: {
        readonly prompt: string;
        readonly signal?: AbortSignal;
      }) => {
        if (req.prompt === "slow") {
          req.signal?.addEventListener("abort", () => {
            aborted = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          return { text: "late" };
        }
        return { text: "  fast-title  " };
      },
    );

    kernel.services.register("runtime", {
      id: "mock",
      createSession,
      complete,
    } as unknown as AgentRuntime);

    kernel.services.register("models", {
      async resolveModelSpec() {
        return {
          model: { provider: "anthropic", id: "claude-haiku-4-5" },
          matchedSpec: "smol",
        };
      },
    } as unknown as ModelService);

    const aux = new AuxModelService(kernel);
    const res = await aux.complete({
      model: "smol",
      systemPrompt: "Title generator",
      prompt: "Summarize task",
      affinityKey: "aux:title",
    });

    expect(res.text).toBe("fast-title");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();

    await expect(
      aux.complete({
        model: "smol",
        prompt: "slow",
        timeoutMs: 30,
      }),
    ).rejects.toThrow(/timed out/i);
    expect(aborted).toBe(true);
  });

  it("defaults omitted model option to fast tier instead of strong", async () => {
    const kernel = createKernel();
    const complete = vi.fn(async () => ({ text: "classified" }));
    const resolveModelSpec = vi.fn(async (spec: string) => ({
      model: { provider: "google", id: "gemini-2.5-flash" },
      matchedSpec: spec,
    }));

    kernel.services.register("runtime", {
      id: "mock",
      createSession: vi.fn(),
      complete,
    } as unknown as AgentRuntime);
    kernel.services.register("models", {
      resolveModelSpec,
    } as unknown as ModelService);

    const aux = new AuxModelService(kernel);
    const res = await aux.complete({
      prompt: "Classify tier",
    });

    expect(res.text).toBe("classified");
    expect(resolveModelSpec).toHaveBeenCalledWith("fast", undefined);
  });
});
