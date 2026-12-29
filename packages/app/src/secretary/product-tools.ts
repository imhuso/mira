import type { RuntimeSessionTool, RuntimeSessionToolResult } from "@mira/runtime-api";
import type { CommandMetadata } from "@mira/ui-api";
import { configKeySetCommand, listConfigKeyMetadata } from "../config/config-schema.ts";
import { AppError } from "../errors.ts";
import { redactSecrets } from "./sanitize.ts";

export const SECRETARY_PRODUCT_TOOL_NAMES = [
  "mira_help",
  "mira_setting_set",
  "mira_notification_channel_set",
  "mira_run",
] as const;

interface RunnableCommand {
  /** Arguments the secretary may pass; anything else is refused. */
  readonly args: readonly string[];
  /** Status lookups are allowed in any turn; everything else needs a direct user request. */
  readonly readOnly?: true;
  /** Argument naming a session or project that must be visible to the secretary. */
  readonly session?: string;
  readonly project?: string;
}

/**
 * Commands the secretary may run besides its own tools: status lookups and changes the user can
 * undo. Deleting, enabling automations, permissions, plugins, secrets and installing updates stay
 * with the user.
 */
export const SECRETARY_RUNNABLE_COMMANDS: Readonly<Record<string, RunnableCommand>> = {
  "notification.channels": { args: [], readOnly: true },
  "automation.status": { args: [], readOnly: true },
  "automation.budget": { args: [], readOnly: true },
  "model.health.list": { args: [], readOnly: true },
  "privacy.status": { args: [], readOnly: true },
  "storage.overview": { args: [], readOnly: true },
  "unattended.status": { args: [], readOnly: true },
  "update.status": { args: [], readOnly: true },
  "update.check": { args: [] },
  "update.autoCheck": { args: ["enabled"] },
  "attention.dismiss": { args: ["id"] },
  "attention.dismissMany": { args: ["kind", "ids"] },
  "attention.restore": { args: ["ids"] },
  "session.update": { args: ["sessionId", "title", "pinned"], session: "sessionId" },
  "session.archive": { args: ["sessionId"], session: "sessionId" },
  "session.unarchive": { args: ["sessionId"], session: "sessionId" },
  "workspace.pin": { args: ["target", "pinned"], project: "target" },
  "workspace.rename": { args: ["target", "name"], project: "target" },
  "automation.pauseAll": { args: [] },
  "automation.resumeAll": { args: [] },
  "autopilot.set-batch-size": { args: ["cwd", "batchSize"], project: "cwd" },
  "autopilot.set-target": { args: ["cwd", "target", "all"], project: "cwd" },
};

const MAX_RUN_OUTPUT_CHARS = 8000;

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
/** Settings changed through another tool rather than written directly. */
const CHANGE_WITH: ReadonlyMap<string, string> = new Map([
  ["notifications.desktop", "mira_notification_channel_set"],
  ["notifications.channels", "mira_notification_channel_set"],
  ["updates.autoCheck", "mira_run update.autoCheck"],
]);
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
  /** Throws unless `quote` comes from the user message that started this untainted turn. */
  readonly assertUserRequest: (sessionId: string | undefined, quote: unknown) => void;
  readonly recordChange: (
    sessionId: string | undefined,
    key: string,
    detail: { readonly previous: unknown; readonly value: unknown; readonly restoreAt?: number },
  ) => Promise<void>;
  /** Throws unless the secretary may see this session. */
  readonly assertSessionVisible: (sessionId: string) => Promise<void>;
  /** Path of a project the secretary may see; throws otherwise. */
  readonly resolveProjectPath: (ref: string) => Promise<string>;
  readonly recordRun: (
    sessionId: string | undefined,
    command: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<void>;
  /**
   * Replaces the pending restore for the same target. With `afterMinutes`, schedules `restore`
   * (or the value an earlier pending restore was going to bring back) and returns when it runs.
   */
  readonly scheduleRestore: (
    restore: SettingRestore,
    afterMinutes: number | undefined,
  ) => Promise<number | undefined>;
}

/** Command that puts a setting back; `target` names the argument that identifies the setting. */
export interface SettingRestore {
  readonly command: "config.set" | "notification.channel.set";
  readonly target: "key" | "channel";
  readonly args: Readonly<Record<string, unknown>>;
}

