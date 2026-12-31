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

Optional fields are `readme` and `settings` (a Zod schema that Mira turns into the settings form).

### Languages

Write `name`, `description`, `readme` and the `.describe()` texts of settings in English, and put other languages into `locales`. Mira picks the interface language and shows English for anything missing:

```ts
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";

export default {
  // ...
  api: "^1.1",              // ctx.t is available since host API 1.1
  name: en.name,
  description: en.description,
  locales: { en, "zh-CN": zhCN },
};
```

```json
{
  "name": "My Plugin",
  "description": "What it does",
  "settings": {
    "mode": { "label": "Mode", "description": "How it runs", "options": { "fast": "Fast" } }
  },
  "messages": { "synced": "Synced {{count}} items" }
}
```

A locale can also carry a `readme`. Read run-time texts with `ctx.t("synced", { count })` when you show them, so that a language change takes effect.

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
| `ctx.t(key, params)` | Read the plugin's own text in the interface language |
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
| `command` | Commands for the `mira` CLI and the command palette. Set `destructive: true` when the effect is hard to undo, or when the command lowers protection or widens access, and the palette asks before running it. Set `safeguardOverrides` to list input fields that bypass a safeguard so rule engines reject them |
| `hook` | Checks around sessions and tool calls; hooks time out after 250 ms and fail open by default |
| `role` | An agent role |
| `skill.source`, `context.source`, `mcp.source` | Skills, project instructions and MCP servers |
| `automation.source` | A source of items for automations |
| `flow.trigger`, `flow.condition` | Triggers and preconditions for deterministic task-flow rules (actions are `command`s with `automationAction: true`) |
| `change.check` | An extra check in the change risk gate |
| `privacy.detector` | A detector for outgoing sensitive data |
| `storage.area` | A storage usage and safe cleanup area (reports size, preview items/kept reasons, and cleanup via guarded `StorageFs`) |
| `channel` | A messaging channel |
| `channel.intake` | Takes over specific bound channels for isolated, proposal-only external intake with origin-quoted status replies |
| `secretary` | Turns on the secretary |
| `ui.page`, `ui.status`, `ui.composer.top`, `ui.content` | A declarative page, a status item, a banner above the session, and rendering of chat content |
| `composer.completion` | Suggestions for the rest of what is being typed in the message box |
| `ui.skin` | A [skin](#skins): colors, backgrounds and animated figures |
| `deeplink.handler` | `mira://plugin/<id>/...` links |

The types are in `packages/*-api`.

### Skins

A skin is a color theme with optional artwork. It is data only: no CSS and no scripts. To make one without writing a plugin, turn on the built-in **Local skins** plugin and run `mira skin create alice.forest`. A plugin contributes `{ manifest, readAsset(path) }` to `ui.skin`.

```json
{
  "schema": 1,
  "id": "alice.forest",
  "name": { "en": "Forest", "zh": "森林" },
  "extends": "sage",
  "colors": {
    "light": { "brand": "#2f7a4f", "brand-fg": "#ffffff" },
    "dark": { "brand": "#6fcf97", "brand-fg": "#0c1510" }
  },
  "slots": {
    "window.background": { "light": "assets/light.webp", "dark": "assets/dark.webp", "fit": "cover", "dim": 0.7 },
    "composer.figure": {
      "width": 84,
      "height": 60,
      "states": { "idle": { "image": "assets/idle.webp", "frames": 24, "fps": 12 } }
    }
  }
}
```

- `extends` names a built-in theme, which supplies every color the skin leaves out. Status colors cannot be changed.
- A text color and the color behind it are set together and must have enough contrast.
- Slots: `window.background`, `sidebar.background`, `composer.figure` (on the message box, up to 96 px high) and `home.figure` (on the empty home page, up to 240 px high).
- `dim` is how much of the background color covers the image, from 0.3 to 1.
- An animation is one horizontal strip of equally wide frames. Only `idle` is required. Figures stand still when the system asks for reduced motion.
- States, highest priority first:
  - `waiting` (needs your approval).
  - While working: `thinking` (thinking or writing), `reading` (reading files, searching, browsing), `editing`, `command`; `running` when the work is none of these. A missing one shows `running`, then `idle`. A working animation stays for at least 1.2 seconds.
  - `poke` (clicked, plays once).
  - `error`, `done` (the reply just failed or completed; shown for about 4 seconds. Opening a session that failed earlier does not replay it).
  - `greet` (the app opens, or you come back after a while, plays once), `hover`, `typing`, `sleeping` (no input for 5 minutes). A missing one shows `idle`.
- `home.figure` uses `idle`, `poke`, `greet`, `hover` and `sleeping`.
- In the narrow layout the figure on the message box shrinks to 56 px high. It stands on the top edge of the box with a soft contact shadow, so draw the feet on the bottom edge of the frame. Sending the first message from the home page moves the figure to the message box.
- Every figure also lifts on hover, squashes when clicked and hops when you send a message or a reply completes; skins need no images for this.
- Images are PNG, WebP or JPEG, up to 4 MB each, inside the skin.

### Application services

Add `"app"` to `requires`, then call `ctx.service("app").forPlugin(id)` to reach sessions, workspaces, storage, keychain secrets, scheduled jobs (`every`), notifications and one-off model calls. Use `app.commands.dispatch(id, input)` when invoking a command that must go through normal router checks instead of calling its handler directly. Send status messages with `app.notify(...)` so that the user's notification settings apply.

### Channel takeover (`channel.intake`)

A plugin can contribute a `ChannelIntakeProvider` to `CHANNEL_INTAKE_CONTRIBUTION_POINT` (`"channel.intake"`) to take over selected messaging channel IDs without adding channel-specific code to Core.

- **Inbound addressing**: `ChannelInboundEvent` (`kind: "text"`) includes an optional `addressed?: boolean` flag (e.g. `@`-mention, direct reply to the bot, or private chat). Missing values are treated as `false`. A channel that recognizes a message as meant for the bot without an `@` sets the optional `directTrigger?: boolean`; such messages may enter intake under the same identity, limit, and allowlist checks, but can never approve anything.
- **Traffic isolation**: Claimed channels never receive decision cards, secretary reports, activity updates, or ordinary notifications (including explicit channel overrides and coalesced digests), are excluded from card coverage checks, do not auto-create lane topics when bound or taken over, and ignore card button callbacks and remote-control commands. Binding still works. Three group commands are the only exceptions: `/id` (anyone; returns only the sender's own ID), and `/stop` and `/steer <text>` (verified owner only; act on the current external turn, or on the task whose message is replied to). The matching Core commands are `remoteControl.identity`, `remoteControl.stopIntake` (marked `destructive: true`), and `remoteControl.steerIntake`.
- **Core-enforced invariants**:
  - Each `(handler, channel, peer, sender)` scope runs in an isolated session with no owner context, memory, profile, or notes.
  - Providers declare an optional top-level `allowedProjectIds` (empty by default = no projects accessible; ordinary Q&A only). Core enforces it by exact project ID and `realpath` validation (blocking duplicate-name, symlink-alias, and nested-directory bypasses) across `project_list`, read-only investigation, proposal submission, all approval dispatch paths (card, command, group reply), and PR delivery.
  - Only allowlisted `project_list` entries (`id` and `name`) and the handler's Core-wrapped proposal-only submit tool are exposed. Tool names colliding with built-in secretary tools are rejected. Disallowed and nonexistent projects return the exact same uniform error with no proposal created, no owner notification, and no fallback to proposal intake.
  - Re-validating before approval dispatch and PR delivery refuses old proposals whose project was removed from `allowedProjectIds`, notifying only the owner with the reason.
  - Submissions always create a pending proposal — never a direct dispatch — regardless of presence, trusted projects, or unattended mode.
  - Origin metadata comes strictly from the inbound event, never from model tool arguments.
  - Per-submitter limits are hard-capped by Core (3 simultaneous pending, 10 per rolling 24 hours); model turns are hard-capped at 5/min and 30/day per sender and 15/min and 100/day per channel (emitting at most one notice per window). Plugins can only tighten them. The verified owner (the account recorded when the group was bound) is exempt from the turn and proposal limits and does not use up the group's quota; the queue cap, deduplication, and approval still apply to the owner. Isolated sessions are capped at 20 active with 24-hour idle archival.
  - Original text (600 chars) and organized description (800 chars) are clipped identically for the approval card and the dispatched prompt; truncation is explicitly marked and omitted text is discarded.
  - Approved proposals execute in an isolated git worktree as fenced untrusted data (no merge, no publish). Sessions with `metadata.untrustedOrigin === true` (and their subagents) never inherit away/`turbo` bypass or `auto` mode (capped at `default`, preserving stricter `review`), are excluded from unattended mode, drop external MCP servers plus memory/session/reminder/virtual-resource tools, and confine all Core read/search tools (`read`, `grep`, `glob`, `lsp`) strictly to their own worktree (rejecting escapes via absolute paths, `..`, symlinks, internal/HTTP URLs, `.git`, and secret files). Their commands run only inside a sandbox that keeps them in the worktree and a temporary directory, without network, and hides other processes; the owner still approves each one. Where no sandbox can do all of this (currently always on macOS), commands are refused and the work is done with the file tools, with no checks run. `eval`, `debug`, `web_fetch`, `web_search`, background jobs and tools from plugins are not offered. Work does not start when the repository's git config holds credentials or names a program inside the project. `.git` is read-only for the session; Mira makes the commit.
  - Status replies (`submitted`, `accepted`, `rejected`, `expired`, `completed`, `blocked`, `failed`) quote the original message once per status (falling back to an unquoted send if needed) and are redacted by Core.
- **Hold after disable**: Once a bound channel has been claimed, disabling or removing the plugin keeps that channel paused from owner traffic and notifications (including across restarts before plugins finish activating) while already-submitted proposals remain reviewable and still reply to the original message. Restore owner mode explicitly with `mira remote-control release-channel <channel>` (`remoteControl.releaseChannel`, marked `destructive: true`), which refuses while an enabled plugin still claims the channel.
- **Read-only investigation (opt-in)**: Within the provider's top-level `allowedProjectIds` (empty by default, which disables project access), returning `{ action: "investigate", projectId }` runs an isolated session exposing strictly `tracked_files_list`, `tracked_file_read`, `tracked_file_search` (git-tracked files only, verified via `lstat`/`realpath` against the project root and excluding nested disallowed workspaces and secret files), and a conclusion tool. Writes, commands, network, subagents, session reads, and memory reads are excluded. Disallowed or nonexistent projects are rejected uniformly with no fallback to proposal submission. Core enforces hard caps that plugins can only tighten (1 concurrent / 5 daily per sender, 2 concurrent / 20 daily per channel, 90 s timeout, a budget of 100,000 weighted tokens (cache reads count 0.1; near the limit, file reading stops and the answer is marked as incomplete), 800-char redacted conclusion; the model is asked once to shorten a longer one, otherwise it ends after a whole sentence with a note). The verified owner is exempt from the two daily counts and does not use them up; every other cap still applies. Conclusions strip large code blocks, local paths, internal IDs, links, and secrets. *Note: token-budget abort depends on the runtime emitting `usage` events during the turn; if omitted, only the hard timeout and per-call output caps apply.*
- **Approval integrity & execution permissions**: External proposal payloads carry a SHA-256 `approvalHash` across project, title, description, original text, investigation conclusion, submitted images, target repository/branch, and delivery mode; `acceptProposal` rejects any tampered payload for re-approval. Approved sessions stay capped at `default` permission mode (never `auto`/`turbo` or unattended) and require owner approval for writes, commands, network, and hard gates. Core intentionally does not auto-allow project check commands for untrusted-origin worktrees because check commands execute code influenced by external input.
- **Fixed PR delivery (opt-in)**: When `prDelivery.enabled` is true on an investigation-origin proposal, Core creates a dedicated `mira-ext/<proposalId>` branch in the isolated worktree and, after completion, runs a fixed push/PR step (repo from project git remote config; no force-push, default branch push, merge, or release). Core scans added diff lines for secrets (blocking push and notifying the owner on hit) and pauses for separate owner confirmation via `mira remote-control confirm-sensitive-pr <proposalId>` (`remoteControl.confirmSensitivePr`, marked `destructive: true`) when the diff touches CI workflows, install scripts, dependency manifests, or lockfiles. Delivery state is persisted so restarts and duplicate callbacks open at most one PR.
- **Supplements & channel metadata**: `ChannelInboundEvent` (`kind: "text"`) also carries optional `replyToMessageId?: string`. Core attributes replies strictly by matching `replyToMessageId` to a known item's original or bot status message IDs on the same channel and peer; messages without `replyToMessageId` are never used for approval or supplement attribution. Only the original submitter and the owner may append untrusted supplement notes; approved fields and `approvalHash` are never mutated.
- **Extended status replies**: `ChannelIntakeProposalStatus` supports `received`, `investigating`, `conclusion`, `waiting_approval`, `started`, and `pr_opened` alongside `submitted`, `accepted`, `rejected`, `expired`, `completed`, `blocked`, and `failed`. Each status replies once per anchor, quotes the original message (with unquoted fallback), and persists dedupe state across restarts. Execution progress replies stop once the project leaves `allowedProjectIds` or the plugin is disabled.
- **Optional channel capabilities**: Core uses these only when the channel provides them, and otherwise behaves as before. `loadInboundImage` reads images listed in the event's `images` (at most 4 per message, 5 MB each, downloaded only after the trigger, allowlist, and limit checks pass); images are untrusted, can never approve, and get an explicit reply when the current model cannot read them. `recentContext` adds a length-capped block of recent group messages, fenced as untrusted data. `editText` turns the first reply into a progress message that later becomes the final answer; it shows only generic steps. `sendImages` forwards a proposal's images to the owner before approval.
- **Clarifying questions (opt-in)**: With `clarification.enabled`, external turns and investigations get an `ask_submitter` tool that asks one question in the group, quoting the request. Only a reply to that question from the original submitter continues the request, after passing the allowlist and limit checks again. Unanswered questions expire after 24 hours and do not survive a restart.
- **Investigations on request (opt-in)**: With `investigation.onRequest`, external turns get a `request_investigation` tool that hands a question about code to a read-only investigation. When only one project is allowed it is the default; otherwise the project is matched by ID or unique name. The project allowlist and all investigation limits still apply.
- **Questions about finished tasks**: Replies to a task's messages after it finishes are answered from the summary and changes Core saved for that task, redacted and length-limited, without reading the worktree.
- **Replies that only mention the bot**: These are answered from the quoted text and images, which stay untrusted and never approve anything. A reply to one of the bot's own messages counts only as a follow-up question: it adds no supplement and no new proposal. A mention with no text, image, or quoted content is ignored.
- **Queueing**: Requests on one channel run one at a time with at most 10 waiting. Stopped, failed, and timed-out turns always release the queue. A request refused because the queue is full does not use up the sender's daily limit, and a message delivered twice is handled once. After a restart, unfinished requests are marked as interrupted so the sender can send them again; they are never rerun automatically.
