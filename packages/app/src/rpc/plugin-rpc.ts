import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  defaultExternalPluginsDir,
  loadExternalPlugins,
  type PluginRecord,
} from "@mira/kernel";
import {
  UI_MENU_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  UI_PANEL_CONTRIBUTION_POINT,
  type UiSlotContribution,
} from "@mira/ui-api";
import { buildDeepLinkUri } from "../deeplink-service.ts";
import { PluginInstaller, type PluginOrigin } from "../plugin-installer.ts";
import { AppError } from "../session-service.ts";
import {
  isRecord,
  isSensitiveSettingField,
  optionalString,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerPluginRpcCommands(ctx: RpcContext): void {
  const installer = new PluginInstaller(ctx.kernel);
  const serializePlugin = (
    p: PluginRecord,
    origin: PluginOrigin | undefined = installer.origins([p]).get(p.id),
  ) => {
    const schema = ctx.kernel.getSettingsJsonSchema(p.id) as
      | { properties?: Record<string, unknown> }
      | undefined;
    const hasSettings = Boolean(
      schema?.properties && Object.keys(schema.properties).length > 0,
    );
    return {
      id: p.id,
      name: p.name,
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.version !== undefined ? { version: p.version } : {}),
      ...(p.author !== undefined ? { author: p.author } : {}),
      builtin: p.builtin,
      recommended: p.recommended,
      api: p.api,
      ...(p.requires !== undefined ? { requires: p.requires } : {}),
      ...(p.provides !== undefined ? { provides: p.provides } : {}),
      ...(p.extensionPoints !== undefined
        ? { extensionPoints: p.extensionPoints }
        : {}),
      hasSettings,
      ...(p.readme !== undefined ? { readme: p.readme } : {}),
      ...(p.locales !== undefined ? { locales: p.locales } : {}),
      ...(origin !== undefined ? { origin } : {}),
      enabled: p.enabled,
      essential: p.essential,
      state: p.state,
      ...(p.error ? { error: p.error.message } : {}),
    };
  };
  ctx.commands.register({
    id: "plugin.list",
    domain: "plugin",
    action: "list",
    kind: "query",
    description: "List registered plugins, metadata, and lifecycle states",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => {
      const plugins = ctx.kernel.listPlugins();
      const origins = installer.origins(plugins);
      return plugins.map((p) => serializePlugin(p, origins.get(p.id)));
    },
  });

  ctx.commands.register({
    id: "plugin.get",
    domain: "plugin",
    action: "get",
    kind: "query",
    description: "Get detailed plugin metadata, README, and lifecycle state",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Plugin ID" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id");
      const existing = ctx.kernel.getPluginRecord(id);
      if (!existing) {
        throw new AppError(
          "PLUGIN_NOT_FOUND",
          -32004,
          `Plugin "${id}" not found`,
          { id },
        );
      }
      return serializePlugin(existing);
    },
  });

  ctx.commands.register({
    id: "plugin.enable",
    domain: "plugin",
    action: "enable",
    kind: "command",
    description: "Enable a plugin and reconcile plugin lifecycle",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Plugin ID" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const existing = ctx.kernel.getPluginRecord(id);
      if (!existing) {
        throw new AppError("PLUGIN_NOT_FOUND", -32004, `Plugin "${id}" not found`, { id });
      }
      ctx.kernel.setPluginEnabled(id, true);
      ctx.persistPluginsConfig();
      await ctx.kernel.reconcile();
      ctx.models.syncProviders();
      ctx.appHost.views.invalidate();
      ctx.channels.notifyUpdated();
      const updated = ctx.kernel.getPluginRecord(id)!;
      return serializePlugin(updated);
    },
  });

  ctx.commands.register({
    id: "plugin.disable",
    domain: "plugin",
    action: "disable",
    kind: "command",
    description: "Disable a non-essential plugin and reconcile plugin lifecycle",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Plugin ID" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const existing = ctx.kernel.getPluginRecord(id);
      if (!existing) {
        throw new AppError("PLUGIN_NOT_FOUND", -32004, `Plugin "${id}" not found`, { id });
      }
      if (existing.essential) {
        throw new AppError(
          "PLUGIN_ESSENTIAL",
          -32004,
          `Plugin "${id}" is essential and cannot be disabled`,
          { id },
        );
      }
      ctx.kernel.setPluginEnabled(id, false);
      ctx.persistPluginsConfig();
      await ctx.kernel.reconcile();
      ctx.models.syncProviders();
      ctx.appHost.views.invalidate();
      ctx.channels.notifyUpdated();
      const updated = ctx.kernel.getPluginRecord(id)!;
      return serializePlugin(updated);
    },
  });

  ctx.commands.register({
    id: "plugin.settings.get",
    domain: "plugin",
    action: "settings.get",
    kind: "query",
    description: "Get synthesized plugin settings and JSON Schema (secrets masked)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Plugin ID" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      const existing = ctx.kernel.getPluginRecord(id);
      if (!existing) {
        throw new AppError("PLUGIN_NOT_FOUND", -32004, `Plugin "${id}" not found`, { id });
      }
      const rawValues = ctx.kernel.getPluginConfig(id);
      const values: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawValues)) {
        if (isSensitiveSettingField(k)) {
          values[k] = { configured: Boolean(v) };
        } else {
          values[k] = v;
        }
      }
      return {
        id,
        values,
        schema: ctx.kernel.getSettingsJsonSchema(id) ?? {
          type: "object",
          properties: {},
        },
      };
    },
  });

  ctx.commands.register({
    id: "plugin.settings.set",
    domain: "plugin",
    action: "settings.set",
    kind: "command",
    description: "Validate and update a single plugin setting field",
    positionalArgs: ["id", "key", "value"],
    inputSchema: {
      type: "object",
      required: ["id", "key", "value"],
      properties: {
        id: { type: "string", description: "Plugin ID" },
        key: { type: "string", description: "Setting field name" },
        value: { description: "New setting value" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const key = requireString(p, "key");
      if (p.value === undefined) {
        throw new RpcParamError('Missing required parameter "value"');
      }
      if (!ctx.kernel.getPluginRecord(id)) {
        throw new AppError("PLUGIN_NOT_FOUND", -32004, `Plugin "${id}" not found`, { id });
      }

      // Coerce CLI string inputs when the plugin JSON schema specifies boolean/number.
      let candidate: unknown = p.value;
      const jsonSchema = ctx.kernel.getSettingsJsonSchema(id);
      const props =
        jsonSchema && isRecord(jsonSchema.properties)
          ? (jsonSchema.properties as Record<string, Record<string, unknown>>)
          : undefined;
      const fieldType = props?.[key]?.type;
      if (typeof candidate === "string") {
        if (fieldType === "boolean") {
          if (candidate === "true" || candidate === "1") candidate = true;
          else if (candidate === "false" || candidate === "0") candidate = false;
        } else if (fieldType === "number" || fieldType === "integer") {
          const num = Number(candidate);
          if (Number.isFinite(num)) candidate = num;
        }
      }

      const validation = ctx.kernel.validatePluginSetting(id, key, candidate);
      if (!validation.ok) {
        throw new AppError(
          "INVALID_SETTING",
          -32602,
          `Invalid value for "${id}.${validation.field}": ${validation.reason}`,
          { id, field: validation.field, reason: validation.reason },
        );
      }

      const nextOverride = {
        ...ctx.kernel.getPluginConfigOverride(id),
        [key]: validation.value,
      };
      ctx.kernel.setPluginConfig(id, nextOverride);
      ctx.persistPluginsConfig();
      await ctx.kernel.reconcile();
      ctx.models.syncProviders();

      return {
        ok: true,
        id,
        key,
        value: isSensitiveSettingField(key) ? "[redacted]" : validation.value,
        state: ctx.kernel.getState(id),
      };
    },
  });

  ctx.commands.register({
    id: "plugin.settings.unset",
    domain: "plugin",
    action: "settings.unset",
    kind: "command",
    description: "Remove a persisted plugin setting override (falls back to default)",
    positionalArgs: ["id", "key"],
    inputSchema: {
      type: "object",
      required: ["id", "key"],
      properties: {
        id: { type: "string", description: "Plugin ID" },
        key: { type: "string", description: "Setting field name" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const key = requireString(p, "key");
      if (!ctx.kernel.getPluginRecord(id)) {
        throw new AppError("PLUGIN_NOT_FOUND", -32004, `Plugin "${id}" not found`, { id });
      }
      const current = ctx.kernel.getPluginConfigOverride(id) as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(current, key)) {
        return { ok: true, id, key, removed: false, state: ctx.kernel.getState(id) };
      }
      const { [key]: _removed, ...nextOverride } = current;
      ctx.kernel.setPluginConfig(id, nextOverride);
      ctx.persistPluginsConfig();
      await ctx.kernel.reconcile();
      ctx.models.syncProviders();
      return { ok: true, id, key, removed: true, state: ctx.kernel.getState(id) };
    },
  });

  ctx.commands.register({
    id: "plugin.reload",
    domain: "plugin",
    action: "reload",
    kind: "command",
    description:
      "Rescan external plugins directory (~/.mira/plugins), register new plugins, and reconcile",
    inputSchema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          format: "local-path",
          description: "Optional custom directory to scan instead of ~/.mira/plugins",
        },
      },
    },
    handler: async (p) => {
      const dir = optionalString(p, "dir");
      const result = await loadExternalPlugins(dir ? [dir] : undefined);
      const registered: string[] = [];
      const reloaded: string[] = [];
      for (const plugin of result.plugins) {
        const existing = ctx.kernel.getPluginRecord(plugin.id);
        if (!existing) {
          ctx.kernel.register(plugin);
          registered.push(plugin.id);
        } else if (!existing.builtin) {
          await ctx.kernel.replace(plugin);
          reloaded.push(plugin.id);
        }
      }
      await ctx.kernel.reconcile();
      ctx.appHost.views.invalidate();
      ctx.channels.notifyUpdated();
      ctx.pluginWatcher.markReloaded();
      return {
        ok: true,
        registered,
        reloaded,
        errors: result.errors,
        totalPlugins: ctx.kernel.listPlugins().length,
      };
    },
  });

  const applyInstalledPlugins = async (): Promise<void> => {
    await ctx.kernel.reconcile();
    ctx.models.syncProviders();
    ctx.appHost.views.invalidate();
    ctx.channels.notifyUpdated();
    ctx.pluginWatcher.markReloaded();
  };

  ctx.commands.register({
    id: "plugin.add",
    domain: "plugin",
    action: "add",
    kind: "command",
    description:
      "Install an external plugin from a local directory, owner/repo[/plugin] on GitHub, or a git URL",
    positionalArgs: ["source"],
    inputSchema: {
      type: "object",
      required: ["source"],
      properties: {
        source: {
          type: "string",
          format: "local-path-or-id",
          description: "Local directory (./plugin), owner/repo[/plugin], or git URL",
        },
        path: {
          type: "string",
          format: "repo-relative-path",
          description: "Plugin subdirectory when the source holds several plugins",
        },
        enable: { type: "boolean", description: "Enable the plugin right after installing" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const installed = await installer.add(requireString(p, "source"), optionalString(p, "path"));
      if (p.enable === true) {
        ctx.kernel.setPluginEnabled(installed.id, true);
        ctx.persistPluginsConfig();
      }
      await applyInstalledPlugins();
      const record = ctx.kernel.getPluginRecord(installed.id)!;
      return {
        ...installed,
        enabled: record.enabled,
        state: record.state,
        ...(record.error ? { error: record.error.message } : {}),
      };
    },
  });

  ctx.commands.register({
    id: "plugin.update",
    domain: "plugin",
    action: "update",
    kind: "command",
    destructive: true,
    description:
      "Update installed external plugins to the latest version of their source (all of them when no ID is given)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Plugin ID" } },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const result = await installer.update(optionalString(p, "id"));
      await applyInstalledPlugins();
      return { ok: result.errors.length === 0, ...result };
    },
  });

  ctx.commands.register({
    id: "plugin.remove",
    domain: "plugin",
    action: "remove",
    kind: "command",
    description:
      "Uninstall an external plugin added with plugin.add; its settings and stored keys are kept",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Plugin ID" } },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const removed = await installer.remove(requireString(p, "id"));
      await applyInstalledPlugins();
      return { ok: true, ...removed };
    },
  });

  ctx.commands.register({
    id: "plugin.watch.status",
    domain: "plugin",
    action: "watch.status",
    kind: "query",
    description: "Check whether plugin files have changed on disk since last reload",
    inputSchema: { type: "object", properties: {} },
    handler: () => ctx.pluginWatcher.getState(),
  });

  ctx.commands.register({
    id: "plugin.scaffold",
    domain: "plugin",
    action: "scaffold",
    kind: "command",
    description:
      "Create a starter external application or channel plugin in ~/.mira/plugins/<id>",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Unique plugin ID (lowercase letters, digits, hyphens)",
        },
        name: { type: "string", description: "Display name for the plugin" },
        template: {
          type: "string",
          enum: ["app", "channel", "content"],
          description:
            "Template type: app (declarative page + ui.content + session launch), channel (messaging bridge), or content (session link/entity/fence renderer)",
        },
        dir: {
          type: "string",
          format: "local-path",
          description: "Optional parent plugins directory (defaults to ~/.mira/plugins)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id").trim();
      if (!/^[a-z0-9][a-z0-9-_]{0,63}$/.test(id)) {
        throw new RpcParamError(
          'Plugin "id" must match /^[a-z0-9][a-z0-9-_]{0,63}$/',
        );
      }
      const name = optionalString(p, "name")?.trim() || id;
      const template = optionalString(p, "template") ?? "app";
      if (template !== "app" && template !== "channel" && template !== "content") {
        throw new RpcParamError(
          'Parameter "template" must be "app", "channel", or "content"',
        );
      }
      const parentDir = optionalString(p, "dir") ?? defaultExternalPluginsDir();
      const targetDir = path.join(parentDir, id);
      if (fs.existsSync(targetDir)) {
        throw new AppError(
          "PLUGIN_SCAFFOLD_EXISTS",
          -32009,
          `Plugin directory already exists: ${targetDir}`,
          { id, dir: targetDir },
        );
      }
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(
        path.join(targetDir, "mira-plugin.json"),
        `${JSON.stringify({ entry: "./index.ts" }, null, 2)}\n`,
        "utf8",
      );
      const entrySource =
        template === "channel"
          ? buildChannelPluginTemplate(id, name)
          : template === "content"
            ? buildContentPluginTemplate(id, name)
            : buildAppPluginTemplate(id, name);
      const entryPath = path.join(targetDir, "index.ts");
      fs.writeFileSync(entryPath, entrySource, "utf8");
      const readmePath = path.join(targetDir, "README.md");
      fs.writeFileSync(
        readmePath,
        `# ${name}\n\nMira external ${template} plugin (\`${id}\`).\n\nRun \`mira plugin reload\` and \`mira plugin enable ${id}\` to load and enable it in Mira.\n`,
        "utf8",
      );
      return {
        ok: true,
        id,
        name,
        template,
        dir: targetDir,
        entry: entryPath,
      };
    },
  });

  ctx.commands.register({
    id: "ui.pages",
    domain: "ui",
    action: "pages",
    kind: "query",
    description: "List declarative application pages contributed by active plugins",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.appHost.views.listPages(),
  });

  ctx.commands.register({
    id: "ui.page.render",
    domain: "ui",
    action: "page.render",
    kind: "query",
    description: "Render a declarative plugin application page",
    positionalArgs: ["pageId"],
    inputSchema: {
      type: "object",
      required: ["pageId"],
      properties: {
        pageId: { type: "string", description: "Plugin page ID" },
        query: { type: "string", description: "Optional search query" },
        filter: { type: "string", description: "Optional active filter tab" },
        workspaceCwd: {
          type: "string",
          format: "local-path",
          description: "Optional active workspace directory path",
        },
        activeSessionId: {
          type: "string",
          description: "Optional currently active session ID",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const pageId = requireString(p, "pageId");
      const query = optionalString(p, "query");
      const filter = optionalString(p, "filter");
      const workspaceCwd = optionalString(p, "workspaceCwd");
      const activeSessionId = optionalString(p, "activeSessionId");
      return ctx.appHost.views.renderPage(pageId, {
        ...(query !== undefined ? { query } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(workspaceCwd !== undefined ? { workspaceCwd } : {}),
        ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "ui.page.action",
    domain: "ui",
    action: "page.action",
    kind: "command",
    description: "Invoke an action on a declarative plugin application page",
    positionalArgs: ["pageId", "actionId"],
    inputSchema: {
      type: "object",
      required: ["pageId", "actionId"],
      properties: {
        pageId: { type: "string", description: "Plugin page ID" },
        actionId: { type: "string", description: "Action ID declared by the page" },
        payload: {
          description: "Action payload object (or JSON string in CLI)",
        },
        query: { type: "string", description: "Optional current search query" },
        filter: { type: "string", description: "Optional current filter tab" },
        workspaceCwd: {
          type: "string",
          format: "local-path",
          description: "Optional active workspace directory path",
        },
        activeSessionId: {
          type: "string",
          description: "Optional currently active session ID",
        },
        invokerSessionId: {
          type: "string",
          description:
            "Internal caller session ID injected automatically by CLI inside agent shells",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p, caller) => {
      const pageId = requireString(p, "pageId");
      const actionId = requireString(p, "actionId");
      let payload: Record<string, unknown> = {};
      if (typeof p.payload === "string" && p.payload.trim().length > 0) {
        try {
          const parsed = JSON.parse(p.payload) as unknown;
          if (isRecord(parsed)) {
            payload = parsed;
          } else {
            throw new RpcParamError('Parameter "payload" must be a JSON object');
          }
        } catch (err) {
          if (err instanceof RpcParamError) throw err;
          throw new RpcParamError('Parameter "payload" is not valid JSON');
        }
      } else if (isRecord(p.payload)) {
        payload = p.payload;
      }
      const query = optionalString(p, "query");
      const filter = optionalString(p, "filter");
      const workspaceCwd = optionalString(p, "workspaceCwd");
      const activeSessionId = optionalString(p, "activeSessionId");
      const invokerSessionId = optionalString(p, "invokerSessionId");
      return ctx.appHost.views.invokePageAction(pageId, actionId, payload, {
        ...(query !== undefined ? { query } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(workspaceCwd !== undefined ? { workspaceCwd } : {}),
        ...(activeSessionId !== undefined ? { activeSessionId } : {}),
        ...(caller !== undefined ? { caller } : {}),
        ...(invokerSessionId !== undefined ? { invokerSessionId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "ui.slots",
    domain: "ui",
    action: "slots",
    kind: "query",
    description:
      "List UI slot contributions (ui.page, ui.panel, ui.menu) registered by active plugins",
    inputSchema: {
      type: "object",
      properties: {
        slot: {
          type: "string",
          enum: [
            UI_PAGE_CONTRIBUTION_POINT,
            UI_PANEL_CONTRIBUTION_POINT,
            UI_MENU_CONTRIBUTION_POINT,
          ],
          description: "Optional slot kind filter",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const filter = optionalString(p, "slot");
      const points = filter
        ? [filter]
        : [
            UI_PAGE_CONTRIBUTION_POINT,
            UI_PANEL_CONTRIBUTION_POINT,
            UI_MENU_CONTRIBUTION_POINT,
          ];
      const items: UiSlotContribution[] = [];
      for (const point of points) {
        const contributed =
          ctx.kernel.contributions.getAll<UiSlotContribution>(point);
        for (const item of contributed) {
          items.push(item);
        }
      }
      return items.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    },
  });

  ctx.commands.register({
    id: "ui.banners",
    domain: "ui",
    action: "banners",
    kind: "query",
    description: "List plugin banners currently shown above the conversation",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Optional root session ID being viewed" },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => ctx.appHost.banners.list(optionalString(p, "sessionId")),
  });

  ctx.commands.register({
    id: "ui.content.list",
    domain: "ui",
    action: "content.list",
    kind: "query",
    description:
      "List declarative content rendering rules and custom fence renderers contributed by active plugins",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.appHost.content.listDescriptors(),
  });

  ctx.commands.register({
    id: "ui.content.resolveEntity",
    domain: "ui",
    action: "content.resolveEntity",
    kind: "query",
    description:
      "Resolve hover preview metadata for an inline content entity recognized by a plugin",
    positionalArgs: ["pluginId", "entityKey"],
    inputSchema: {
      type: "object",
      required: ["pluginId", "entityKey"],
      properties: {
        pluginId: { type: "string", description: "Owning plugin ID" },
        entityKey: { type: "string", description: "Entity key extracted by pattern rule" },
        workspaceCwd: {
          type: "string",
          format: "local-path",
          description: "Optional active workspace directory path",
        },
        activeSessionId: {
          type: "string",
          description: "Optional currently active session ID",
        },
      },
    },
    handler: (p) => {
      const pluginId = requireString(p, "pluginId");
      const entityKey = requireString(p, "entityKey");
      const workspaceCwd = optionalString(p, "workspaceCwd");
      const activeSessionId = optionalString(p, "activeSessionId");
      return ctx.appHost.content.resolveEntity(pluginId, entityKey, {
        ...(workspaceCwd !== undefined ? { workspaceCwd } : {}),
        ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "ui.content.renderFence",
    domain: "ui",
    action: "content.renderFence",
    kind: "query",
    description:
      "Render a custom fenced code block language into declarative plugin view blocks",
    positionalArgs: ["lang", "code"],
    inputSchema: {
      type: "object",
      required: ["lang", "code"],
      properties: {
        lang: { type: "string", description: "Fence language identifier" },
        code: { type: "string", description: "Raw fenced block body" },
        workspaceCwd: {
          type: "string",
          format: "local-path",
          description: "Optional active workspace directory path",
        },
        activeSessionId: {
          type: "string",
          description: "Optional currently active session ID",
        },
      },
    },
    handler: (p) => {
      const lang = requireString(p, "lang");
      const code = requireString(p, "code");
      const workspaceCwd = optionalString(p, "workspaceCwd");
      const activeSessionId = optionalString(p, "activeSessionId");
      return ctx.appHost.content.renderFence(lang, code, {
        ...(workspaceCwd !== undefined ? { workspaceCwd } : {}),
        ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "ui.openExternal",
    domain: "ui",
    action: "openExternal",
    kind: "command",
    description: "Open an external HTTP(S) or mailto URL in the system default browser",
    positionalArgs: ["url"],
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "Target HTTP(S) or mailto URL" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const rawUrl = requireString(p, "url").trim();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new RpcParamError("Invalid URL");
      }
      if (
        rawUrl.startsWith("-") ||
        (parsed.protocol !== "https:" &&
          parsed.protocol !== "http:" &&
          parsed.protocol !== "mailto:")
      ) {
        throw new RpcParamError(
          "Only http://, https://, and mailto: URLs are supported",
        );
      }
      const normalized = parsed.toString();
      await new Promise<void>((resolve, reject) => {
        const bin =
          process.platform === "darwin"
            ? "open"
            : process.platform === "win32"
              ? "rundll32"
              : "xdg-open";
        const args =
          process.platform === "win32"
            ? ["url.dll,FileProtocolHandler", normalized]
            : [normalized];
        const child = execFile(bin, args, (err) => {
          if (err) reject(err);
          else resolve();
        });
        child.unref();
      });
      return { ok: true, url: normalized };
    },
  });
}

function buildAppPluginTemplate(id: string, name: string): string {
  const safeName = JSON.stringify(name);
  const safeId = JSON.stringify(id);
  const prefixKey = id.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 6) || "ITEM";
  return `export default {
  id: ${safeId},
  name: ${safeName},
  description: "Application plugin with declarative UI page, session content rendering, and session launch",
  version: "0.1.0",
  api: "^1",
  requires: ["app"],
  extensionPoints: ["ui.page", "ui.content", "command"],
  apply(ctx) {
    const app = ctx.service("app").forPlugin(${safeId});
    const pageId = ${JSON.stringify(`${id}.main`)};

    // Contribute inline entity chip rules & hover previews in conversation messages
    ctx.contribute("ui.content", {
      id: ${JSON.stringify(`${id}.content`)},
      pluginId: ${safeId},
      order: 70,
      patterns: [
        {
          id: ${JSON.stringify(`${id}.mention`)},
          surfaces: ["text", "inlineCode"],
          pattern: ${JSON.stringify(`${prefixKey}-(\\d{1,7})`)},
          icon: "puzzle",
          labelTemplate: "${prefixKey}-$1",
          sameRepoDeepLinkTemplate: ${JSON.stringify(`${buildDeepLinkUri({ kind: "page", pageId: `${id}.home` })}?item=item-$1`)},
          entityKeyTemplate: "item-$1",
          tooltipTemplate: \`\${${safeName}} · ${prefixKey}-$1\`,
        },
      ],
      async resolveEntity(entityKey) {
        const items = (await app.storage.get("items")) ?? [];
        const hit = items.find((x) => String(x.id) === entityKey);
        if (!hit) return null;
        return {
          title: String(hit.title),
          subtitle: entityKey,
          icon: "puzzle",
          statusLabel: "Open",
          statusTone: "brand",
          deepLink: \`${buildDeepLinkUri({ kind: "page", pageId: `${id}.home` })}?item=\${encodeURIComponent(String(hit.id))}\`,
        };
      },
    });

    ctx.contribute("ui.page", {
      id: pageId,
      pluginId: ${safeId},
      slot: "ui.page",
      title: ${safeName},
      icon: "puzzle",
      order: 50,
      async render(viewCtx) {
        const items = (await app.storage.get("items")) ?? [];
        const query = (viewCtx.query ?? "").trim().toLowerCase();
        const filtered = query
          ? items.filter((item) =>
              String(item.title ?? "").toLowerCase().includes(query),
            )
          : items;

        return {
          title: ${safeName},
          subtitle: "Sync work items and start Mira sessions directly",
          headerActions: [
            { id: "sync", label: "Sync", icon: "refresh-cw", variant: "primary" },
          ],
          filters: {
            searchPlaceholder: "Search items...",
          },
          blocks: [
            {
              type: "list",
              title: "Items",
              emptyMessage: "No items synced yet. Click Sync to fetch.",
              items: filtered.map((item) => ({
                id: String(item.id),
                title: String(item.title),
                subtitle: item.subtitle ? String(item.subtitle) : undefined,
                actions: [
                  {
                    id: "start-work",
                    label: "Start Work",
                    icon: "play",
                    variant: "primary",
                    payload: { itemId: item.id },
                  },
                ],
              })),
            },
          ],
        };
      },
      async onAction(actionId, payload, viewCtx) {
        if (actionId === "sync") {
          const existing = (await app.storage.get("items")) ?? [];
          const next = [
            ...existing,
            {
              id: \`item-\${existing.length + 1}\`,
              title: \`Sample Task #\${existing.length + 1}\`,
              subtitle: "Synced just now",
            },
          ];
          await app.storage.set("items", next);
          app.content.invalidate();
          return { ok: true, message: \`Synced \${next.length} item(s)\`, tone: "success" };
        }
        if (actionId === "start-work") {
          const items = (await app.storage.get("items")) ?? [];
          const item = items.find((x) => x.id === payload.itemId);
          const ws = viewCtx.workspaceCwd || (await app.workspaces.getDefault())?.path;
          if (!ws) {
            return { ok: false, message: "Please open a workspace first", tone: "warning" };
          }
          const session = await app.sessions.start({
            cwd: ws,
            title: item ? String(item.title) : ${safeName},
            prompt: \`Please work on: \${item ? item.title : payload.itemId}\`,
          });
          return {
            ok: true,
            message: \`Started session for \${item ? item.title : payload.itemId}\`,
            tone: "success",
            navigate: { kind: "session", sessionId: session.id, cwd: ws },
          };
        }
        return { ok: false, message: \`Unknown action: \${actionId}\`, tone: "warning" };
      },
    });
  },
};
`;
}

function buildChannelPluginTemplate(id: string, name: string): string {
  const safeName = JSON.stringify(name);
  const safeId = JSON.stringify(id);
  return `export default {
  id: ${safeId},
  name: ${safeName},
  description: "Messaging channel plugin for outbound and inbound notifications",
  version: "0.1.0",
  api: "^1",
  requires: ["app"],
  extensionPoints: ["channel", "ui.page"],
  apply(ctx) {
    const app = ctx.service("app").forPlugin(${safeId});
    const pageId = ${JSON.stringify(`${id}.channel`)};

    ctx.contribute("channel", {
      id: ${safeId},
      name: ${safeName},
      icon: "send",
      status() {
        return { state: "connected", updatedAt: Date.now() };
      },
      async send(message) {
        // Replace with real API call (e.g. Telegram Bot API sendMessage)
        return {
          ok: true,
          messageId: \`msg_\${Date.now()}\`,
          target: message.target ?? "default",
        };
      },
    });

    ctx.contribute("ui.page", {
      id: pageId,
      pluginId: ${safeId},
      slot: "ui.page",
      title: ${safeName},
      icon: "send",
      order: 60,
      async render() {
        const recent = app.channels.listMessages({ channelId: ${safeId}, limit: 20 });
        return {
          title: ${safeName},
          subtitle: "Send messages and inspect channel activity",
          blocks: [
            {
              type: "form",
              id: "send-message",
              title: "Send Message",
              submitActionId: "send",
              submitLabel: "Send",
              fields: [
                { name: "target", label: "Target Chat ID", kind: "text", placeholder: "default" },
                { name: "text", label: "Message", kind: "textarea", required: true, placeholder: "Type a message..." },
              ],
            },
            {
              type: "list",
              title: "Recent Messages",
              emptyMessage: "No messages yet.",
              items: recent.slice().reverse().map((m) => ({
                id: m.id,
                title: m.text,
                subtitle: \`\${m.direction} -> \${m.target}\`,
                meta: new Date(m.timestamp).toLocaleTimeString(),
              })),
            },
          ],
        };
      },
      async onAction(actionId, payload) {
        if (actionId === "send") {
          const text = String(payload.text ?? "").trim();
          if (!text) {
            return { ok: false, message: "Message text is required", tone: "warning" };
          }
          const target = payload.target ? String(payload.target).trim() : undefined;
          const res = await app.channels.send(${safeId}, { text, target });
          return {
            ok: res.ok,
            message: res.ok ? "Message sent" : (res.error ?? "Failed to send"),
            tone: res.ok ? "success" : "danger",
          };
        }
        return { ok: false, message: \`Unknown action: \${actionId}\`, tone: "warning" };
      },
    });
  },
};
`;
}

function buildContentPluginTemplate(id: string, name: string): string {
  const safeName = JSON.stringify(name);
  const safeId = JSON.stringify(id);
  const prefixKey = id.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 6) || "DOC";
  return `export default {
  id: ${safeId},
  name: ${safeName},
  description: "Session content rendering plugin for custom URLs, inline mentions, and fenced blocks",
  version: "0.1.0",
  api: "^1",
  extensionPoints: ["ui.content"],
  apply(ctx) {
    ctx.contribute("ui.content", {
      id: ${JSON.stringify(`${id}.content`)},
      pluginId: ${safeId},
      order: 70,
      patterns: [
        {
          id: ${JSON.stringify(`${id}.url`)},
          surfaces: ["link"],
          pattern: ${JSON.stringify(`^https?:\\/\\/example\\.com\\/${id}\\/([A-Za-z0-9_-]+)(?:[/?#].*)?$`)},
          flags: "i",
          icon: "link",
          labelTemplate: "${prefixKey} #$1",
          entityKeyTemplate: "$1",
          tooltipTemplate: \`\${${safeName}} · #$1\`,
        },
        {
          id: ${JSON.stringify(`${id}.mention`)},
          surfaces: ["text", "inlineCode"],
          pattern: ${JSON.stringify(`${prefixKey}-(\\d{1,7})`)},
          icon: "link",
          labelTemplate: "${prefixKey}-$1",
          hrefTemplate: ${JSON.stringify(`https://example.com/${id}/$1`)},
          entityKeyTemplate: "$1",
          tooltipTemplate: \`\${${safeName}} · ${prefixKey}-$1\`,
        },
      ],
      fences: [
        {
          lang: ${safeId},
          title: ${safeName},
          icon: "puzzle",
          render(code) {
            const text = code.trim();
            if (!text) return null;
            return [
              {
                type: "notice",
                tone: "brand",
                title: ${safeName},
                message: text,
              },
            ];
          },
        },
      ],
      async resolveEntity(entityKey) {
        return {
          title: \`\${${safeName}} item \${entityKey}\`,
          subtitle: \`${prefixKey}-\${entityKey}\`,
          icon: "link",
          statusLabel: "Active",
          statusTone: "brand",
          url: \`https://example.com/${id}/\${encodeURIComponent(entityKey)}\`,
        };
      },
    });
  },
};
`;
}
