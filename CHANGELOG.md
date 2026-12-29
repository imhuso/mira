# Changelog

Notable changes to Mira are recorded here, in the style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The list of changes in each release is in its [GitHub Release notes](https://github.com/imhuso/mira/releases), which `bun run release beta` and `bun run release stable` create.

## [Unreleased]

This is the first public version of Mira. Changes made before it are not listed.

### Changed

- The permission mode has its own shortcut, `Mod+Shift+P`, which you can change in Settings. `Shift+Tab` now only changes the thinking effort. The shortcut skips modes the runtime does not support and never enters Turbo. Every switch can be undone, and a failed one is rolled back and reported.
- Merges and high-risk operations can only be approved with the button on the card, not with a shortcut. Esc no longer denies an approval while you have unsent text.
- Code blocks ask before they run a dangerous or multi-line command.
- The command palette shows what a Core command does, has a button to copy its CLI form, and asks before it runs a command that is hard to undo, lowers protection or widens access.

### Fixed

- macOS: switching to another version registers the background service again, so the system does not hold the new version to the old one's launch restrictions.
