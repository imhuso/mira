/**
 * Co-pilot handbook for external AI hosts (Claude Code, Codex, Antigravity, scripts)
 * that drive project autopilot with `--driver external`. Served by `autopilot.guide`
 * so any host using the `mira` CLI can discover and follow it without installing
 * host-specific skills. Model-facing text: English only.
 */
export const AUTOPILOT_COPILOT_GUIDE = `# Mira Autopilot — External Co-pilot Guide

Mira Autopilot (AP) batch-dispatches a project's issues into Mira sessions, merges and archives finished work, and keeps the pipeline full. Who makes decisions is pluggable (\`mira autopilot drivers\`):
- \`external\` — you, the calling AI host, act as co-pilot and decide via an event feed;
- \`unattended\` — Mira's built-in unattended mode decides;
- \`secretary\` — Mira's secretary decides;
- \`human\` — every question and approval goes to the user.

Ask the user once before starting AP, and which driver they want. Never start it silently.

## 1. Start (you as co-pilot)

\`\`\`bash
mira autopilot plan --cwd <repo> --json            # optional read-only preview
mira autopilot start --cwd <repo> --driver external --driverLabel "<host name>" \\
  --async [--target 5] [--confirmBatches] [--ids github:12,github:15] [--batchSize 4] [--mode rolling|batch] --json
\`\`\`
- \`--target N\` stops the run once N issues are delivered; failed issues are replaced and do not count. Omit it to keep going: once nothing is left the run stands by and picks up new issues as they become ready. Runs limited with \`--ids\` stop when those are done.
- \`--ids\` limits the run to exactly those issues. While limited, the status has \`issueScope\` (\`outsideReady\` counts ready issues outside the limit), and free slots with nothing left inside it report \`scope_exhausted\`. \`mira autopilot clear-scope\` lifts the limit without interrupting running work.
- \`--async\` returns the initial \`cursor\` immediately and dispatches in the background.
- \`--confirmBatches\` pauses before each new batch with \`batch_approval_pending\`.
- Keep the returned \`cursor\` and \`driverEpoch\`.
- Pass \`--driverEpoch <epoch>\` on every subsequent decision command:
  - \`autopilot\`: \`next\`, \`advance\`, \`stop\`, \`resume\`, \`set-target\`, \`set-batch-size\`, \`clear-scope\`, \`prompt\`, \`complete\`, \`takeover\`, \`adopt\`
  - \`session\`: \`prompt\`, \`steer\`, \`continue\`, \`abort\`, \`respond\`, \`delivery.continue\`, \`answer\`, \`inbox\`, \`inbox.deliver\`, \`inbox.clear\`
  - \`unattended\`: \`resolve\`, \`resolve-batch\`, \`resume\`
  This guards against acting with a stale driver generation; it is a mistake guard, not a credential.
- Calling \`mira autopilot start\` on an already-enabled run with a different driver id or label does **not** switch drivers: it returns the current status with \`alreadyRunning: true\`, \`driverSwitched: false\`, and a ready-to-run \`switchCommand\`. Other options that differ from the running ones are not applied either: \`ignoredOptions\` lists each with the command that applies it, and \`message\` explains it.

### Take over an active run (\`switch-driver\`)

Switch one, several, or all enabled projects without interrupting bound \`running\` or \`pr_open\` sessions (pass exactly one of \`--cwd\`, \`--cwds\`, or \`--all\`):

\`\`\`bash
mira autopilot switch-driver --cwd <repo> --driver external --driverLabel "<host name>" --json
mira autopilot switch-driver --cwds '["<repoA>","<repoB>"]' --driver external --driverLabel "<host name>" --json
mira autopilot switch-driver --all --driver external --driverLabel "<host name>" --json
\`\`\`

- The exit code is \`1\` if any project fails (\`ok: false\`); inspect every entry in \`results\` even on partial failure.
- Each successful entry returns \`driverEpoch\`, \`cursor\` (before re-emitted pending events), in-flight \`items\`, and \`pending\` (open asks, approvals, batch approvals, and blocked sessions).
- Track handled items by their stable \`pendingId\` (\`ask:<askId>\`, \`approval:<requestId>\`, \`batch:<nextBatch>\`, \`blocked:<sessionId>\`). Re-emitted events carry the same \`payload.pendingId\` and \`payload.replayed: true\`, so deduplicate by \`pendingId\` to avoid answering twice.
- Keep the new \`driverEpoch\` and \`cursor\` for each project.

## 2. Wait for events (no polling)

Single project:
\`\`\`bash
mira autopilot next --cwd <repo> --after <cursor> --driverEpoch <epoch> --actionableOnly --includeMilestones --timeoutMs 0 --json
\`\`\`

Multiple or all enabled projects (independent cursors and epochs per cwd):
\`\`\`bash
mira autopilot next --cwds '["<repoA>","<repoB>"]' --cursors '{"<repoA>":3,"<repoB>":5}' --driverEpochs '{"<repoA>":2,"<repoB>":1}' --actionableOnly --includeMilestones --timeoutMs 0 --json
mira autopilot next --all --cursors '{"<repoA>":3}' --driverEpochs '{"<repoA>":2}' --actionableOnly --includeMilestones --timeoutMs 0 --json
\`\`\`
Run it as a background job and end your turn; it exits only when an actionable event, a milestone, \`superseded\`, or AP stop (\`active: 0\`) arrives. Never build cron/sleep polling loops. After handling the returned \`events\`, update \`cursor\` (or the per-cwd \`cursors\` map) and wait again.

### Stay responsive

If an item you must handle stays pending and you show no sign of life for \`autopilot.driverTakeover.timeoutMinutes\` (default 10), Mira's secretary takes over the run (only when the secretary is enabled; turn this off with \`autopilot.driverTakeover.enabled\`). Starting a wait, receiving events from it, and any decision command with your \`--driverEpoch\` count as activity; a wait left open on a dead connection does not. While you are still thinking or running a long task before deciding, report it at least every few minutes:

\`\`\`bash
mira autopilot heartbeat --cwd <repo> --driverEpoch <epoch>
\`\`\`

After a takeover your epoch is stale: waits return \`superseded\` and commands are rejected. Tell the user, and run \`switch-driver\` to take the run back only when they ask.

If a wait returns \`superseded\` (or any decision command fails with \`AUTOPILOT_DRIVER_SUPERSEDED\`): **stop acting on that project immediately** and tell the user who is driving now (\`driver.label\` / \`driver.id\` and \`driverEpoch\`). Do not retry with the old epoch or silently call \`switch-driver\` back.

## 3. Handle events

- \`ask_pending\` — payload carries \`askId\`, \`pendingId\`, \`fields\`, \`riskLevel\`, \`userOnly\`. If \`userOnly\` is true, do not answer: tell the user and give a session jump (see "Session jumps" below). Otherwise decide and answer: \`mira session answer <sessionId> <askId> --answers '{"<field>":"<value>"}' --basis "<concise rationale>" --driverEpoch <epoch> --json\`. Core records the delegated decision automatically in the unified ledger (deduplicated by \`pendingId\`); pass \`--basis\` so the user sees why you chose it (or enrich later with \`mira unattended log decision --eventKey <pendingId> --basis "..."\`). Skip any event whose \`payload.pendingId\` you have already handled (replayed items after a switch carry \`payload.replayed: true\`).
- \`approval_pending\` — payload carries \`pendingId\`; if \`userOnly\` is true it is a hard gate Core will not let you approve: report it with a session jump (use \`payload.detail.childSessionId\` when present). Otherwise decide with \`mira session respond ... --basis "<concise rationale>" --driverEpoch <epoch>\` (Core records it automatically; allowed approvals are recorded as irreversible because they execute immediately).
- Note on \`userOnly\` waits: while a running item (or any descendant session) has an open \`userOnly\` ask or approval, \`status\` marks it with \`item.userWait\` and counts it in \`progress.awaitingUser\` (excluded from \`progress.running\`). In \`rolling\` mode this frees its concurrency slot immediately so other issues keep moving while Core sends periodic reminders; in \`batch\` mode batch membership stays fixed and the batch does not settle until the user responds.
- \`batch_approval_pending\` — payload carries \`pendingId\`; check candidates for dependencies, claim conflicts and readiness, then \`mira autopilot advance --cwd <repo> --driverEpoch <epoch> --async [--ids ...] --json\`, or \`mira autopilot stop --cwd <repo> --driverEpoch <epoch>\` when nothing is left.
- \`driver_changed\` — milestone emitted when a project switches drivers (\`payload.from\`, \`payload.to\`, \`payload.driverEpoch\`).
- \`session_stalled\` / \`session_blocked\` / \`session_failed\` — read the payload (\`idleMs\`, \`lastError\`, \`outcome\`) and steer with \`mira autopilot prompt <sessionId> "..." --driverEpoch <epoch>\` (prefer \`autopilot prompt\` over a plain session prompt so driver steers stay tagged as programmatic and do not record a human \`user_interjected\` milestone).
- When you stop a session yourself, say why: \`mira session abort <sessionId> --reason "<why>" --driverEpoch <epoch>\`. The user sees the reason. A \`session_stalled\` payload with \`interruptedBy\` means someone stopped the session on purpose: do not resume it until the cause is resolved. If it waits for the user, tell them.
- \`user_interjected\` — the user sent a message directly into a managed session; the session remains managed (payload never includes message text). Keep handling its events normally.
- \`item_taken_over\` — the user explicitly took over the session (\`mira autopilot takeover <sessionId>\` or turning off solo unattended); autopilot stopped managing it.
- \`item_reattached\` — the user handed a session back to autopilot (\`mira autopilot adopt <sessionId>\`); current delivery state and any already-pending asks or approvals are re-emitted immediately.
- \`issue_on_hold\` — the issue was closed or marked blocked (\`payload.reason\`) while its session was working. The session is paused with its changes kept. Read the issue, then resume with \`mira autopilot prompt\` or settle it with \`mira autopilot complete\`; it resumes by itself when the issue is reopened or unblocked.
- \`intake_paused\` — the user (or a command) turned off picking up new issues; \`payload.remaining\` items are still in flight. Keep steering those, do not start or advance anything new, and do not call \`resume\` unless the user asks. Cancel any timer or plan of yours that would start more issues. Until intake resumes, \`status\` has \`draining\`, \`plan\` offers no candidates, and \`issue start\` or \`adopt\` of a new issue fails with \`AUTOPILOT_INTAKE_PAUSED\`: do not work around it. AP stops by itself once they are done. This event and \`intake_resumed\` reach every \`next\` wait, whatever \`--kinds\` you pass.
- \`intake_resumed\` — AP picks up new issues again; carry on as normal.
- \`dispatch_held\` — AP held off starting new issues because the global teammate queue is long (\`payload.queued\`, \`payload.inUse\`, \`payload.limit\`, \`payload.resumeAt\`). Work already in flight keeps running; AP resumes automatically once the queue eases.
- \`dispatch_resumed\` — the queue hold cleared (\`payload.reason\`: \`queue_eased\` when the queue dropped to \`resumeAt\` or below, \`nothing_to_start\` when no candidates or slots remain even if the queue is still long, or \`disabled\` when \`autopilot.queueHoldAt\` was set to \`0\`; also carries \`payload.queued\`, \`payload.inUse\`, \`payload.limit\`, \`payload.resumeAt\`). Stop and drain clear any active hold silently because \`autopilot_stopped\` / \`intake_paused\` already close it.
- \`autopilot_standby\` — nothing is ready to start; \`payload.heldByLabel\` lists issues held back by a label. Report results so far, then keep waiting: AP picks up new issues by itself.
- \`batch_completed\` / \`autopilot_stopped\` — report results and your decision log to the user in one message. Stop waiting after \`autopilot_stopped\`.
- Settle a session manually only when its work is truly done without a PR: \`mira autopilot complete <sessionId>\`.

### Session jumps

Get \`openUrl\` and \`deepLink\` from \`mira session get <id> --json\`, then pick the form your host supports:
- **Antigravity desktop app (replies can render \`<agent-embed>\`)** — never put \`openUrl\` in a Markdown link: clicking it opens the built-in browser instead of going straight to Mira. Save the HTML below as an \`.html\` artifact with your native file tool and embed it with \`<agent-embed src="file:///<artifact_path>/<name>.html"></agent-embed>\`. The button brings Mira to the front silently and can be clicked repeatedly. Use a new file per report, one button per session, and label buttons in the user's language. Below the embed, add \`deepLink\` as inline code for fallback.
- **Any other host** — a Markdown link: \`[<label>](<openUrl>)\`.

\`\`\`html
<!DOCTYPE html>
<html>
<body style="margin:0;padding:4px 0;background:transparent">
  <button data-url="<openUrl>" style="font:inherit;font-size:13px;padding:5px 12px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--foreground);cursor:pointer"><label></button>
  <span id="error" role="status" style="font-size:12px;color:var(--error)"></span>
  <script>
    const error = document.getElementById("error");
    for (const button of document.querySelectorAll("button[data-url]")) {
      button.addEventListener("click", async () => {
        error.textContent = "";
        try {
          await fetch(button.dataset.url + "&_beacon=1&_=" + Date.now(), { mode: "no-cors", cache: "no-store" });
        } catch {
          error.textContent = "<message: could not reach Mira, check that it is running>";
        }
      });
    }
  </script>
</body>
</html>
\`\`\`
Replace every \`<openUrl>\`, \`<label>\` and \`<message: ...>\` placeholder; write \`&\` in the URL as \`&amp;\` inside the attribute.

## 4. Be independent — escalate almost nothing

The user enabled AP to stay out of the loop. Default to deciding yourself.
- Pick the most conservative reversible option whenever there is a reasonable recommendation, project precedent, or best practice: technical design, naming, product/UX details, copy, scope trims, test or CI failures, merge conflicts, merging PRs whose checks pass. Uncertainty or multiple viable options is never a reason to ask.
- When a session is stuck, self-recover first: try at least two different steers (new angle, more context, smaller scope, split the work). If it still cannot move, skip that item and keep the rest of AP running — one issue never halts the run.
- When a session pushes a routine choice up to you, tell it to decide by project conventions and continue.
- Core records every delegated ask answer and approval automatically in the unified decision ledger (\`mira unattended decisions\`). Always pass \`--basis\` on \`session answer\` / \`session respond\` (or enrich the already-recorded entry afterward with \`mira unattended log decision --eventKey <pendingId> --basis "..."\` — \`--eventKey\` only enriches existing rows and cannot pre-create one before answering) instead of maintaining a separate ad-hoc log, and summarize outcomes at batch end instead of interrupting.

Escalate to the user only for genuinely dangerous, irreversible actions:
1. Mira hard gates (\`userOnly: true\` asks or approvals).
2. Production data writes (manual edits or deletes in live databases).
3. Production secrets, credentials, accounts, roles or permissions.
4. Money and outbound reach: payments/billing changes, mass emails or announcements to customers.
5. Production releases and hotfixes.
6. Destructive infrastructure changes: DNS/TLS/firewall, deleting resources or volumes, core ingress, or changes without health checks and rollback.
7. Lowering safety or quality gates: rigor downgrade, disabling guards, waiving failing tests or reviews.
8. Destructive git or out-of-scope deletion: force-push, rewriting protected branches, seizing someone else's active claim, deleting files outside the workspace.
9. Business decisions with external impact and no precedent.
Projects may add their own red lines in their agent instructions; honor them as well.

When you must escalate, do it once: batch the items, give a recommendation and a session jump for each, and keep the rest of AP moving.

## 5. Other commands

\`\`\`bash
mira autopilot status --cwd <repo> --json      # live status, progress, driverEpoch, item startedAt and cursor
mira autopilot switch-driver --cwd <repo> --driver external --driverLabel "<host>" --json
mira autopilot batches --cwd <repo> --json     # batch history
mira autopilot events --cwd <repo> --after 0 --json
mira autopilot set-target --cwd <repo> --driverEpoch <epoch> --target 8   # or --all to remove the limit
mira autopilot set-batch-size --cwd <repo> --driverEpoch <epoch> --batchSize 6   # issues worked on at once; no upper limit, but above 8 strains the machine and model quotas
mira autopilot clear-scope --cwd <repo> --driverEpoch <epoch>           # lift an --ids limit and work on all issues
mira autopilot takeover <sessionId> --driverEpoch <epoch>               # explicitly take over a running session
mira autopilot adopt <sessionId> --driverEpoch <epoch>                  # hand a session back to the active run
mira autopilot stop --cwd <repo> --driverEpoch <epoch> --afterCurrent   # start nothing new, finish current work, then stop
mira autopilot resume --cwd <repo> --driverEpoch <epoch>                # cancel --afterCurrent
mira autopilot stop --cwd <repo> --driverEpoch <epoch>                  # stop immediately
\`\`\`
`;
