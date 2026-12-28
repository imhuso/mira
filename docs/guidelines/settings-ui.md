# Settings pages

Rules for every page in Settings, including pages added by plugins. Read this before adding or changing one. `bun run check` enforces the rules marked with ✓.

## Layout

- Build pages from `apps/desktop/src/components/settings/settings-layout.tsx`: `SettingsSection`, `SettingsCard`, `SettingsRow`, `SettingsDisclosure` and `SettingsNotice`. Do not write the card styles again. ✓
- Use the controls in `components/ui/`: a switch for on/off, a segmented control for two to four short choices, a select for more. ✓ (native controls)
- A row has its name and one short hint on the left, and its control on the right.
- Put what people come for first. Order lists by what matters, such as size or date, not by the order in the code.

## Show less

- Fold what is rarely needed: advanced options, fixed rules, long lists, empty categories. Say what is inside the fold.
- Leave out zeros and empty values. "57 MB freed" is better than "57 MB freed · skipped 0 · failed 0".
- Never fold or hide an error, a permanent deletion, or something that waits for the user.
- Show a control only when it has an effect. If it is disabled, say why.

## Words

- Write for someone who does not know the code. No file names, folder patterns, database terms or raw errors.
- A hint says what happens to the user's things, in one sentence. Leave it out if the name is enough.
- Use the same word for the same thing on every page, in both languages.

## Actions

- One primary button per section, named after what it does.
- Changes that are safe apply at once. Ask before anything that deletes data or lowers protection, and show exactly what is affected.
- Ask once. If the details are already on screen, the button there is the confirmation.
- Work that can take more than a second shows progress. If it can take longer than ten seconds, say so, and let the user leave.
- Every page handles loading, empty, failed (with a retry) and disconnected.

## Before you open a pull request

Look at the page with realistic data, including long lists and zeros:

- 1280×900 and 390×844, without sideways scrolling
- light and dark
- Chinese and English
- keyboard only: every control can be reached and has a name

Add screenshots to the pull request.
