# GitHub Issues

Connects GitHub repository issues to Mira's unified issue view, categorizing issue status into Ready / In progress / Done / Unavailable. It supports viewing full Markdown descriptions and discussion comments, one-click sync, viewing linked PRs, and launching coding or triage sessions through the global unified lead model / thinking effort / permission selector. Besides starting a single issue, it also supports "Smart start" (the agent autonomously selects and claims issues to start using project skills and built-in tools) and batch-selecting multiple issues in the list to run a "Team start" or start each issue separately.

The plugin has built-in script-free mechanisms for task claim locks, path overlap detection, automatic status label transitions, and a claim guard: starting work automatically acquires a lock to prevent collisions across multiple windows or devices; the panel shows current lock ownership in real time and supports one-click handover (Handover) or release; a single session can bind multiple issues and multiple Pull Requests in a one-to-many relationship (covering single-session batch collaborative start, as well as issues dynamically claimed by the agent via `issue_claim` during Smart start or normal conversation, which are mounted automatically; when the Issue Board plugin `issue-board` is not installed, the compatible tool `github_issue_claim` is used). The session top bar displays these as a compact aggregated capsule and supports a dropdown to jump directly to any linked issue or PR; after a Pull Request is created, it is accurately attributed to the corresponding issue based on the PR linking declaration and branch name; when a PR is merged or marked complete, the claim lock is automatically released and in-progress status labels are cleaned up; all status notifications are automatically pushed through Mira's unified notification center to the desktop and to globally enabled external notification channels.

## Configuration (global defaults + per-repository policy overrides)

### Basic and start settings

- **repo**: Default repository in `owner/repo` format (used as fallback when no local Git remote `origin` is detected).
- **token**: GitHub Personal Access Token (optional for private repositories; when empty, falls back in order to the `GITHUB_TOKEN` / `GH_TOKEN` environment variables or local `gh` CLI credentials). If a GitHub App has been configured with `mira github app set` and the target repository is within the App's installation scope, the plugin prefers the App installation token (separate quota); in all other cases it still obtains the token in the order above.
- **labels**: Optional label filter; separate multiple labels with ASCII commas.
- **state**: Sync state (`open` / `closed` / `all`, default `open`).
- **defaultWorkspace**: Default workspace path when starting work (leave empty to use the current project directory).
- **defaultModel**: Default lead model when starting work (format `provider/model[:effort]`; when empty, automatically matches a lead candidate in team mode, otherwise follows the default conversation model).
- **defaultTeamMode**: Enable team mode by default when starting work (enabled by default).
- **useWorktree**: Whether to create an isolated Git Worktree branch for the issue by default when starting work (enabled by default).
- **defaultPermissionMode**: Default permission mode when starting work (defaults to `turbo` full-auto execution, with high-risk destructive commands still protected by safety guards; options: `review` / `default` / `auto` / `turbo`).
- **defaultDeliveryTarget**: Default delivery target when starting work (default `auto`: after opening a PR, the change gate decides whether it can merge automatically; `pr`: stop at the PR for you to merge; out-of-bounds pushes or merges are automatically intercepted by built-in guards). Legacy values migrate automatically: `merge`/`merge_if_safe` → `auto`, all others → `pr`.
- **promptMode**: Default prompt mode when starting work (default `minimal` sends only the concise `Please work on GitHub Issue #<number>`; `full` also includes the full description and recent comments).
- **autoStartPrompt**: Default instruction sent to the agent for Smart start (default `开工` (start work)).
- **syncIntervalMinutes**: Background auto-sync interval (minutes, default `3`; `0` means manual sync only). Token priority: GitHub App installation token (when configured and the repository is within installation scope), then plugin configuration, `GITHUB_TOKEN`/`GH_TOKEN`, and finally the local `gh` login state.

