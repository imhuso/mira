# User interface

Rules for every screen, panel, dialog and card, including those added by plugins. Settings pages also follow [settings-ui.md](settings-ui.md).

## Show less

- Decide for each block how often people need it. What they came for is open; what they rarely need is folded by default.
- Fold history, logs, records of automatic work, advanced options, fixed rules, technical details, long lists and empty categories.
- A folded block takes one line, and that line is useful on its own: the latest entry, a count or the current value. "Latest: automatic cleanup, 57 MB freed" is better than "Show history".
- Anything that grows over time has a limit on what is stored and on the height it takes when open.
- Leave out zeros and empty values. "57 MB freed" is better than "57 MB freed · skipped 0 · failed 0".
- Never fold or hide an error that needs action, a permanent deletion, or something that waits for the user.

## Words

- Write for someone who does not know the code. No file names, folder patterns, database terms, JSON or raw errors.
- Use the same word for the same thing on every screen, in both languages.

## Actions

- Ask before anything that deletes data or lowers protection, and show exactly what is affected. Ask once: if the details are already on screen, the button there is the confirmation.
- Work that can take more than a second shows progress. If it can take longer than ten seconds, say so, and let the user leave.
- Handle loading, empty, failed (with a retry) and disconnected.

## Before you open a pull request

Look at the screen with realistic data, including long lists and zeros:

- 1280×900 and 390×844, without sideways scrolling
- light and dark
- Chinese and English
- keyboard only: every control can be reached and has a name

Add screenshots to the pull request.
