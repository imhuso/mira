# <img src="apps/desktop/src-tauri/icons/icon.svg" width="28" height="28" alt="Mira logo" align="center" /> Mira

Mira is a cross-platform desktop workspace for coding agents. They write, review and test your code, and you decide how much they may do on their own.

**English** | [简体中文](README.zh-CN.md) | [Website](https://getmira.cv)

## Screenshot

![The Mira window with sample data: projects and threads on the left, a conversation in the middle, and a two-file diff open for review on the right](docs/assets/window-en.webp)

## What you can do

- **Put a team on a task.** In team mode a lead agent splits the work among agents such as coding, review and testing, and you can follow each of them.
- **Hand work off with Hosting.** Standard hosting answers questions and approvals in your sessions while you are away, and holds high-risk actions for you. Full hosting also picks up new tasks in the projects you choose, steered by an optional plugin or an external assistant.
- **Work from an issue board.** View, create, claim and start a project's issues, stored in GitHub or as Markdown files in the project folder.
- **Control permissions.** Choose Plan, Request Review, Default, Auto or Turbo for a session, and approve or deny the actions that need it.
- **Review changes in place.** Read diffs, comment on lines, then stage, discard or commit.
- **Choose your models.** Add your own provider or a compatible endpoint. API keys you enter are kept in the macOS keychain, encrypted for your user account on Windows, or stored in a keyring service on Linux.
- **Keep an eye on it from your iPhone.** A companion app connects to the computer running Mira over Tailscale or a local network. So far only the Mac setup is documented; Windows and Linux have not been tried. Remote access is off by default, and you [build the iOS app yourself](apps/ios/README.md).

## Platform availability

Mira is designed to be cross-platform. The Windows and Linux builds are early: they are packaged and checked automatically, but nobody has yet tried them by hand on a real desktop.

| Platform | Availability | Package | Notes |
| --- | --- | --- | --- |
| macOS 13 or later, Apple silicon | Supported | `.zip` | In-app updates. |
| Windows x64 | Early build | `.exe` installer | Not code-signed. Update by downloading again. |
| Linux x64, Ubuntu 22.04 or later | Early build | `.AppImage`, `.deb` | Saving API keys needs `secret-tool` and a keyring service. Update by downloading again. |
| macOS, Intel | No package, not verified | | |

Agents run shell commands with `/bin/sh` on macOS and Linux. On Windows they use PowerShell 7 if it is installed, otherwise the built-in Windows PowerShell 5.1; Git Bash and WSL are not needed.

## Install

Mira does not include a model: bring your own account or API key.

Download the package for your system from [GitHub Releases](https://github.com/imhuso/mira/releases). If no release is listed yet, build from source. You can first [verify the download](SECURITY.md#verifying-a-download).

### macOS

Unzip the download, move `Mira.app` to Applications and open it.

The app is signed ad hoc and is **not notarized by Apple**, so macOS blocks it the first time and says it cannot verify the app. If you trust the download, open **System Settings → Privacy & Security** and choose **Open Anyway**.

### Windows

Run the `.exe` installer. It is not code-signed, so SmartScreen may warn you. If you trust the download, choose **More info → Run anyway**.

### Linux

Install the `.deb`, which also installs `secret-tool`:

```bash
sudo apt install ./Mira-vX.Y.Z-linux-x64.deb
```

Or make the AppImage executable and run it:

```bash
chmod +x Mira-vX.Y.Z-linux-x64.AppImage
./Mira-vX.Y.Z-linux-x64.AppImage
```

AppImage users install `secret-tool` themselves (`libsecret-tools` on Ubuntu). To save API keys, a keyring service such as GNOME Keyring or KWallet must also be running. Without these, Mira keeps keys in memory only, says so, and loses them when it closes.

In-app updates work on Apple silicon Macs only. They come from this repository's GitHub Releases over HTTPS and are checked against the SHA-256 in the release manifest. They are not signed, so their safety depends on the security of the repository. On Windows and Linux, download the new package and install it yourself.

### Build from source

You need [Bun](https://bun.sh) 1.4.4, Node.js 24, ripgrep and Rust 1.93.1.

```bash
git clone https://github.com/imhuso/mira.git
cd mira
bun install --frozen-lockfile
```

On Linux, first install the build packages (Ubuntu names):

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev patchelf
```

Then build for your system:

```bash
# macOS
bun run build:desktop

# Windows
bun run build:sidecar
bun run --cwd apps/desktop tauri build --bundles nsis

# Linux
bun run build:sidecar
NO_STRIP=true bun run --cwd apps/desktop tauri build --bundles appimage,deb
```

The output is under `apps/desktop/src-tauri/target/release/bundle/`: `macos/` on macOS, `nsis/` on Windows, and `appimage/` and `deb/` on Linux. See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and tests.

## First steps

1. **Add a model.** Open **Settings → Model services** and add a provider.
2. **Open a project.** Add a local folder to the project list.
3. **Start a session.** Choose **New thread** and describe what you want.

The installed macOS app also puts a `mira` command in `~/.local/bin`, unless something else already uses that name. Reopen your terminal if the command is not found. The Windows and Linux packages do not install a `mira` command yet.

```bash
mira workspace add ~/code/my-app
mira session create ~/code/my-app
mira session prompt <session-id> "Add a test for the login form"
```

Run `mira session list` to see your sessions. Actions in the app are also available as commands.

## Plugins

Built in:

- Model sources: custom providers, and models from the agent runtime
- File-based project memory
- Issue board, with GitHub Issues and local Markdown issues
- Web search
- Discovery of skills, MCP servers and `AGENTS.md` files that other coding tools already have on your computer
- Privacy rules that detect secrets and personal data for redaction, plus optional name and address recognition (Apple silicon Macs only)

Optional plugins are in [imhuso/mira-plugins](https://github.com/imhuso/mira-plugins). Install them in **Settings → Plugins → Install plugin**; see [Plugins](docs/plugins.md) for details. Plugins run with the same access as Mira, so install only plugins you trust.

## Tech stack

- Desktop shell: Tauri 2 and Rust, not Electron
- Interface: TypeScript, React 19, Vite and Tailwind CSS 4
- Core and the `mira` command: TypeScript on Bun, compiled into one executable
- Local data: SQLite

## How it is built

- A local Core service does the work, and both the app and the CLI talk to it.
- The agent runtime sits behind an adapter. PI is the default, and the layers above do not depend on it.
- Layers depend only downward and communicate through contracts.
- Capabilities outside the kernel are added as plugins.

Details are in [CONTRIBUTING.md](CONTRIBUTING.md#where-a-change-belongs).

## Documentation

- [Plugins](docs/plugins.md)
- [Remote access and device pairing](docs/remote.md)

## Status

Mira is in early development.

## Contributing

Issues and pull requests are welcome in English or Chinese. Read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Security

Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Copyright (c) 2026 The Mira authors. Third-party components keep their own licenses; the notices ship with the app.
