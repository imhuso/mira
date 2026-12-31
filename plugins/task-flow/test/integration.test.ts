import {
  FLOW_CHANGED_TOPIC,
  FLOW_CONDITION_POINT,
  FLOW_SERVICE,
  FLOW_TRIGGER_POINT,
  type FlowConditionContribution,
  type FlowOccurrence,
  type FlowRuleView,
  type FlowTriggerContribution,
} from "@mira/flow-api";
import { CoreRpcRouter, type AppPluginHost } from "../../../packages/app/src/index.ts";
import { createKernel, definePlugin } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CallerContext,
  type CommandDefinition,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { taskFlowPlugin } from "../src/index.ts";

describe("task-flow integration with Kernel + AppPluginHost + RpcRouter", () => {
  it("stays completely inactive when disabled (defaultEnabled: false)", async () => {
    const kernel = createKernel();
    kernel.register(taskFlowPlugin);
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: false,
    });
    await kernel.reconcile();

    expect(kernel.getState("task-flow")).toBe("off");
    expect(kernel.services.tryGet(FLOW_SERVICE)).toBeUndefined();
    expect(router.commands.list().filter((c) => c.id.startsWith("flow."))).toEqual([]);
    expect(kernel.contributions.getAll(FLOW_TRIGGER_POINT)).toEqual([]);

    await router.dispose();
    await kernel.dispose();
  });

  it("runs a third-party plugin trigger, condition, and action through real Kernel + AppPluginHost + RpcRouter", async () => {
    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "task-flow", enabled: true }],
      },
    });

    const dispatchedCallers: Array<{ input: Record<string, unknown>; caller?: CallerContext }> = [];
    let emitCustom!: (o: FlowOccurrence) => void;
    let ready = false;

    // Separate third-party plugin outside the engine (acceptance criterion 10).
    const thirdPartyPlugin = definePlugin({
      id: "acme-custom-flow",
      name: "Custom Flow",
      version: "0.1.0",
      builtin: true,
      api: "^1",
      requires: ["app"],
      extensionPoints: [FLOW_TRIGGER_POINT, FLOW_CONDITION_POINT, COMMAND_CONTRIBUTION_POINT],
      apply(ctx) {
        ctx.contribute<FlowTriggerContribution>(FLOW_TRIGGER_POINT, {
          id: "acme.tick",
          title: "Acme tick",
          description: "Custom test trigger",
          paramsSchema: { type: "object", properties: {} },
          subscribe({ emit }) {
            emitCustom = emit;
            return () => {};
          },
        });
        ctx.contribute<FlowConditionContribution>(FLOW_CONDITION_POINT, {
          id: "acme.ready",
          title: "Acme ready",
          description: "Custom test condition",
          paramsSchema: { type: "object", properties: {} },
          async evaluate() {
            return ready
              ? { status: "met", reason: "Ready now" }
              : { status: "waiting", reason: "Not ready yet" };
          },
        });
        ctx.contribute<CommandDefinition>(COMMAND_CONTRIBUTION_POINT, {
          id: "acme.doWork",
          domain: "acme",
          action: "doWork",
          description: "Custom action command",
          automationAction: true,
          safeguardOverrides: ["bypass"],
          inputSchema: {
            type: "object",
            required: ["label"],
            properties: {
              label: { type: "string" },
              bypass: { type: "boolean" },
            },
            additionalProperties: false,
          },
          handler(input, caller) {
            dispatchedCallers.push({ input, caller });
            return { ok: true };
          },
        });
      },
    });

    kernel.registerAll([taskFlowPlugin, thirdPartyPlugin]);
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: false,
    });
    await kernel.reconcile();

    // Only flow.notify is an automationAction among task-flow's commands.
    const flowCommands = router.commands.list().filter((c) => c.id.startsWith("flow."));
    expect(flowCommands.filter((c) => c.automationAction).map((c) => c.id)).toEqual([
      "flow.notify",
    ]);
    expect(flowCommands.find((c) => c.id === "flow.cancel")?.destructive).toBe(true);
    expect(flowCommands.find((c) => c.id === "flow.run")?.destructive).toBe(true);

    // CommandRegistry copies safeguardOverrides to metadata.
    const acmeMeta = router.commands.list().find((c) => c.id === "acme.doWork");
    expect(acmeMeta?.safeguardOverrides).toEqual(["bypass"]);

    // Catalog exposes third-party trigger, condition, and action.
    const catalog = (await router.dispatch("flow.catalog", {})) as {
      triggers: Array<{ id: string }>;
      conditions: Array<{ id: string }>;
      actions: Array<{ id: string }>;
    };
    expect(catalog.triggers.some((t) => t.id === "acme.tick")).toBe(true);
    expect(catalog.conditions.some((c) => c.id === "acme.ready")).toBe(true);
    expect(catalog.actions.some((a) => a.id === "acme.doWork")).toBe(true);

    const changed: unknown[] = [];
    kernel.events.on(FLOW_CHANGED_TOPIC, (ev) => changed.push(ev));

    // Create rule via JSON rule string (CLI style).
    const created = (await router.dispatch("flow.create", {
      rule: JSON.stringify({
        name: "Custom rule",
        on: "acme.tick",
        when: [{ type: "acme.ready" }],
        do: [{ command: "acme.doWork", args: { label: "{{data.label}}" } }],
      }),
    })) as FlowRuleView;
    expect(created.status).toBe("waiting");
    expect(changed.length).toBeGreaterThanOrEqual(1);

    // Safeguard override rejected via flow.create.
    await expect(
      router.dispatch("flow.create", {
        on: "acme.tick",
        do: [{ command: "acme.doWork", args: { label: "x", bypass: true } }],
      }),
    ).rejects.toThrow(/safeguard override/i);

    // Emit while condition is waiting -> stays waiting.
    emitCustom({ key: "t-1", at: Date.now() + 10, data: { label: "hello" } });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(dispatchedCallers).toHaveLength(0);

    // Flip condition -> check -> action runs through RpcRouter.dispatch with local caller!
    ready = true;
    await router.dispatch("flow.check", { id: created.id });
    expect(dispatchedCallers).toHaveLength(1);
    expect(dispatchedCallers[0]!.input).toEqual({ label: "hello" });
    expect(dispatchedCallers[0]!.caller).toEqual({ kind: "local" });

    // Confirm appHost.commands.dispatch propagates caller context (unlike invoke).
    const appHost = kernel.services.get<AppPluginHost>("app").forPlugin("acme-custom-flow");
    await appHost.commands.dispatch("acme.doWork", { label: "via-dispatch" });
    expect(dispatchedCallers[1]!.caller).toEqual({ kind: "local" });

    const detail = (await router.dispatch("flow.get", { id: created.id })) as {
      rule: FlowRuleView;
      log: unknown[];
    };
    expect(detail.rule.status).toBe("done");
    expect(detail.log.length).toBeGreaterThan(0);

    await router.dispose();
    await kernel.dispose();
  });

  it("exposes headless=true on AppPluginHost when CoreRpcRouter is headless", async () => {
    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "task-flow", enabled: true }],
      },
    });
    kernel.register(taskFlowPlugin);
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });
    await kernel.reconcile();

    const scoped = kernel.services.get<AppPluginHost>("app").forPlugin("task-flow");
    expect(scoped.headless).toBe(true);
    expect(scoped.sessions.isDraining()).toBe(false);
    router.sessions.setDraining(true);
    expect(scoped.sessions.isDraining()).toBe(true);
    router.sessions.setDraining(false);

    await router.dispose();
    await kernel.dispose();
  });

  it("supports the example rule shape with no scope/cwd in JSON by taking shell cwd on flow.create and filling cwd at dispatch", async () => {
    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "task-flow", enabled: true }],
      },
    });

    const seenScopes: Array<string | undefined> = [];
    const seenStarts: Array<Record<string, unknown>> = [];
    let emitDone!: (o: FlowOccurrence) => void;

    const standinPlugin = definePlugin({
      id: "standin-work-flow",
      name: "Standin Work Flow",
      version: "0.1.0",
      builtin: true,
      api: "^1",
      requires: ["app"],
      extensionPoints: [FLOW_TRIGGER_POINT, FLOW_CONDITION_POINT, COMMAND_CONTRIBUTION_POINT],
      apply(ctx) {
        ctx.contribute<FlowTriggerContribution>(FLOW_TRIGGER_POINT, {
          id: "work.completed",
          title: "Work completed",
          description: "Neutral stand-in trigger",
          paramsSchema: { type: "object", properties: {} },
          subscribe({ scope, emit }) {
            seenScopes.push(scope.cwd);
            emitDone = emit;
            return () => {};
          },
          async scan({ scope }) {
            seenScopes.push(scope.cwd);
            return [];
          },
        });
        ctx.contribute<FlowConditionContribution>(FLOW_CONDITION_POINT, {
          id: "work.dependenciesDone",
          title: "Work dependencies done",
          description: "Neutral stand-in condition",
          paramsSchema: {
            type: "object",
            required: ["target"],
            properties: { target: { type: "string" } },
          },
          async evaluate({ scope }) {
            seenScopes.push(scope.cwd);
            return { status: "met", reason: "All prerequisites done" };
          },
        });
        ctx.contribute<CommandDefinition>(COMMAND_CONTRIBUTION_POINT, {
          id: "work.start",
          domain: "work",
          action: "start",
          description: "Neutral stand-in start command requiring cwd",
          automationAction: true,
          inputSchema: {
            type: "object",
            required: ["cwd", "ids"],
            properties: {
              cwd: { type: "string" },
              ids: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
          handler(input) {
            seenStarts.push(input);
            return { ok: true };
          },
        });
      },
    });

    kernel.registerAll([taskFlowPlugin, standinPlugin]);
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: false,
    });
    await kernel.reconcile();

    const createMeta = router.commands.list().find((c) => c.id === "flow.create");
    expect(createMeta?.cwdFromShell).toBe(true);

    // Exact example rule shape: no scope in rule JSON, no cwd in action args.
    const rule = (await router.dispatch("flow.create", {
      cwd: "/example/repo",
      rule: JSON.stringify({
        on: "work.completed",
        when: [{ type: "work.dependenciesDone", target: "B" }],
        do: [{ command: "work.start", args: { ids: ["B"] } }],
        once: true,
      }),
    })) as FlowRuleView;

    expect(rule.scope).toEqual({ cwd: "/example/repo" });
    emitDone({ key: "work-A-done", at: Date.now() + 10, data: {} });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(seenScopes.every((cwd) => cwd === "/example/repo")).toBe(true);
    expect(seenStarts).toEqual([{ cwd: "/example/repo", ids: ["B"] }]);

    await router.dispose();
    await kernel.dispose();
  });
});