const MAX_RESTORE_MINUTES = 30 * 24 * 60;

const USER_REQUEST_PROPERTY = {
  type: "string",
  description:
    "The user's exact words in this message that ask for this change, or that accept a change you offered. A question about how something works, or whether it is on, is not a request: answer it and offer the change instead. Leave out changes the user did not mention.",
} as const;

const RESTORE_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: MAX_RESTORE_MINUTES,
  description:
    "For a temporary change: minutes until Mira puts the previous value back by itself. Omit for a lasting change.",
} as const;

function parseRestoreMinutes(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const minutes = Number(raw);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_RESTORE_MINUTES) {
    throw new Error(`restoreAfterMinutes must be a whole number from 1 to ${MAX_RESTORE_MINUTES}`);
  }
  return minutes;
}

function restoreInfo(restoreAt: number | undefined): Record<string, unknown> {
  return restoreAt === undefined ? {} : { restoresAt: new Date(restoreAt).toString() };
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

/** Full command line, so the model copies it instead of composing one. */
function commandUsage(command: CommandMetadata): string {
  const positional = command.positionalArgs ?? [];
  const properties = (command.inputSchema.properties ?? {}) as Record<string, { type?: unknown }>;
  const required = new Set((command.inputSchema.required as readonly string[] | undefined) ?? []);
  const options = Object.entries(properties)
    .filter(([name]) => !positional.includes(name))
    .map(([name, property]) => {
      const option = `--${name} <${String(property.type ?? "value")}>`;
      return required.has(name) ? option : `[${option}]`;
    });
  return [
    "mira",
    command.domain,
    command.action.replaceAll(".", " "),
    ...positional.map((name) => (required.has(name) ? `<${name}>` : `[${name}]`)),
    ...options,
  ].join(" ");
}

export function buildSecretaryProductTools(deps: SecretaryProductDeps): RuntimeSessionTool[] {
  const readValue = async (key: string): Promise<unknown> => {
    const command = key.startsWith("memory.") ? "config.explain" : "config.get";
    const res = (await deps.dispatchCommand(command, { key })) as { value?: unknown };
    return res.value ?? null;
  };

  /** Current value for the model; privacy word lists stay out and embedded secrets are masked. */
  const describeValue = async (key: string): Promise<Record<string, unknown>> => {
    let value: unknown;
    try {
      value = await readValue(key);
    } catch {
      // One unreadable setting must not fail the whole lookup.
      return { currentValue: "unavailable" };
    }
    if (value === null || typeof value === "boolean" || typeof value === "number") {
      return { currentValue: value };
    }
    if (key.startsWith("privacy.")) return {};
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
                : CHANGE_WITH.has(meta.key)
                  ? { youCanChange: true, changeWith: CHANGE_WITH.get(meta.key) }
                : { youCanChange: false, userCommand: configKeySetCommand(meta) }),
              ...(await describeValue(meta.key)),
            })),
          ),
          commands: foundCommands.slice(0, MAX_COMMANDS).map((command) => ({
            usage: commandUsage(command),
            description: command.description,
            ...(Object.hasOwn(SECRETARY_RUNNABLE_COMMANDS, command.id)
              ? {
                  runWith: "mira_run",
                  id: command.id,
                  parameters: SECRETARY_RUNNABLE_COMMANDS[command.id]!.args,
                }
              : {}),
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
        required: ["key", "value", "userRequest"],
        properties: {
          key: { type: "string", enum: [...SECRETARY_WRITABLE_CONFIG_KEYS] },
          value: {
            type: "string",
            description: "New value, e.g. 'false', '60', 'dark', or a JSON array for lists",
          },
          userRequest: USER_REQUEST_PROPERTY,
          restoreAfterMinutes: RESTORE_PROPERTY,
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
          deps.assertUserRequest(ctx?.sessionId, call.arguments.userRequest);
          const restoreAfter = parseRestoreMinutes(call.arguments.restoreAfterMinutes);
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
          const restoreAt = await deps.scheduleRestore(
            {
              command: "config.set",
              target: "key",
              args: { key, value: previous, scope: "global" },
            },
            restoreAfter,
          );
          await deps.recordChange(ctx?.sessionId, key, { previous, value: current, restoreAt });
          return result({ key, previous, value: current, ...restoreInfo(restoreAt) });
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
        required: ["channel", "enabled", "userRequest"],
        properties: {
          channel: { type: "string", description: "`desktop` or an external channel ID" },
          enabled: { type: "boolean" },
          userRequest: USER_REQUEST_PROPERTY,
          restoreAfterMinutes: RESTORE_PROPERTY,
        },
        additionalProperties: false,
      },
      execute: async (call, ctx) => {
        try {
          deps.assertUserRequest(ctx?.sessionId, call.arguments.userRequest);
          const restoreAfter = parseRestoreMinutes(call.arguments.restoreAfterMinutes);
          const channel = String(call.arguments.channel ?? "").trim();
          const key = channel === "desktop" ? "notifications.desktop" : "notifications.channels";
          const previous = await readValue(key);
          await deps.dispatchCommand("notification.channel.set", {
            channel,
            enabled: call.arguments.enabled,
          });
          const wasEnabled = Array.isArray(previous) ? previous.includes(channel) : previous === true;
          const restoreAt = await deps.scheduleRestore(
            {
              command: "notification.channel.set",
              target: "channel",
              args: { channel, enabled: wasEnabled },
            },
            restoreAfter,
          );
          await deps.recordChange(ctx?.sessionId, key, {
            previous,
            value: await readValue(key),
            restoreAt,
          });
          return result({
            channel,
            enabled: call.arguments.enabled,
            ...restoreInfo(restoreAt),
            allNotificationsEnabled: await readValue("notifications.enabled"),
          });
        } catch (err) {
          return result({ error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    },
    {
      name: "mira_run",
      label: "Run Mira Command",
      description:
        "Run a status lookup or a reversible Mira command: rename, pin, archive or restore a session; pin or rename a project; dismiss or restore attention items; pause or resume all automations; change how many issues a running autopilot handles; check for updates. Changes need a direct user request in this message. Look up arguments with `mira_help`, and say how to undo the change.",
      readOnlyHint: true,
      toolClass: "read-only",
      inputSchema: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", enum: Object.keys(SECRETARY_RUNNABLE_COMMANDS) },
          args: {
            type: "object",
            description: `Arguments by name. ${Object.entries(SECRETARY_RUNNABLE_COMMANDS)
              .filter(([, spec]) => spec.args.length > 0)
              .map(([id, spec]) => `${id}: ${spec.args.join(", ")}`)
              .join("; ")}`,
          },
          userRequest: {
            ...USER_REQUEST_PROPERTY,
            description: `Required for changes, not for status lookups. ${USER_REQUEST_PROPERTY.description}`,
          },
        },
        additionalProperties: false,
      },
      execute: async (call, ctx) => {
        try {
          const command = String(call.arguments.command ?? "");
          const spec = Object.hasOwn(SECRETARY_RUNNABLE_COMMANDS, command)
            ? SECRETARY_RUNNABLE_COMMANDS[command]
            : undefined;
          const args = { ...((call.arguments.args ?? {}) as Record<string, unknown>) };
          const refused = Object.keys(args).filter((name) => !spec?.args.includes(name));
          if (!spec || refused.length > 0) {
            throw new AppError(
              "SECRETARY_SETTING_NOT_ALLOWED",
              -32010,
              spec
                ? `The secretary cannot pass ${refused.join(", ")} to "${command}"; it accepts: ${spec.args.join(", ") || "no arguments"}.`
                : `The secretary cannot run "${command}"; the user has to run it.`,
              { command },
            );
          }
          if (!spec.readOnly) deps.assertUserRequest(ctx?.sessionId, call.arguments.userRequest);
          if (spec.session) await deps.assertSessionVisible(String(args[spec.session] ?? ""));
          if (spec.project) {
            args[spec.project] = await deps.resolveProjectPath(String(args[spec.project] ?? ""));
          }
          const output = await deps.dispatchCommand(command, args);
          if (!spec.readOnly) await deps.recordRun(ctx?.sessionId, command, args);
          const text = redactSecrets(JSON.stringify(output ?? null));
          const meta = deps.listCommands().find((item) => item.id === command);
          return result({
            command,
            ...(meta ? { usage: commandUsage(meta) } : {}),
            output: text.slice(0, MAX_RUN_OUTPUT_CHARS),
            ...(text.length > MAX_RUN_OUTPUT_CHARS ? { truncated: true } : {}),
          });
        } catch (err) {
          return result({ error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    },
  ];
}
