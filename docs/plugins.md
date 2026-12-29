# Plugins

**English** | [简体中文](plugins.zh-CN.md)

Built-in plugins ship with Mira. External plugins are installed by you into `~/.mira/plugins/` and run only while enabled. Optional plugins are in [imhuso/mira-plugins](https://github.com/imhuso/mira-plugins).

**Trust:** an external plugin runs inside Mira with your user permissions. There is no sandbox. Install only plugins you trust.

## Install, update and remove

In the desktop app, open **Settings → Plugins → Install plugin**. Choose an official optional plugin, or enter a GitHub address, a git URL or a local folder (starting with `/` or `~`). The plugin is enabled right after installing unless you turn off **Enable right after installing**. Update or uninstall a plugin from its detail page.

From the command line:

```bash
mira plugin add imhuso/mira-plugins/<name> --enable   # owner/repo/plugin on GitHub
mira plugin add <git-url> --path my-plugin            # another git repository
mira plugin add ./my-plugin --enable                  # a local folder
mira plugin update [id]                               # one plugin, or all
mira plugin remove <id>                               # keeps settings and secrets
```

Updating a plugin installed from git discards local changes to its checkout. If the new version fails to load, Mira returns to the previous one. A local folder is used in place: run `mira plugin update <id>` after you change it. Remote devices can manage plugins only with the `full` [scope](remote.md#command-scopes).

## Write a plugin

Create a starter in `~/.mira/plugins/<id>`, then load and enable it:

```bash
mira plugin scaffold my-plugin --name "My Plugin" --template app   # or channel, content
mira plugin reload
mira plugin enable my-plugin
```

### Entry file

Mira looks for the entry in this order: `entry` in `mira-plugin.json`, `mira.entry` or `main` in `package.json`, then `index.ts`, `index.js` or `index.mjs`. The entry's default export (or `plugin` export) is the manifest:

```ts
export default {
  id: "my-plugin",          // required, unique
  api: "^1",                // required, host API range
  name: "My Plugin",
  description: "What it does",
  version: "0.1.0",
  author: "You",
  requires: ["app"],        // services the plugin needs
  provides: [],             // services it offers
  extensionPoints: ["ui.page"],
  apply(ctx) {
    // register contributions and services here
  },
};
```

Optional fields also include `readme` and `settings` (a Zod schema, from which Mira builds the settings form). `readme` is a string or `{ zh, en }`, and one language is enough. With only one, Mira shows it as is; with both, it follows the interface language.

### Bundling

A plugin installed from git gets no install or build step. Commit a single bundled ESM file that includes every dependency, and point the entry at it. The `@mira/*` contract packages are not published to npm, so bundle them too.

```bash
bun build src/index.ts --target=bun --outfile dist/index.js
```

### Context

| Method | Use |
| --- | --- |
| `ctx.provide(name, impl)` | Offer a service |
| `ctx.service(name)`, `ctx.tryService(name)` | Get a service; `service` throws if it is missing |
| `ctx.contribute(point, item)` | Add to an extension point |
| `ctx.contributions(point)`, `ctx.onContributionsChange(fn)` | Read and watch contributions |
| `ctx.on(event, fn)`, `ctx.emit(event, payload)` | Subscribe to and publish events |
| `ctx.config`, `ctx.onConfig(fn)` | Read and watch settings; invalid values fall back to defaults |
| `ctx.onDispose(fn)` | Clean up when the plugin stops |

Everything you register is removed when the plugin stops or fails. Plugins do not import each other; they cooperate through services.

### Extension points

| Point | Adds |
| --- | --- |
| `runtime` | An agent runtime |
| `model.provider`, `model.provider.refreshHook` | Model services, and an update step before one is refreshed |
| `memory.provider` | A long-term memory backend |
| `issue.provider` | An issue source for the issue board |
| `tool` | Tools for agents |
| `command` | Commands for the `mira` CLI and the command palette. Set `destructive: true` when the effect is hard to undo, or when the command lowers protection or widens access, and the palette asks before running it |
| `hook` | Checks around sessions and tool calls; hooks time out after 250 ms and fail open by default |
| `role` | An agent role |
| `skill.source`, `context.source`, `mcp.source` | Skills, project instructions and MCP servers |
| `automation.source` | A source of items for automations |
| `change.check` | An extra check in the change risk gate |
| `privacy.detector` | A detector for outgoing sensitive data |
| `storage.area` | A storage usage and safe cleanup area (reports size, preview items/kept reasons, and cleanup via guarded `StorageFs`) |
| `channel` | A messaging channel |
| `secretary` | Turns on the secretary |
| `ui.page`, `ui.status`, `ui.composer.top`, `ui.content` | A declarative page, a status item, a banner above the session, and rendering of chat content |
| `composer.completion` | Suggestions for the rest of what is being typed in the message box |
| `deeplink.handler` | `mira://plugin/<id>/...` links |

The types are in `packages/*-api`.

### Application services

Add `"app"` to `requires`, then call `ctx.service("app").forPlugin(id)` to reach sessions, workspaces, storage, keychain secrets, scheduled jobs (`every`), notifications and one-off model calls. Send status messages with `app.notify(...)` so that the user's notification settings apply.
