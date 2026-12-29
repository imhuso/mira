import type { RuntimeSessionTool, RuntimeSessionToolResult } from "@mira/runtime-api";
import type { CommandMetadata } from "@mira/ui-api";
import { configKeySetCommand, listConfigKeyMetadata } from "../config/config-schema.ts";
import { AppError } from "../errors.ts";
import { redactSecrets } from "./sanitize.ts";

export const SECRETARY_PRODUCT_TOOL_NAMES = [
  "mira_help",
  "mira_setting_set",
  "mira_notification_channel_set",
] as const;

/**
 * Settings the secretary may change when the user asks: notification and display preferences.
 * Anything that widens access, sends data somewhere new, runs code or costs money stays out
 * (`notifications.channels`, permissions, plugins, remote access, models, prompts).
 */
export const SECRETARY_WRITABLE_CONFIG_KEYS: readonly string[] = [
  "notifications.enabled",
  "notifications.events.needsInput",
  "notifications.events.done",
  "notifications.events.error",
  "notifications.events.stalled",
  "notifications.events.teamAlert",
  "notifications.suppressWhenFocused",
  "notifications.mergeWindowSec",
  "notifications.sound",
  "notifications.levels",
  "theme",
  "colorTheme",
  "language",
  "fontSize",
  "fontFamily",
  "codeFontFamily",
  "showTurnMetrics",
  "compactStream",
  "autoScroll",
  "projectSortOrder",
];

const WRITABLE: ReadonlySet<string> = new Set(SECRETARY_WRITABLE_CONFIG_KEYS);
const MAX_SETTINGS = 30;
const MAX_COMMANDS = 20;
const MAX_PLUGINS = 5;

interface PluginSummary {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly hasSettings?: boolean;
}

