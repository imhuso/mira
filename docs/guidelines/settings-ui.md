# Settings pages

Rules for every page in Settings, including pages added by plugins. They add to the rules for all screens in [ui.md](ui.md); read both before adding or changing a page. `bun run check` enforces the rules marked with ✓.

## Layout

- Build pages from `apps/desktop/src/components/settings/settings-layout.tsx`: `SettingsSection`, `SettingsCard`, `SettingsRow`, `SettingsDisclosure` and `SettingsNotice`. Do not write the card styles again. ✓
- Use the controls in `components/ui/`: a switch for on/off, a segmented control for two to four short choices, a select for more. ✓ (native controls)
- A row has its name and one short hint on the left, and its control on the right.
- A hint says what happens to the user's things, in one sentence. Leave it out if the name is enough.
- Put what people come for first. Order lists by what matters, such as size or date, not by the order in the code.
- Fold with `SettingsDisclosure`.

## Controls

- Show a control only when it has an effect. If it is disabled, say why.
- One primary button per section, named after what it does.
- Changes that are safe apply at once, without a save button.