**Quota protection**: All GitHub requests from the plugin go through a unified client (`src/github-client.ts`): GET requests use ETag conditional caching, so when the remote has not changed GitHub returns 304 without consuming quota; remaining quota from `x-ratelimit-*` is tracked, background requests (scheduled sync, etc.) are rejected when less than 20% remains (skipping this round and retrying next round), and when less than 5% remains only user-triggered requests are allowed; on 403/429, requests cool down according to `retry-after` / `x-ratelimit-reset`, and during the cooldown requests directly return a rate-limit error. The conflict pre-check queries changed files of open PRs with a single GraphQL request.

**Credential permission check**: Read-only requests check what permissions Mira's current GitHub credential has on the repository (repository read, Issues, Pull requests, Contents, Checks, Commit statuses), and whatever is missing comes with the corresponding fix; "No CI detected" only means the repository's latest commit has no check results, not a permission problem. The "Credential permissions" section on the plugin settings page shows per-item results, reuses the most recent result when opened (it only re-checks when there is no result or the UI language has changed), and also lets you click "Check again".

- **credentialPreflight**: Automatically check when credentials or repository settings change, or when a project is opened for the first time (enabled by default). To skip the automatic check, turn it off — the UI switch is equivalent to `mira plugin settings.set github-issues credentialPreflight false`; after turning it off you can still run `mira github preflight` manually.
- No single-run `--no-preflight` flag is provided: GitHub credentials and repository can only be modified through generic plugin settings (the UI or `mira plugin settings.set`); the plugin has no dedicated settings-write command to attach this flag to, so "skip automatic check" is uniformly controlled by the switch above.

### Claim locks, conflict pre-check, and lifecycle policy (overridable per repository)

- **claimMode**: Task claim lock mode — `remote` is a cross-tool, cross-device shared atomic lease lock based on the GitHub remote Git ref `refs/claims/issue-<number>` (default), `local` is a local-only multi-session collision lock (does not write remote refs), and `off` disables claim locks.
- **claimLeaseMinutes**: Claim lease duration (minutes, default `60`, configurable 5–1440); active Mira sessions automatically renew when less than half remains; expired leases are not preempted automatically and can only be taken over explicitly with `--takeover` (recorded and notified).
- **claimRefPrefix**: Git ref prefix for remote claim locks (default `claims/issue-`, corresponding to `refs/claims/issue-<number>`).
- **autoClaimOnStart**: Enable claim coordination when starting work or starting in batches, and automatically release the claim lock when a PR is merged or marked complete (enabled by default).
- **startClaimPolicy**: Claim policy when starting work — `adaptive` acquires an atomic lock before starting (default, same as `auto`), `check-only` only runs a pre-start conflict check and lets the in-session agent claim on demand, `auto` locks immediately on start, `off` skips claim pre-check and automatic locking on start.
- **maxActiveClaimsPerSession**: Upper limit on in-flight claims a single session may hold at once (default `0` for no limit).
- **claimBudgetMinutes**: Time budget for a single issue claim (minutes, default `0` for no limit; with the claim guard enabled, continuing to dispatch past the budget prompts to split or confirm).
- **enforceClaimGuard**: Enable claim guard interception — before dispatching execution subagents or running `gh pr create / merge`, automatically verify the claim ownership and time budget of the linked issue (disabled by default; when dispatching a subagent, if a referenced unclaimed issue is closed (`state=closed`) it is skipped automatically, while query failures still block per the safety policy).
- **checkBlockedDependencies**: Automatically verify unclosed dependency issues (the union of body references and paginated GitHub native `blockedBy` links) before remote claims and starting work (enabled by default). Provider `get`, claims, start checks, and flow dependency conditions all use the same resolver, with claims, start checks, and fresh flow evaluations always querying GitHub live. Automation candidate selection still checks only body references (`issue.blockedBy`), though `issue.start` enforces the full live check before starting. A linked pull request that is merged counts as completed across resolver paths.
- **skipParentIssues**: Parent issues with unclosed GitHub native sub-issues (`subIssuesSummary` not all complete) do not start automatically — automation, Smart start, and batch auto-pick all skip them (skip reason `parent_issue`, stating the sub-issue count); manual `mira github start` refuses by default and allows it only when explicitly passed `--ignore-parent "<reason>"`; normal behavior resumes once all sub-issues are closed (enabled by default).
- **requiredCommentHeading**: Text that a Markdown heading in an issue comment (or the body) must contain before the issue starts, such as `Design notes`. Only trusted authors count. Issues without it are skipped with reason `missing_required_comment`; when comments cannot be read, the issue does not start either (empty by default: no check).
- **requiredCommentPrompt**: What to do when that comment is missing. Autopilot starts one read-only triage session per issue with these instructions, two at a time per project, and starts the issue once the comment exists (empty by default: the issue is only skipped).
- **blockingLabels**: List of labels treated as deferred or restricted (comma-separated; a match classifies the issue as Unavailable and prevents agents from auto-claiming).
- **overlapBaseBranch**: Base branch for change-path overlap checks (e.g. `main` or `dev`; leave empty to auto-detect the repository default branch).
- **syncStatusLabels**: Automatically sync GitHub status labels (claim/start → in progress, linked PR → in review, blocked → blocked, done or closed → clear status labels; disabled by default).
- **statusLabelMap**: Status label mapping (default `ready=状态:待开工,in_progress=状态:开发中,review=状态:待审查,blocked=状态:阻塞` — i.e. ready = status: ready to start, in progress = status: in development, review = status: in review, blocked = status: blocked).
- **deliveryTarget**: Per-repository override for the default delivery target (`auto` / `pr`); inherits the global `defaultDeliveryTarget` when unset.

