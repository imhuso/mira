# Browser

[中文](browser.zh-CN.md)

Mira has a browser that you and your agents share. A **browser profile** keeps its own sign-ins, so different profiles can use different accounts. A temporary tab saves nothing after you close it.

## Embedded and external

Saved profiles use the **embedded** browser inside the desktop app. Mira uses an **external** browser, a separate Chromium-based browser on the same computer, when:

- the profile is set to External, or
- no desktop app is connected, for example when you use only the command line.

The strip under a page shows which one the tab is using.

## Pop-ups and site permissions

In the embedded browser, a pop-up or a link that opens a new window becomes a new tab with the same profile, so sign-in windows work. When it closes, you return to the page that opened it. A page can have only a few pop-ups open at once.

If a pop-up cannot load, for example because the site is not approved, its tab shows the reason and a retry button.

Sites in the embedded browser cannot use your location, camera or microphone, or send notifications. They can go full screen inside the panel and copy to the clipboard.

## Choose the browser for a profile

Choose External if a site does not work or refuses sign-in in the embedded browser. In **Settings → Browser**, set the profile to **Automatic (recommended)** or **External**, or run:

```bash
mira browser profile host set <name> external
mira browser profile host set <name> auto
```

Close the profile's tabs first. For a project profile, run the command in the project folder. The setting can only be changed on the computer running Mira, not from a paired device.

## Sign-ins

Each profile keeps separate sign-ins, and so does each browser: signing in to a profile in one browser does not sign it in to the other. After switching you may need to sign in again.

The first time a profile that was used in an external browser opens in the embedded one, Mira tries once to bring its sign-ins over. If that fails, Settings shows a notice on the profile; choose **Sign in again**. Some sites ask you to sign in again even when the data was brought over.

Some sites use session cookies, which last only until the browser closes. Mira does not keep them after it restarts, so those sites ask you to sign in again.

On Windows and Linux, packaged desktop apps encrypt saved cookies on disk using your operating system's credential storage. Depending on the system, it may ask for permission to access that storage.

On macOS, saved cookies are not encrypted by Mira: anything that can read your user folder can read them. Encrypting them would make macOS ask for your keychain password after every update. API keys are still kept in the keychain.
