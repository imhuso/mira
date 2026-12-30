# Task Flow

Run deterministic follow-up actions when something finishes, without keeping a session open.

- A rule combines a **trigger** (`on`), optional **conditions** (`when`), and one or more **actions** (`do`).
- Triggers and conditions are contributed by plugins through the `flow.trigger` and `flow.condition` extension points.
- Actions are ordinary commands marked with `automationAction: true` and always run through the normal command dispatch path with safeguard checks enforced.
- Rules, pending occurrences, handled keys, and evaluation logs survive restarts. Missed events during downtime are recovered by scanning current state on startup and every 60 seconds while active rules exist.
- Includes the built-in `session.finished` trigger (successful finishes only: `done` or `can_close`) and the `flow.notify` action command.
- A running rule cannot be cancelled; waiting, blocked, retry-wait, and failed rules can be cancelled.
- Off by default. Enable it in **Settings → Plugins**, or run `mira plugin enable task-flow`.

CLI commands: `mira flow create`, `mira flow list`, `mira flow get <id>`, `mira flow cancel <id>`, `mira flow run <id>`, `mira flow check [id]`, `mira flow catalog`.