### Continue the original triage session on a reply

An automation that uses the `github.issues.triage` source with `retriggerMarker` and the `github.triage` action starts a new session for every reply by default. To continue the session that triaged the issue before, add `"replyCommentId": "{{item.data.replyCommentId}}"` to the action arguments. The first triage of an issue is not affected.

- A busy session is not interrupted; the reply is delivered by a later run.
- An archived session is restored first.
- A new session is started when the original one was deleted, cannot be restored, or has used 75% or more of its context window. The reason is recorded on the new session.
- Continuing a long session after its prompt cache has expired can cost more than starting a new one.

### Automatic delivery (`auto`) and the change gate

When the delivery target is `auto`, the high-risk rules in effect for the current repository are automatically injected with the session context and can be viewed at the read-only address `read("team://guard")` (from the CLI and for troubleshooting you can still run `mira github merge-gate <prNumber>` to evaluate manually). The gate only looks at three categories of deterministic high-risk changes; all other PRs are allowed straight through regardless of size or CI:

- **Sensitive paths** (`changeGate.blockedPaths`): such as `.env*`, secret directories, deployment and CI configuration (k8s, helm, Dockerfile, `.github/workflows`, etc.).
- **Destructive SQL** (`changeGate.sqlScan`, enabled by default): `DROP`, `TRUNCATE`, `DELETE`/`UPDATE` without `WHERE`, etc. in migrations or `.sql` files; migrations whose changed content cannot be read are also treated as high risk. SQL fixtures under test directories are excluded.
- **Blocking labels** (`changeGate.blockedLabels`, default `待人工验证` (pending manual verification)).

Other rules:

- **Merge directly when nothing matches**: the agent can merge with `gh pr merge`. It is fine if `merge-gate` was not run first; the guard automatically evaluates once against the PR's current latest commit.
- **When a rule matches, you approve in the session**: the guard blocks `gh pr merge`, and the agent instead runs `mira github merge-gate request <prNumber...>` (multiple PRs can be passed at once, e.g. `request 331 334`). Mira inserts an approval card in the current session listing the repository, PR, matched rules, and commit SHA:
  - After you click "Approve merge", Mira merges via the GitHub API using the commit SHA on the card (squash by default, following the merge methods the repository allows and deleting same-repo source branches), and records it in a PR comment.
  - If someone pushes a new commit after approval, GitHub rejects the merge and Mira re-evaluates against the new commit: if it still matches, another card appears for your confirmation; if it no longer matches, control returns to the agent to merge with `gh pr merge`.
  - After you click "Don't merge", the agent stops at the PR, reports the PR link and matched rules to you, and does not retry.
  - The card can only be clicked by you inside Mira; sessions, CLI replies on your behalf, remote devices, and chat channels cannot approve for you. Saying "it's okay to merge" in chat does not count either.
