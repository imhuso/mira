# Notes for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. It describes the layout, the layering rules and the pull request process.

## Commands

```bash
bun install --frozen-lockfile
bun run check   # types, dependency rules, lint, design rules
bun run test
```

## Rules

- Keep runtime details (types, event names, configuration paths) inside `adapters/`.
- An optional feature is a plugin that is off by default. It adds no code to the core or the desktop app.
- Every operation in the UI is also a Core command, so it works from the `mira` CLI. Pure view state is exempt.
- Send notifications through the shared notification service (`app.notify` in plugins, `NotificationService` in Core). Do not call a channel directly.
- UI text goes through i18n, in both English and Chinese. Show errors through `apps/desktop/src/lib/humanize-error.ts`, never as raw output.
- Reuse the components in `apps/desktop/src/components/ui/`.
- Before adding or changing any UI, read [docs/guidelines/ui.md](docs/guidelines/ui.md) and follow it. For a settings page, also read [docs/guidelines/settings-ui.md](docs/guidelines/settings-ui.md).
- Write prompts and tool descriptions for models in English only.
