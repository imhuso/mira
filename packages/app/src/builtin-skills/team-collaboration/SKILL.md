---
name: team-collaboration
description: "Team collaboration workflow: check what a subagent can do before assigning work, classify failures, follow the rigor gate, choose the team shape, build vertical slices with a live entry point, review through agent:// without copying, send fixes straight back, and close with a structured yield."
---

# Team Collaboration

Coordinate multi-step engineering tasks in Mira with a lead agent orchestrating specialized subagents, avoiding wasted fan-out, duplicate work, and redundant narration.

## 1. Scheduling, Capabilities, and Failure Diagnosis

- **Dependencies first & reuse warm teammates**: Check dependencies before parallelizing — only fan out tasks that can advance independently without sharing an edit loop. Prefer continuing an existing teammate with warm context (`write agent://<name>`) over spawning a new one; assign strictly one owner per file. Exception: once an author has delivered, wake it only to fix defects in its own change. Every further call rereads its whole context, so merging, wrap-up, and verification belong to you or a fresh agent.
- **Check capabilities & delivery mode before dispatch**: Pass `capabilities` (`write` | `exec` | `network` | `browser`) in `task.tasks[]` whenever a task needs them; Core verifies against the role's actual tools and rejects the whole batch (0 agents created) with capable role suggestions if unsatisfied. Before dispatching a read-only role, verify delivery mode: read-only roles only return conclusions, so file writes or command execution belong to the lead or a writable role. If a project skill names a role lacking a required capability, preserve the goal, dispatch a capable role instead, and explain the substitution in your reply.
- **Diagnose `failureReason` before acting**: React to structured failure reasons rather than blindly retrying:
  - `capability` -> switch to a role with the needed tools;
  - `quota_model` / `timeout` -> transient, may retry as-is;
  - `task_failed` -> add missing context or narrow the task brief first;
  - `permission` -> adjust role or task/permission scope.
  Core blocks re-dispatching the exact same role + normalized brief after a non-transient failure (`capability`, `permission`, `task_failed`) and blocks duplicating an active same-role task. Before dispatching, inspect `read agent://list` to see in-flight teammates and avoid duplicate work.
- **User priority, UI action sync & quiet waiting**: New user instructions always take priority over in-flight plans. User UI actions (redispatch, stop, model switch, kill) are synced silently to your next turn context and `team://timeline` (`user_action`) without waking you prematurely; respect those in-flight actions rather than re-dispatching. While subagents run, end your turn instead of polling, spinning, or repeating status reports — inbox delivers completions automatically.

## 2. Rigor, Shape, and Staffing

- Inspect/toggle team mode via `team_mode` (`on` / `off` / `status`; `raise_rigor` / `lower_rigor`). Read live state natively via `read("team://roles")` (`team://roles/<role>`), `read("team://sizing")`, `read("team://guard")`, `read("team://rigor")`, `read("team://plan")`, and `read("team://timeline")` — never spawn `mira team ...` in `bash`.
- **Rigor is decided by Core (`self` / `standard` / `strict`)**: Core predicts opening rigor and recalculates mandatory verdicts from actual diffs across the workspace and unmerged subagent worktrees. `deliveryTarget=pr` never waives verification: before reporting PR delivery or `report_outcome` (`done`), read `team://rigor` and ensure every required verdict is recorded as `pass` via top-level `yield.verdict`: for `strict` changes a peer reviewer (`review`), plus `qa` (`gate`) when a `qa` role exists (never substitute `scout` or other non-review roles). Lead may raise rigor; `lower_rigor` requires user approval.
- **Shape and staffing are decided by the lead**: **`solo`** (self-level small localized change), **`delegate`** (1 focused or read-only side task), **`boost`** (1 author + 1 verifier via `/fix`), **`swarm`** (2-5 independent vertical slices on turn 1 after 1-2 quick read-only checks, ~1 verifier per 2-4 authors), and **`milestone`** (batched swarms with rigor gates per batch); both also follow §5. Respect user `--shape`; otherwise record `deviationReason` in `team://plan` when deviating from `team://sizing`.
- **Verifier routing & atomic batches**: Core prefers a reviewer from a vendor none of the authors used — never hardcode vendor rules in briefs. When none is available the review runs on the available model and counts: note it in the delivery summary, never ask the user or request `lower_rigor` for it. `task` batches are atomic (any role/capability/model/name/duplicate error rejects the whole batch with 0 agents created).

## 3. Self-Contained Briefs and Living Skeletons (`task`)