- **Verdict bound to commit**: a verdict is only valid for the PR's current latest commit; pushing a new commit triggers re-evaluation.
- **Adjust rules**: view or modify per project: `mira change gate policy get --cwd <repo path>`, `mira change gate.policy.set --cwd <repo path> --blocked-paths "**/.env*,deploy/**"`.
- **Migration version order check**: versioned migrations newly added by a PR (e.g. `V1.2.3__xxx.sql`, `001_xxx.sql`) must be higher than the highest version already present in the same migration directory on the target branch; otherwise your approval is required and a suggestion to bump the version number is shown — without this, environments that run migrations in version order would silently skip it.
- **Split guidance**: issues involving database migrations should preferably be split into a "migration-only PR" + an "application-code PR", submitting the migration-only PR first.
- **No rewriting pushed history**: force pushes (`--force`, `--force-with-lease`, `+branch`) and pushing after `git reset` in the same command are prohibited in sessions; merging directly or pushing directly to the main branch via `gh api` is also prohibited.
- **Stop after repeated interception**: when the same session is blocked by the same rule a second time, the message explicitly says to stop retrying, not delegate to other agents, and report directly to you.

### Admission for automatic startup

By default all issues are admitted, filtered by trusted-author and read-only review policies. Existing issues carrying the `mira:auto` label are still treated as confirmed and released during the transition period.

- **Trusted authors and own bot**: issues created by the repository owner, organization members, collaborators, and the currently connected GitHub App bot account enter automatic startup directly, with no manual author list or labels needed (logins automatically support both `app/<name>` and `<name>[bot]`, and impersonation by an ordinary account with the same name is prevented).
- **Assigned to a maintainer**: if an issue is explicitly assigned to the repository owner or a known trusted maintainer and does not carry a review-rejection label or the `待确认` (pending confirmation) label (and the policy is not set to review everything), it is also admitted to automatic startup; after admission, external comments are still filtered. Note: for public repositories, do not preset maintainer assignees in issue templates, to avoid automatic admission when external users create issues.
- **External issues are reviewed first**: issues created by others and not assigned to a maintainer are first checked by a read-only review session (no code changes, no repository writes); invalid, duplicate, or harmful ones are labeled or closed; reasonable ones are rewritten into a canonical spec written back to the issue and labeled `待确认`.
- **Start only from the canonical spec**: when a reviewed external issue starts, only the canonical spec written back by the review is used; the original body and external comments are not read. External issues admitted directly due to maintainer assignment without a canonical spec use the original body to start (confirm the body before assigning); external comments are still always filtered. Trusted-author issues likewise only adopt comments from trusted authors.
- **Release modes (per repository)**: strict (default for public repositories) starts only after you remove `待确认` or click "Start Work"; relaxed automatically admits low-risk small changes (docs, copy, clear small bugs).
- All of the above settings can be adjusted per repository in the settings UI or with `mira github policy set`; issues you do not want processed automatically can be blocked with exclusion labels.

## GitHub identity and quota

By default the plugin accesses GitHub with your personal GitHub login; when multiple sessions work at the same time, your personal quota may run out and get rate-limited. You can connect a dedicated GitHub App under "GitHub identity" at the top of the plugin's Settings page; afterwards Mira works as the App in repositories it covers, using a separate quota:

1. Enter the App name (must not collide with an existing GitHub user, organization, or App; at most 34 characters; leave empty to auto-generate), then click "Connect GitHub".
2. GitHub opens in the browser; confirm creation of the App, then select the repositories to authorize and install. The whole process must complete within 10 minutes.
3. Return to Mira; the section shows the bot account, the number of covered repositories, and remaining quota.

