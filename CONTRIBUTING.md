# Contributing to Mira

Issues and pull requests are welcome in English or Chinese.

## Before you start

- For anything beyond a small fix, open an issue first and wait for a maintainer to agree on the approach. Maintainers can open a pull request for their own work without an issue.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- Contributions are accepted under the repository's [MIT License](LICENSE).

## Set up

Mira is cross-platform. What is verified differs by system:

| System | Verified |
| --- | --- |
| macOS, Apple silicon | Development, the full checks and tests, and the package. |
| Windows x64 | In CI: a subset of platform tests, and building and installing the package and self-checking its Core. |
| Linux x64 | In CI: a subset of platform tests, and building the AppImage and `.deb`, installing the `.deb` in a clean Ubuntu 22.04 container and self-checking the Core from both. |

The platform tests are in [`pr.yml`](.github/workflows/pr.yml) and the package builds in [`package.yml`](.github/workflows/package.yml). Nobody has yet opened the desktop window from a Windows or Linux package or run a full agent session there.

You need [Bun](https://bun.sh) 1.4.4, Node.js 24 and ripgrep.

```bash
bun install --frozen-lockfile
bun run check   # types, dependency rules, lint, design rules
bun run test
```

To develop or package the desktop app locally:

```bash
bun run desktop:dev      # isolated instance with its own data
bun run build:electron   # outputs to apps/desktop/dist/electron-release/
```

## Where a change belongs

| Directory | What it holds |
| --- | --- |
| `apps/` | The desktop app, the Core service with the `mira` CLI, and the iOS app |
| `packages/` | Contracts (`*-api`, types only), the plugin `kernel`, and the use cases in `app` |
| `adapters/` | Code that knows an external system, such as an agent runtime or a database |
| `plugins/` | Bundled plugins; `plugins/all` collects them for the app entry points |

The rules that most often affect a review (`bun run check` enforces the dependency ones):

- Dependencies only point downward. Upper layers use contracts and do not import adapters.
- Plugins never import each other. They cooperate through services.
- A feature for one specific tool, service or personal workflow is an optional plugin that is off by default. It does not add code to the core or the desktop app.
- Every operation in the UI is also a command, so it works from the `mira` CLI.
- User-facing text uses i18n catalogs (`apps/desktop/src/locales/`, `packages/app/src/locales/`, or typed locale maps in plugins) rather than inline locale flags/branching (`isEn`, `isZh`, `language === "en"`). Model-facing prompts, hooks, and tool outputs are English-only. `bun run check` enforces both.
- A change to documented behavior updates the documentation in the same pull request.
- The UI follows [docs/guidelines/ui.md](docs/guidelines/ui.md). Settings pages also follow [docs/guidelines/settings-ui.md](docs/guidelines/settings-ui.md).

## Pull requests

1. Fork the repository and create a branch.
2. Use a [Conventional Commits](https://www.conventionalcommits.org/) title, such as `fix: keep the draft when switching threads`.
3. Complete the **Architecture** section of the template. CI fails if a line is empty.
4. Wait for the checks. Workflows from first-time contributors start after a maintainer approves them.
5. A maintainer reviews every pull request, including those written with AI tools, and merges it by squash. New commits need a new review.

Linking an issue is optional when none exists for the work. If one does, link it in the pull request, and claim it before you start when you work on a branch of this repository, so that nobody does the same work twice. The checks cannot detect a missing link. When a pull request from a branch of this repository links an issue with `Closes #N` or `Refs #N`, its claim (`refs/claims/issue-N`) must name that branch: every closed issue, or at least one referenced issue when none is closed. Pull requests from forks are not affected.

You are responsible for everything you submit, including generated code. Do not include credentials, personal data or code you cannot license.

## Releases

Maintainers publish releases. Each version is built once: it is published as a prerelease, and making it stable only changes the marks of its GitHub Release. The stable version is the very file that was tried out.

`bun run release status` shows the published versions and what `main` has that no release contains. Then either:

- `bun run release stable` releases what is new on `main` and makes it stable in one go. With nothing new, it makes the newest prerelease stable.
- `bun run release beta` publishes a prerelease to try through **Settings → General → Updates** on the beta channel. `bun run release stable` makes it stable afterwards; name a tag (`stable vX.Y.Z`) if `main` has moved on since.

Every release takes the next version number, so stable versions may skip numbers. `bun run release withdraw <tag>` stops offering a release. Installed copies keep running it, so release a fixed version as well. If a command stops while GitHub is building, continue with `bun run release verify <tag>`.
