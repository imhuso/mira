# Contributing to Mira

Issues and pull requests are welcome in English or Chinese.

## Before you start

- For anything beyond a small fix, open an issue first and wait for a maintainer to agree on the approach.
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

The platform tests are in [`platform.yml`](.github/workflows/platform.yml) and the package builds in [`package.yml`](.github/workflows/package.yml). Nobody has yet opened the desktop window from a Windows or Linux package or run a full agent session there.

You need [Bun](https://bun.sh) 1.4.4, Node.js 24 and ripgrep. Building the desktop app also needs Rust 1.93.1.

```bash
bun install --frozen-lockfile
bun run check   # types, dependency rules, lint, design rules
bun run test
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
- A change to documented behavior updates the documentation in the same pull request.

## Pull requests

1. Fork the repository and create a branch.
2. Use a [Conventional Commits](https://www.conventionalcommits.org/) title, such as `fix: keep the draft when switching threads`.
3. Complete the **Architecture** section of the template. CI fails if a line is empty.
4. Wait for the checks. Workflows from first-time contributors start after a maintainer approves them.
5. A maintainer reviews every pull request, including those written with AI tools, and merges it by squash. New commits need a new review.

You are responsible for everything you submit, including generated code. Do not include credentials, personal data or code you cannot license.

## Releases

Maintainers publish releases. Every version is a beta first; a stable release is the code of a beta that has been tried out.

1. `bun run release status` shows the published versions and what `main` has that no release contains.
2. `bun run release beta` releases `main` as a beta. GitHub builds the packages, and the command ends once apps on the beta channel can update to it.
3. Install the beta through **Settings → General → Updates** and use it. If something is wrong, fix it on `main` and release the next beta.
4. `bun run release stable` releases the code of the newest beta as stable. Changes merged after that beta are not included.

`bun run release withdraw <tag>` stops offering a release. Installed copies keep running it, so release a fixed version as well. If a command stops while GitHub is building, continue with `bun run release verify <tag>`.