Comments, PRs, and commits made through the App appear as `<App name>[bot]`. To change the name, avatar, or repository scope, click "Manage" to modify it on GitHub; "Disconnect" deletes the App key stored on this machine and switches back to personal login — the App on GitHub must be deleted by you. You can also connect from the CLI: `mira github app connect --name <name>`.

By default the App requests read/write access to Issues, Pull requests, and Contents, plus read-only Metadata, Commit statuses, and Checks; read-only Commit statuses is used to read CI status of commits. If you connected an App before this feature launched, go to that App's settings, set **Commit statuses** to **Read-only**, save, and accept the new permissions on the page that opens or during reinstallation; otherwise CI status for related repositories will fail to read.

## Flow trigger and safeguard overrides

- Contributes trigger **`pullRequest.merged`** (optional param: `number`) with occurrence key `<owner/repo>#<number>`, emitted live when merges are detected and recovered by scanning recently merged pull requests when `task-flow` runs.
- `github.start` declares `safeguardOverrides` (`ignoreBlocked`, `ignoreParent`, `takeover`, `forceClaim`, `allowOverlap`, `fromTriage`), so automated rules cannot bypass those checks.

## Agent built-in tools

The plugin automatically provides the following structured tools to sessions, so agents can complete claiming and conflict pre-checks without relying on external scripts:

- `issue_claim`: query a single or all active claims (`status`), atomically claim (`acquire`, supports `paths` for overlap pre-check), atomically hand over (`handover`), and release (`release`). It is provided by the generic Issue Board plugin `issue-board` when installed; when not installed, this plugin still exposes a compatible tool `github_issue_claim` with the same parameters and operations, and Smart start prompts and claim guard messages also use the corresponding tool name based on which tool is available. When a claim names an existing worktree, the session is bound to it.
- `github_issue_overlap`: compare candidate change path prefixes against remote open PRs and local active Git worktrees for overlapping file modifications.

## CLI commands

```bash
# Global plugin settings
mira plugin settings.set github-issues repo owner/repo
mira plugin settings.set github-issues token ghp_xxx
mira plugin settings.set github-issues claimMode remote

# Per-repository overrides and reset for claim/lifecycle policy
mira github policy --cwd /path/to/repo
mira github policy set --cwd /path/to/repo --claim-mode remote --start-claim-policy adaptive --max-active-claims-per-session 3 --enforce-claim-guard true --sync-status-labels true
mira github policy reset --cwd /path/to/repo

# Sync, view, and start
mira github preflight --repo owner/repo
mira github sync
mira github issues
mira github show 42 --sync
mira github start 42 --worktree true --branch issue-42 --delivery pr --paths src/auth,src/api
mira github start 42 --force-claim
mira github start-auto --delivery pr --prompt "prefer claiming and fixing high-priority bug issues"
mira github start-batch 12,15,18 --mode team-session --delivery pr
mira github configure 42 --model openai/gpt-5 --permission auto --delivery auto
mira github policy set --cwd /path/to/repo --delivery-target pr

# Claim locks, path overlap pre-check, and status label sync
mira github claim status
mira github claim status 42
mira github claim acquire 42 --paths src/billing
mira github claim handover 42 --session <sessionId> --force true
mira github claim release 42
mira github overlap src/billing,src/orders
mira github status-label 42 review

# Change gate evaluation, in-session approval, and policy management
mira github merge-gate 108 --cwd /path/to/repo
mira github merge-gate request 108 109 --cwd /path/to/repo
mira change gate policy get --cwd /path/to/repo
mira change gate.policy.set --cwd /path/to/repo --sql-scan true --blocked-labels 待人工验证
mira change gate.stats --cwd /path/to/repo

# PR linking and completion wrap-up
mira github pr 42 --sync
mira github pr 42 --link https://github.com/owner/repo/pull/108
mira github done 42
mira github reopen 42
```