export interface SecretaryProductDeps {
  readonly listCommands: () => readonly CommandMetadata[];
  readonly dispatchCommand: (id: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Throws unless the current turn is a direct, untainted user request. */
  readonly assertUserRequest: (sessionId: string | undefined) => void;
  readonly recordChange: (
    sessionId: string | undefined,
    key: string,
    detail: { readonly previous: unknown; readonly value: unknown },
  ) => Promise<void>;
}

function result(data: unknown, isError = false): RuntimeSessionToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Lowercase words; Chinese has no spaces, so its runs are split into two-character terms. */
function searchTerms(query: string): readonly string[] {
  const terms = new Set<string>();
  for (const word of query.toLowerCase().match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? []) {
    if (!/\p{Script=Han}/u.test(word) || word.length <= 2) {
      terms.add(word);
      continue;
    }
    for (let i = 0; i < word.length - 1; i++) terms.add(word.slice(i, i + 2));
  }
  return [...terms];
}

/** Best matches first. Rare words count more, and weak matches are dropped. */
function rank<T>(
  items: readonly T[],
  terms: readonly string[],
  textOf: (item: T) => string,
): readonly T[] {
  const texts = items.map((item) => textOf(item).toLowerCase());
  const scores = items.map(() => 0);
  for (const term of terms) {
    const hits = texts.flatMap((text, index) => (text.includes(term) ? [index] : []));
    const weight = Math.log(1 + items.length / Math.max(1, hits.length));
    for (const index of hits) scores[index]! += weight;
  }
  const minimum = Math.max(...scores) / 2;
  return items
    .map((item, index) => ({ item, score: scores[index]! }))
    .filter(({ score }) => score > 0 && score >= minimum)
    .sort((x, y) => y.score - x.score)
    .map(({ item }) => item);
}

export function buildSecretaryProductTools(deps: SecretaryProductDeps): RuntimeSessionTool[] {
  const readValue = async (key: string): Promise<unknown> => {
    const command = key.startsWith("memory.") ? "config.explain" : "config.get";
    const res = (await deps.dispatchCommand(command, { key })) as { value?: unknown };
    return res.value ?? null;
  };

  /** Current value for the model; privacy word lists stay out and embedded secrets are masked. */
  const describeValue = async (key: string): Promise<Record<string, unknown>> => {
    if (key.startsWith("privacy.")) return {};
    const value = await readValue(key);
    if (value === null || typeof value === "boolean" || typeof value === "number") {
      return { currentValue: value };
    }
    return {
      currentValue: redactSecrets(typeof value === "string" ? value : JSON.stringify(value)),
    };
  };

  const listPlugins = async (): Promise<readonly PluginSummary[]> => {
    const res = (await deps.dispatchCommand("plugin.list", {})) as
      | readonly PluginSummary[]
      | { readonly plugins?: readonly PluginSummary[] };
    return "plugins" in res ? (res.plugins ?? []) : (res as readonly PluginSummary[]);
  };

  /** Field meanings only: plugin values can hold private endpoints. */
  const describePlugin = async (plugin: PluginSummary) => {
    const base = {
      id: plugin.id,
      name: plugin.name,
      description: plugin.description,
      enabled: plugin.enabled,
    };
    if (!plugin.hasSettings) return base;
    const { schema } = (await deps.dispatchCommand("plugin.settings.get", { id: plugin.id })) as {
      schema?: { properties?: Record<string, { description?: string; default?: unknown }> };
    };
    return {
      ...base,
      settings: Object.entries(schema?.properties ?? {}).map(([key, field]) => ({
        key,
        description: field.description,
      })),
      userCommand: `mira plugin settings set ${plugin.id} <key> <value>`,
    };
  };

  return [
    {
      name: "mira_help",
      label: "Look Up Mira",
      description:
        "Look up what this running version of Mira can do: every setting (meaning, allowed values, current value, how to change it), every command and every plugin with its settings. Use it first for any question about Mira itself. Omit `query` for an overview of all areas.",
      readOnlyHint: true,
      toolClass: "read-only",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Keywords in Chinese or English, or a key / command prefix, e.g. '通知 notification' or 'autopilot'",
          },
        },
        additionalProperties: false,
      },
      execute: async (call) => {
        const settings = listConfigKeyMetadata();
        const commands = deps.listCommands();
        const plugins = await listPlugins();
        const terms = searchTerms(String(call.arguments.query ?? ""));
        if (terms.length === 0) {
          return result({
            settingAreas: [...new Set(settings.map((meta) => meta.key.split(".")[0]))],
            commandAreas: [...new Set(commands.map((command) => command.domain))].sort(),
            changeableSettings: SECRETARY_WRITABLE_CONFIG_KEYS,
            plugins: plugins.map(({ id, name, enabled }) => ({ id, name, enabled })),
          });
        }
        const foundSettings = rank(
          settings,
          terms,
          (meta) =>
            [meta.key, meta.description, ...(meta.values ?? [])]
              .map((part) => (typeof part === "string" ? part : `${part.zh} ${part.en}`))
              .join(" "),
        );
        const foundCommands = rank(
          commands,
          terms,
          (command) => `${command.id} ${command.description}`,
        );
        const foundPlugins = rank(
          plugins,
          terms,
          (plugin) => `${plugin.id} ${plugin.name ?? ""} ${plugin.description ?? ""}`,
        );
        return result({
          settings: await Promise.all(
            foundSettings.slice(0, MAX_SETTINGS).map(async (meta) => ({
              key: meta.key,
              description: meta.description,
              ...(meta.values ? { values: meta.values } : {}),
              ...(WRITABLE.has(meta.key)
                ? { youCanChange: true }
                : { youCanChange: false, userCommand: configKeySetCommand(meta) }),
              ...(await describeValue(meta.key)),
            })),
          ),
          commands: foundCommands.slice(0, MAX_COMMANDS).map((command) => ({
            usage: `mira ${command.domain} ${command.action.replaceAll(".", " ")}`,
            description: command.description,
            parameters: Object.keys(
              (command.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
            ),
          })),
          plugins: await Promise.all(foundPlugins.slice(0, MAX_PLUGINS).map(describePlugin)),
          omitted: {
            settings: Math.max(0, foundSettings.length - MAX_SETTINGS),
            commands: Math.max(0, foundCommands.length - MAX_COMMANDS),
            plugins: Math.max(0, foundPlugins.length - MAX_PLUGINS),
          },
        });
      },
    },
    {
      name: "mira_setting_set",
      label: "Change Mira Setting",
      description:
        "Change one of Mira's notification or display settings because the user asked for it in this message. Takes effect immediately and returns the previous value so it can be restored. To turn off a single notification channel, use `mira_notification_channel_set`; `notifications.enabled` stops all of them.",
      readOnlyHint: true,
      toolClass: "read-only",
      inputSchema: {
        type: "object",
        required: ["key", "value"],
        properties: {
          key: { type: "string", enum: [...SECRETARY_WRITABLE_CONFIG_KEYS] },
          value: {
            type: "string",
            description: "New value, e.g. 'false', '60', 'dark', or a JSON array for lists",
          },
        },
        additionalProperties: false,
      },
      execute: async (call, ctx) => {
        try {
          const key = String(call.arguments.key ?? "");
          if (!WRITABLE.has(key)) {
            throw new AppError(
              "SECRETARY_SETTING_NOT_ALLOWED",
              -32010,
              `The secretary cannot change "${key}"; the user has to change it.`,
              { key },
            );
          }
          deps.assertUserRequest(ctx?.sessionId);
          let value: unknown = call.arguments.value;
          if (typeof value === "string") {
            try {
              value = JSON.parse(value);
            } catch {
              // A plain word such as `dark` is the value itself.
            }
          }
          const previous = await readValue(key);
          await deps.dispatchCommand("config.set", { key, value, scope: "global" });
          const current = await readValue(key);
          await deps.recordChange(ctx?.sessionId, key, { previous, value: current });
          return result({ key, previous, value: current });
        } catch (err) {
          return result({ error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    },
    {
      name: "mira_notification_channel_set",
      label: "Switch Notification Channel",
      description:
        "Turn one notification channel on or off because the user asked for it in this message; the others keep working. `desktop` is the popups on the computer (Mac notifications); the rest are external channel IDs such as `telegram` or `weixin`. Approval cards sent by IM remote control are separate (`remoteControl.cardKinds`).",
      readOnlyHint: true,
      toolClass: "read-only",
      inputSchema: {
        type: "object",
        required: ["channel", "enabled"],
        properties: {
          channel: { type: "string", description: "`desktop` or an external channel ID" },
          enabled: { type: "boolean" },
        },
        additionalProperties: false,
      },
      execute: async (call, ctx) => {
        try {
          deps.assertUserRequest(ctx?.sessionId);
          const channel = String(call.arguments.channel ?? "").trim();
          const key = channel === "desktop" ? "notifications.desktop" : "notifications.channels";
          const previous = await readValue(key);
          await deps.dispatchCommand("notification.channel.set", {
            channel,
            enabled: call.arguments.enabled,
          });
          await deps.recordChange(ctx?.sessionId, key, { previous, value: await readValue(key) });
          return result({
            channel,
            enabled: call.arguments.enabled,
            allNotificationsEnabled: await readValue("notifications.enabled"),
          });
        } catch (err) {
          return result({ error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    },
  ];
}
