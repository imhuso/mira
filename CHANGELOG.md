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
- Plugins: private plugins, which run from a folder on this computer, have their own filter and badge. Their cards show the folder, and you can open it, copy its path, or reload the plugin after changing its code.
- Plugins can bring their own languages. Texts are English by default, and Mira shows the interface language when the plugin has it. See [docs/plugins.md](docs/plugins.md).

### Changed

- Agent teams: Mira now ships five roles: `task`, `scout`, `reviewer`, `security-reviewer` and `sonic`. The built-in `qa` and `browser` roles are gone; roles you defined yourself, including your own `qa`, keep working. To keep using them, create a role with that name in **Settings**. The browser tool is still available, and `/browser` now uses any role that has it.
- Agent teams: merges need no review verdict by default (`team.rigor.default` is now `self`). Risk labels, strict rules and destructive SQL still require a review. Run `mira config set team.rigor.default standard` for the previous behavior. Without a `qa` role, a reviewer's verdict counts instead.
- Tool steps: tools such as `run_command`, `list_dir` and `write_to_file` show a readable name in the interface language instead of their internal name.
- Background reports: a finished command shows its result, output and duration, with the command itself folded away. Reports of the same command are grouped. Notices about the browser, Issues, contracts, decisions, proposals and worktrees follow the interface language.
- Plugin settings: each field is saved on its own, so saving one keeps unsaved text in the others. Enter saves and Esc undoes. A stored key is never shown, only that it is set.
- Plugins: `readme` is now an English string, with other languages in `locales`. A plugin that still uses `{ zh, en }` loads, but its guide is not shown.
- Images the agent reads show as thumbnails in the conversation, without opening the step first. Click one to enlarge it.
- The permission mode has its own shortcut, `Mod+Shift+P`, which you can change in Settings. `Shift+Tab` now only changes the thinking effort. The shortcut skips modes the runtime does not support and never enters Turbo. Every switch can be undone, and a failed one is rolled back and reported.
- Merges and high-risk operations can only be approved with the button on the card, not with a shortcut. Esc no longer denies an approval while you have unsent text.
- Stopping a reply with Esc now takes two presses; the first one shows a hint. The stop button still works at once. Either way, queued messages go back to the input box in front of what you are typing.
- Reverting to an earlier message also stops the agents and background jobs of that conversation, cancels a pending automatic retry, and puts queued messages back in the input box. `mira session rollback --keepWork` leaves them alone.
- Code blocks ask before they run a dangerous or multi-line command.
- The command palette shows what a Core command does, has a button to copy its CLI form, and asks before it runs a command that is hard to undo, lowers protection or widens access.
- Browser: the agent's actions on web pages are faster and return less text. It also waits for a save to finish, and says so when a page may still be changing.
- Browser: saved profiles now open in the browser inside the desktop app by default, with separate sign-ins per profile. Existing sign-ins are carried over once, and each profile can be switched to **External** in Settings or with `mira browser profile host set`. The browser panel shows which browser a tab uses. Packaged apps for Windows and Linux encrypt the embedded browser's saved cookies; the system may ask for permission, and going back to an older version can lose those sign-ins. See [docs/browser.md](docs/browser.md).

### Fixed

- macOS: Mira no longer asks for the keychain password ("Mira Safe Storage") after every update. The embedded browser's saved cookies are no longer encrypted on macOS, so you need to sign in to websites there once more. API keys stay in the keychain.
- To-do list: when a conversation stops, the task in progress shows as paused instead of spinning. It spins again when work resumes.
- iPhone: the close button of the image viewer is no longer hidden under the status bar. Tapping next to the image also closes it, on every device.
- Images the agent read earlier show as images again after a conversation is reloaded, not as raw text.
- Autopilot: turning off **Take new issues** now also holds for an outside AI that drives the run. It is told at once, whatever events it waits for, and Mira refuses new issues it tries to start or add until you turn the switch back on.
- Updates: checking a new version before switching no longer continues subagents, inbox messages or hosted projects in a second copy, which could make the check time out and the update fail.
- Updates: Mira shows when it is checking the new version and announces the restart only after the check passes. A failed update stays visible in the sidebar with its reason and a retry.
- Antigravity: signing in and out from the model settings works. When it cannot finish, Mira says what to do and gives the command to run, for PowerShell on Windows.
- Windows: `agy` is found in its default install folder without restarting Mira.
- macOS: switching to another version registers the background service again, so the system does not hold the new version to the old one's launch restrictions.
- Browser: in the embedded browser, sign-in pop-ups and links that open a new window now open as tabs. Sites there can no longer use your location, camera, microphone or notifications.
- Browser: a pop-up that is blocked or cannot load now shows the reason and a retry button instead of an empty new tab.
- Browser: restoring a profile snapshot also brings back the data sites keep in `localStorage`. Before, it was cleared, and some sites asked you to sign in again.
- Browser: the address bar is cleared when you close the last tab, and clicks no longer time out on pages that have not been drawn yet.
- Browser: in a medium or narrow window the browser panel no longer opens by itself over the approval buttons. The attention dot still shows, and you can open the panel by hand.
- Browser: Chrome no longer asks for access to Google sites on its own behalf, and tabs left open after a run ends no longer raise approval cards. Their new sites are refused until the next run asks.
