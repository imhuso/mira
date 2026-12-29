# Secretary continuity

Mira has one secretary for all projects. Its conversation can be replaced; its working state must not depend on the conversation.

## Rules

1. **One active conversation.** Desktop, CLI and remote channels share it. It does not change with the calendar day. Long conversations are compacted in place.
2. **Switch only when idle.** Starting a new topic or resuming an old conversation waits while the secretary is running a turn, waiting for an answer, or waiting for an approval. The user can choose to interrupt instead.
3. **Hand off before archiving.** The new conversation is saved together with a handoff before the old one is archived. If that fails, the old conversation stays active.
4. **Managed projects are independent of the conversation.** Autopilot runs, dispatches and schedules continue across a switch. Unresolved autopilot notices move to the new conversation.

## State

| State | Lifetime | Provided to the secretary |
|---|---|---|
| Project requirements, e.g. "do not merge yet" | Until the user removes them | Every turn |
| Work in progress and next steps | Until finished | Every turn |
| Handoff from the previous conversation | The new conversation | Every turn |
| Chat messages | The conversation, readable in history | Until compacted |

Requirements and tasks are stored in Core as notes. The secretary records them with its tools; `mira secretary note list`, `note save` and `note remove` do the same from the command line. Only a turn started by the user can add, change or remove a requirement.

Text taken from sessions or earlier messages is data, not a new instruction from the user.

## Workbench

The panel next to the conversation lists what waits for the user, the projects the secretary manages with their requirements, and other notes. Every note can be removed there. Several projects can be handed to the secretary at once: projects already on Autopilot only change their driver, the others start Autopilot.

## Knowledge of Mira

The secretary looks up settings with their current values, commands and plugins in the running Mira before it answers questions about Mira.

When the user asks, it can change notification and display settings itself, and turn a single notification channel on or off. For a temporary change, such as muting notifications for two hours, Mira restores the previous value on time. Each change is recorded in `mira secretary audit`. It can also run commands that are easy to undo: rename, pin, archive or restore a session, pin or rename a project, dismiss attention items, pause or resume all automations, and change how many issues a running autopilot handles. It does this only when asked, and only for projects it can see. A question about a setting gets an answer, not a change.

Enabling automations, deleting, installing updates, permissions, plugins, remote access, models and secrets stay with the user; the secretary gives the command instead.

## Attention order

User messages come first, then questions and approvals that block a project, then progress updates. A decision the secretary cannot make blocks only its own task.
