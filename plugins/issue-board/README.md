# Issue Board

Manage project issues on a single page: view, create, edit, comment, claim, and start work. Works without connecting to GitHub—when **Local Issues** is enabled, issues are stored directly in the project directory.

## Views and Statuses

- Open a project first.
- Top status tabs: **All**, **Ready**, **In progress**, **Done**, **Blocked**; supports searching by title, label, or assignee.
- Five issue statuses: **Ready**, **In progress**, **In review**, **Blocked**, **Done**.
- **Blocked** usually means unfinished dependency issues remain; once all dependencies finish, the status automatically returns to **Ready**.
- Directly from the issue view, you can create issues, sync external sources, start work or triage in one click, update status, and claim or release claims.
- The CLI supports the same operations: `mira issue list / get / create / update / comment / sync / start / triage / claim / release`.
- Starting work acquires a claim first to prevent duplicate work on the same issue; claims have a lease duration, after which another worker can take over.

## Auto-Start

Under **Trigger Source** in Automations, choose **Issues** to pick only ready, unclaimed issues with no unfinished dependencies and pass them to the **Start Issue** action. You can filter to issues with specific labels.

## Flow Triggers, Conditions, and Commands

When the optional `task-flow` plugin is enabled:

- Contributes trigger **`issue.completed`** (optional params: `issue`, `provider`). Excludes issues closed as not planned. Live detection and recovery scans share the same occurrence key; reopening and completing again yields a new key.
- Contributes condition **`issue.dependenciesDone`** (params: `issue`, optional `provider`). Met when every dependency is completed; waits on open or unknown dependencies; blocks on `not_planned`, a linked PR closed without merging while the issue is open, or a dependency cycle; returns `unmet` when the target issue is already done.
- Adds **`issue.startWhenReady`** and **`issue.waiting`** only while the `flow` service is available. `issue.startWhenReady` creates a rule that starts the issue once its dependencies complete without claiming, creating a worktree, or starting a session while waiting; repeated calls return the existing active rule.
- `issue.start` declares `safeguardOverrides` (`ignoreBlocked`, `ignoreParent`, `takeover`, `forceClaim`, `allowOverlap`, `fromTriage`), so automated rules cannot bypass those checks.

## Settings

| Setting | Description | Default |
| --- | --- | --- |
| Enable Team Mode by default | Whether to enable Team Mode by default when starting work | On |
| Use isolated worktree by default | Whether to create an isolated Git worktree by default when starting work to avoid touching the current checkout | Off |
| Default permission mode | Permission mode for started sessions: **Request Review**, **Default**, **Auto**, **Turbo** | **Auto** |
| Default prompt context | How much context to include in the prompt: **Minimal** (body only) or **Full** (body plus recent comments) | **Full** |
| Default start model | Model used when starting work, in `provider/model[:effort]` format; leave empty to use the default model | Empty |
| Claim lease (minutes) | Minutes without renewal before another worker may take over a claim | `60` |
| Claim display name | Name shown in claim records and assignee fields; leave empty to use the local username | Empty |
