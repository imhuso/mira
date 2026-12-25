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
- Write prompts and tool descriptions for models in English only.

## After a pull request is merged

GitHub deletes the remote branch. Remove the local worktree and branch you created for it:

1. Check that `gh pr view <number> --json state,headRefOid` reports `MERGED` and that `headRefOid` equals the tip of the local branch.
2. Check that `git status --short` in the worktree prints nothing.
3. From another checkout, run `git worktree remove <path>`, then `git branch -D <branch>`. Squash merges make `git branch -d` refuse.

If a check fails, keep both and tell the user why. Never use `git worktree remove --force`, never switch the branch of a checkout that others use, and never touch worktrees or branches of other tasks.
