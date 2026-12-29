# Changelog

Notable changes to Mira are recorded here, in the style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The list of changes in each release is in its [GitHub Release notes](https://github.com/imhuso/mira/releases), which `bun run release beta` and `bun run release stable` create.

## [Unreleased]

This is the first public version of Mira. Changes made before it are not listed.

### Added

- Antigravity: when the `agy` command is missing, Mira can download, verify and install it, from **Add provider** or the runtime settings.
- Antigravity: the model settings show which account is signed in.

### Fixed

- Antigravity: signing in and out from the model settings works. When it cannot finish, Mira says what to do and gives the command to run, for PowerShell on Windows.
- Windows: `agy` is found in its default install folder without restarting Mira.
- macOS: switching to another version registers the background service again, so the system does not hold the new version to the old one's launch restrictions.
