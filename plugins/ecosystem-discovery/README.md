# Ecosystem Discovery (`ecosystem-discovery`)

Read-only discovery of existing skills (`SKILL.md`), MCP server configurations, and repository-hierarchy `AGENTS.md` project instructions from other coding tools on this machine. Inspect, toggle on demand, and invoke them directly in Mira without copying, converting, or relocating any files.

> [!IMPORTANT]
> This plugin enforces strict security boundaries: global configurations under your home directory are available by default; any MCP configuration inside a project repository (such as `<repo>/.mcp.json` or `<repo>/.cursor/mcp.json`) goes through Mira's workspace SHA-256 fingerprint trust gate and will never spawn processes or connect to servers without explicit trust.

## Scan Scope

1. **Project instruction chains (`AGENTS.md`)**
   - Collects `AGENTS.md` hierarchically from the current Git repository root to the working subdirectory and injects them automatically as session context.
2. **Generic agent skill directories**
   - `~/.agents/skills/*/SKILL.md` and `<repo>/.agents/skills/*/SKILL.md`
3. **Claude skills and enabled plugin skills**
   - `~/.claude/skills/*/SKILL.md`, `<repo>/.claude/skills/*/SKILL.md`, and `skills/*/SKILL.md` bundled inside enabled plugins under `~/.claude/plugins`
4. **Claude and Cursor MCP servers**
   - `~/.claude.json` and `.mcp.json` inside enabled plugins under `~/.claude/plugins` (automatically inherits default enable/disable preferences from the source tool and can be overridden anytime in Mira)
   - `~/.cursor/mcp.json`
   - Repository-level `<repo>/.mcp.json` and `<repo>/.cursor/mcp.json` (protected by the workspace trust gate)
5. **Runtime built-in skills and MCP**
   - Read-only bridge via the runtime contract for global skills and MCP configurations built into the active execution runtime.

## Settings

Toggle each source independently on the **Settings** tab:

| Field | Default | Description |
|---|---|---|
| `agentsMd` | `true` | Automatically load workspace `AGENTS.md` context files |
| `agentsSkills` | `true` | Scan `~/.agents/skills` and `<repo>/.agents/skills` |
| `claudeSkills` | `true` | Scan `~/.claude/skills`, `<repo>/.claude/skills`, and enabled Claude plugin skills |
| `runtimeSkills` | `true` | Import built-in skill directories from the active runtime |
| `claudeMcp` | `true` | Auto-discover MCP servers from `~/.claude.json`, enabled Claude plugins, and project `.mcp.json` |
| `cursorMcp` | `true` | Auto-discover MCP servers from `~/.cursor/mcp.json` and project `.cursor/mcp.json` |
| `runtimeMcp` | `true` | Import global MCP configuration from the active runtime |
