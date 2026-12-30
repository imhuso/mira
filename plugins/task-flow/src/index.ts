import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import {
  FLOW_CHANGED_TOPIC,
  FLOW_CONDITION_POINT,
  FLOW_SERVICE,
  FLOW_TRIGGER_POINT,
  type FlowConditionContribution,
  type FlowTriggerContribution,
} from "@mira/flow-api";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  extractAutomationActionSessionIds,
  type CommandMetadata,
  type PluginTone,
  type UiLanguage,
} from "@mira/ui-api";
import { createFlowCommands } from "./commands.ts";
import { createSessionFinishedTrigger, type SessionTriggerApp } from "./contrib/session.ts";
import { FlowEngine, type EngineStorage } from "./engine/index.ts";
import { formatEngineNotice } from "./locales.ts";

export { FlowEngine } from "./engine/index.ts";
export { createSessionFinishedTrigger, SESSION_FINISHED_TRIGGER_ID } from "./contrib/session.ts";
export { createFlowCommands } from "./commands.ts";

export const TASK_FLOW_PLUGIN_ID = "task-flow";

interface TaskFlowScopedApp extends SessionTriggerApp {
  readonly headless?: boolean;
  readonly sessions: SessionTriggerApp["sessions"] & {
    isDraining?(): boolean;
  };
  uiLanguage(): UiLanguage;
  readonly storage: EngineStorage;
  readonly commands: {
    list(): readonly CommandMetadata[];
    dispatch<TResult = unknown>(
      id: string,
      input?: Record<string, unknown>,
    ): Promise<TResult>;
  };
  readonly events: {
    emit<T = unknown>(topic: string, payload: T): void;
    on<T = unknown>(topic: string, handler: (payload: T) => void): () => void;
  };
  notify(notice: {
    readonly title?: string;
    readonly message: string;
    readonly tone?: PluginTone;
  }): void;
  every(jobId: string, intervalMs: number, fn: () => void | Promise<void>): () => void;
}

interface TaskFlowAppHost {
  forPlugin(pluginId: string): TaskFlowScopedApp;
}

function extractProducedRefs(result: unknown): readonly string[] {
  const out = [...extractAutomationActionSessionIds(result)];
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const r = result as Record<string, unknown>;
    const pushRef = (v: unknown) => {
      if (typeof v === "string" && v.length > 0 && !out.includes(v)) {
        out.push(v);
      }
    };
    const pushAll = (v: unknown) => {
      if (Array.isArray(v)) {
        for (const item of v) pushRef(item);
      }
    };
    pushAll(r.refs);
    if (r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
      pushAll((r.data as Record<string, unknown>).refs);
    }
  }
  return out;
}

export const taskFlowPlugin: PluginManifest = definePlugin({
  id: TASK_FLOW_PLUGIN_ID,
  name: en.name,
  description: en.description,
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  defaultEnabled: false,
  api: "^1",
  requires: ["app"],
  provides: [FLOW_SERVICE],
  extensionPoints: [
    FLOW_TRIGGER_POINT,
    FLOW_CONDITION_POINT,
    COMMAND_CONTRIBUTION_POINT,
  ],
  readme: pluginReadme,
  locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
  apply(ctx) {
    const app = ctx.service<TaskFlowAppHost>("app").forPlugin(TASK_FLOW_PLUGIN_ID);

    const getTriggers = () =>
      ctx.contributions<FlowTriggerContribution>(FLOW_TRIGGER_POINT);
    const getConditions = () =>
      ctx.contributions<FlowConditionContribution>(FLOW_CONDITION_POINT);
    const listCommands = () => app.commands.list();

    const engine = new FlowEngine({
      storage: app.storage,
      getTriggers,
      getConditions,
      listCommands,
      dispatchCommand: (id, input) => app.commands.dispatch(id, input),
      extractProducedRefs,
      onChange: (event) => app.events.emit(FLOW_CHANGED_TOPIC, event),
      onNotify: (notice) => app.notify(formatEngineNotice(notice, app.uiLanguage())),
      schedulePeriodic: (fn, intervalMs) =>
        app.every("task-flow-check", intervalMs, fn),
      onContributionsChange: (handler) => ctx.onContributionsChange(handler),
      headless: app.headless === true,
      isDraining: () => app.sessions.isDraining?.() === true,
      onError: (err) => {
        console.warn("[task-flow]", err instanceof Error ? err.message : String(err));
      },
    });

    ctx.provide(FLOW_SERVICE, engine);
    ctx.contribute(FLOW_TRIGGER_POINT, createSessionFinishedTrigger(app));

    for (const cmd of createFlowCommands({
      flow: engine,
      getTriggers,
      getConditions,
      listCommands,
      uiLanguage: () => app.uiLanguage(),
      notify: (notice) => app.notify(notice),
    })) {
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, cmd);
    }

    ctx.onDispose(() => {
      engine.dispose();
    });

    if (!app.headless) {
      void engine.start().catch((err) => {
        console.warn("[task-flow] Failed to start engine:", err);
      });
    }
  },
});
