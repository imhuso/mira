import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { ISSUE_PROVIDER_POINT, type IssueProvider } from "@mira/issue-api";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import { TOOL_EXTENSION_POINT } from "@mira/tool-api";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  parseLeadingSkillBlock,
  type PromptDisplaySkill,
} from "@mira/ui-api";
import { createIssueAutomationSource } from "./automation.ts";
import { InFlightStartTracker } from "./claim-reclaim.ts";
import { ClaimEngine } from "./claims.ts";
import { createIssueCommands } from "./commands.ts";
import {
  ISSUE_BOARD_PAGE_ID,
  ISSUE_BOARD_PLUGIN_ID,
  issueBoardSettingsSchema,
} from "./config.ts";
import { IssueProviderSource } from "./registry.ts";
import {
  createIssueBoardService,
  ISSUE_BOARD_SERVICE,
} from "./service.ts";
import {
  defaultHolderName,
  resolveClaimSessionId,
  startIssues,
  triageIssue,
  type ScopedIssueApp,
  type StartSkillResolution,
} from "./start.ts";
import { createIssueBoardToolProvider } from "./tools.ts";

export * from "./automation.ts";
export * from "./claim-bridge.ts";
export * from "./claim-reclaim.ts";
export * from "./claims.ts";
export * from "./commands.ts";
export * from "./config.ts";
export * from "./page.ts";
export * from "./registry.ts";
export * from "./service.ts";
export * from "./start.ts";
export * from "./tools.ts";

export interface IssueBoardPluginHost {
  forPlugin(pluginId: string): ScopedIssueApp;
}

interface StartSkillRegistry {
  getStartSkillPrompt(
    cwd?: string,
  ): Promise<{
    readonly prompt?: string;
    readonly missing?: string;
    readonly skill?: { readonly name: string; readonly description?: string };
  }>;
}

export interface IssueBoardPluginOptions {
  readonly now?: () => Date;
  readonly leaseMinutes?: () => number;
}

export function createIssueBoardPlugin(
  options: IssueBoardPluginOptions = {},
): PluginManifest<typeof issueBoardSettingsSchema> {
  return definePlugin({
    id: ISSUE_BOARD_PLUGIN_ID,
    name: en.name,
    description: en.description,
    version: "0.1.0",
    builtin: true,
    api: "^1.1",
    requires: ["app"],
    provides: [ISSUE_BOARD_SERVICE],
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    extensionPoints: [
      ISSUE_PROVIDER_POINT,
      COMMAND_CONTRIBUTION_POINT,
      AUTOMATION_SOURCE_CONTRIBUTION_POINT,
      TOOL_EXTENSION_POINT,
    ],
    settings: issueBoardSettingsSchema,
    apply(ctx) {
      const t = (key: string, params?: Readonly<Record<string, string | number>>) =>
        ctx.t(key, params);
      const app = ctx.service<IssueBoardPluginHost>("app").forPlugin(ISSUE_BOARD_PLUGIN_ID);
      const source = new IssueProviderSource(
        () => ctx.contributions<IssueProvider>(ISSUE_PROVIDER_POINT),
        t,
      );
      const claims = new ClaimEngine({
        storage: app.storage,
        ...(options.now ? { now: options.now } : {}),
        leaseMinutes:
          options.leaseMinutes ??
          (() => ctx.config.leaseMinutes),
        t,
      });
      const settings = () => ctx.config;
      const holderName = () => defaultHolderName(ctx.config, t);
      // A missing or unreadable skill never blocks starting work.
      const startSkill = async (cwd: string): Promise<StartSkillResolution | undefined> => {
        try {
          const result = await ctx
            .tryService<StartSkillRegistry>("commands.slash")
            ?.getStartSkillPrompt(cwd);
          if (result?.missing) {
            console.warn(`[issue-board] start skill "${result.missing}" is missing or disabled`);
          }
          const block = result?.prompt;
          const skill: PromptDisplaySkill | undefined = result?.skill
            ? {
                name: result.skill.name,
                ...(result.skill.description ? { description: result.skill.description } : {}),
              }
            : block
              ? parseLeadingSkillBlock(block)?.skill
              : undefined;
          if (!block && !skill) {
            return undefined;
          }
          return {
            ...(block ? { block } : {}),
            ...(skill ? { skill } : {}),
          };
        } catch (err) {
          console.warn("[issue-board] failed to load the start skill:", err);
          return undefined;
        }
      };
      const inFlightStarts = new InFlightStartTracker();
      const deps = {
        source,
        claims,
        app,
        settings,
        holderName,
        startSkill,
        inFlightStarts,
        t,
      };
      const resolveSessionId = (sessionId: string) =>
        resolveClaimSessionId(app, sessionId);
      const reportWorktree = app.sessions.reportWorktree?.bind(app.sessions);
      ctx.provide(
        ISSUE_BOARD_SERVICE,
        createIssueBoardService({
          source,
          claims,
          holderName,
          resolveSessionId,
          ...(reportWorktree ? { reportWorktree } : {}),
          start: (input) => startIssues(deps, input),
          triage: (input) => triageIssue(deps, input),
          t,
        }),
      );
      ctx.contribute(
        TOOL_EXTENSION_POINT,
        createIssueBoardToolProvider({
          source,
          claims,
          holderName,
          resolveSessionId,
          ...(reportWorktree ? { reportWorktree } : {}),
        }),
      );
      ctx.onContributionsChange((point) => {
        if (point === ISSUE_PROVIDER_POINT) {
          app.views.invalidate(ISSUE_BOARD_PAGE_ID);
        }
      });
      for (const command of createIssueCommands(deps)) {
        ctx.contribute(COMMAND_CONTRIBUTION_POINT, command);
      }
      ctx.contribute(
        AUTOMATION_SOURCE_CONTRIBUTION_POINT,
        createIssueAutomationSource({ source, claims, inFlightStarts, t }),
      );
    },
  });
}

export const issueBoardPlugin: PluginManifest<typeof issueBoardSettingsSchema> =
  createIssueBoardPlugin();
