# Local Issues

Stores issues directly as Markdown files inside the project directory—no GitHub connection or external service required.

## Where Data Is Stored

- **Git repositories**: `<repo-root>/.mira/issues/<number>-<title-slug>.md`. Linked worktrees share the same set of issues.
- **Plain directories (non-Git)**: `~/.mira/projects/<project-id>/issues/`.

Each file contains frontmatter metadata (number, title, status, labels, assignee, parent issue, dependencies, created and updated timestamps), the Markdown body, and comments appended under the literal `## 评论` heading (retained in Chinese because the plugin writes and parses this exact heading).

## Numbering and Statuses

- New issue numbers increment from the maximum existing number (`max + 1`). If multiple files in the directory share the same number, the list flags a numbering conflict while still allowing each file to be opened individually.
- Statuses are standardized as: **Ready**, **In progress**, **In review**, **Blocked**, **Done**.

## Claims

When the repository has a configured remote, claims are written to `refs/claims/local-<number>` refs to support multi-device collaboration. Projects without a remote use local claim records.

## Settings

| Setting | Description | Default |
| --- | --- | --- |
| Display name | Name shown in new comments and claim records | `本地用户` (literal default, meaning "local user") |