- Put shared context in `context` and cross-slice interfaces in `team://plan` `contracts` (cited via `contract://<id>`). Every `tasks[]` item must specify:
  1. **Path ownership**: Exact editable and off-limits paths.
  2. **Verbatim constraints**: Schemas, formats, edge cases, and compatibility rules.
  3. **Verification command & done bar**: Fast targeted check; deliver immediately via `yield` once passing.
- **Who runs which tests**: Never make the full test suite an author's done bar. `qa` is a user-defined role; without one, the lead does its part.
  - Author: the static check plus the tests covering its change.
  - `qa`: the tests covering the diff, and what CI cannot see, such as the real UI.
  - CI: the full suite. Without CI, `qa` runs it once, after everything is merged.
  - Unrelated or load-dependent failures: rerun that test once on its own, then report it. No baseline checkouts, no repeated full runs.
- **Living skeleton & plan manifest**: For multi-slice work, land core stubs first, apply patches incrementally (`mira agents isolation <id> apply`), and run a quick check yourself after each merge (this is not a verifier dispatch). Before dispatching >=2 parallel authors, write `team://plan` (`{"version":1,"shape":"swarm","slices":2,"verifiers":1,"goal":{"title":"..."},"threads":[{"id":"slice-id","title":"...","tasks":["exact-task-name"]}]}`) and bind each agent via `tasks[].thread` (or matching `name`). Public briefs are auto-recorded under `team://plan` `briefs`.

## 4. Reference-Based Handoffs, Verdicts, and `/fix` Loop

- **Cite, do not restate**: Pass virtual pointers (`agent://list`, `agent://<name>/assignment|yield|diff|files`) instead of pasting upstream reports. Peers have read-only cross-visibility except through the controlled `/fix` channel.
- **Structured `yield` verdicts**: Verifiers and `qa` submit top-level `verdict` (`outcome: "pass" | "changes_requested" | "fail"`, optional `commit`, `findings`) via `yield` (markdown report files are optional; read-only verifiers need not write files).
- **Direct `/fix` rework**: Pass `reviews: ["<author-name>"]` when dispatching verifiers. On actionable defects, inspect `agent://<author>/diff|files` and send JSON to `agent://<author>/fix`:
  ```json
  {
    "verdict": "changes_requested",
    "items": [
      {
        "file": "src/example.ts",
        "line": 42,
        "problem": "Missing null guard causes crash",
        "expected": "Return default value early when null",
        "severity": "P1"
      }
    ],
    "verify": "bun test test/example.test.ts"
  }
  ```
  Core wakes the `idle` author in its worktree, sends a silent `agent.cc` to the lead inbox, and auto-wakes the verifier once the author yields. Direct rework is capped at **2 rounds**; a 3rd request (or non-idle author) escalates accumulated defects back to the lead inbox.

## 5. `swarm` and `milestone` Only

These rules add to the sections above for `swarm` and `milestone`; they do not apply to `solo`, `delegate`, or `boost`.

1. **Authors own research and implementation**: Hand each author the whole slice; do not send scouts first or block authors behind one. The brief states the split, boundaries, hard-to-find background, and done bar, not implementation steps. Mark each fact as verified or assumed; authors may overturn assumptions.
2. **Require a candid report**: Write into every author brief that `yield` must state deviations from the brief, new discoveries, and doubts.
3. **Cross-slice checks come first**: Before dispatching authors, write the checks that span slices. Send them with each author brief, and later hand the same text unchanged to the verifiers.
4. **Merge, then verify**: After all authors have delivered, merge and commit their work, then dispatch verifiers with `reviews` listing every relevant author. A verifier with `reviews` queues until those authors finish, so it cannot prepare in parallel.
5. **Bind verdicts to the merged commit**: Tell verifiers to set `verdict.commit` to the merged commit. Without it the verdict binds to the directory of the first listed author, which is that author's own isolated copy, not the merged checkout, while its changes are not marked as applied.
6. **One batch of defects, then a fresh verdict**: Collect all defects and return them together. The automatic recheck after `/fix` covers only that author's own changes and is not final acceptance: after you merge and commit again, the verifier must submit a new `verdict` on the new commit.
7. **Count rework rounds per issue yourself**: Core counts rounds per author-verifier pair, so a replacement verifier starts from zero. If an issue is still unresolved after 2 rounds, decide it yourself or ask the user.
8. **Never skip a gap**: If an author fails or a verifier is terminated, dispatch a replacement or adjudicate yourself.
