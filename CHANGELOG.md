# Changelog

Notable changes to Mira are recorded here, in the style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The list of changes in each release is in its [GitHub Release notes](https://github.com/imhuso/mira/releases), which `bun run release beta` and `bun run release stable` create.

## [Unreleased]

This is the first public version of Mira. Changes made before it are not listed.

### Added

- Antigravity: when the `agy` command is missing, Mira can download, verify and install it, from **Add provider** or the runtime settings.
- Antigravity: the model settings show which account is signed in.
- Debug log: turn it on in **Settings → About**, make a problem happen, and copy the log to report it. It is off by default, does not record conversations, and is not saved to disk. Also available as `mira debugLog set on` and `mira debugLog show`.
- Automations: the run history also shows when an automation was turned on or off, and by what. `mira automation get` includes the same record.

### Changed

- Images the agent reads show as thumbnails in the conversation, without opening the step first. Click one to enlarge it.
- The permission mode has its own shortcut, `Mod+Shift+P`, which you can change in Settings. `Shift+Tab` now only changes the thinking effort. The shortcut skips modes the runtime does not support and never enters Turbo. Every switch can be undone, and a failed one is rolled back and reported.
- Merges and high-risk operations can only be approved with the button on the card, not with a shortcut. Esc no longer denies an approval while you have unsent text.
- Stopping a reply with Esc now takes two presses; the first one shows a hint. The stop button still works at once. Either way, queued messages go back to the input box in front of what you are typing.
- Reverting to an earlier message also stops the agents and background jobs of that conversation, cancels a pending automatic retry, and puts queued messages back in the input box. `mira session rollback --keepWork` leaves them alone.
- Code blocks ask before they run a dangerous or multi-line command.
- The command palette shows what a Core command does, has a button to copy its CLI form, and asks before it runs a command that is hard to undo, lowers protection or widens access.

### Fixed

- Images the agent read earlier show as images again after a conversation is reloaded, not as raw text.
- Autopilot: turning off **Take new issues** now also holds for an outside AI that drives the run. It is told at once, whatever events it waits for, and Mira refuses new issues it tries to start or add until you turn the switch back on.
- Updates: checking a new version before switching no longer continues subagents, inbox messages or hosted projects in a second copy, which could make the check time out and the update fail.
- Updates: Mira shows when it is checking the new version and announces the restart only after the check passes. A failed update stays visible in the sidebar with its reason and a retry.
- Antigravity: signing in and out from the model settings works. When it cannot finish, Mira says what to do and gives the command to run, for PowerShell on Windows.
- Windows: `agy` is found in its default install folder without restarting Mira.
- macOS: switching to another version registers the background service again, so the system does not hold the new version to the old one's launch restrictions.
