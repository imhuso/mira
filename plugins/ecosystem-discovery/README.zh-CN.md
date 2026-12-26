# 外部生态发现（`ecosystem-discovery`）

只读发现本机其他编码工具已有的技能（`SKILL.md`）、MCP 服务配置，以及代码仓库各级目录中的 `AGENTS.md` 项目指令。可以直接在 Mira 里查看、按需开关和调用，不需要复制、转换或移动任何文件。

> [!IMPORTANT]
> 本插件有严格的安全边界：用户主目录下的全局配置默认可用；项目仓库里的 MCP 配置（例如 `<repo>/.mcp.json`、`<repo>/.cursor/mcp.json`）要经过 Mira 的工作区指纹信任确认，未经明确信任不会启动进程，也不会连接服务。

## 扫描范围

1. **项目指令链（`AGENTS.md`）**
   - 从当前 Git 仓库根目录到工作子目录逐级收集 `AGENTS.md`，自动作为会话上下文注入。
2. **通用智能体技能目录**
   - `~/.agents/skills/*/SKILL.md` 和 `<repo>/.agents/skills/*/SKILL.md`
3. **Claude 技能与已启用插件的技能**
   - `~/.claude/skills/*/SKILL.md`、`<repo>/.claude/skills/*/SKILL.md`，以及 `~/.claude/plugins` 下已启用插件自带的 `skills/*/SKILL.md`
4. **Claude 和 Cursor 的 MCP 服务**
   - `~/.claude.json`，以及 `~/.claude/plugins` 下已启用插件里的 `.mcp.json`（默认沿用来源工具的启用和停用设置，可随时在 Mira 中改）
   - `~/.cursor/mcp.json`
   - 仓库内的 `<repo>/.mcp.json` 和 `<repo>/.cursor/mcp.json`（受工作区信任确认保护）
5. **执行引擎内置的技能与 MCP**
   - 只读接入当前执行引擎内置的全局技能和 MCP 配置。

## 设置

在 **配置** 页中可以分别开关每个来源：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `agentsMd` | `true` | 自动加载工作区的 `AGENTS.md` 上下文文件 |
| `agentsSkills` | `true` | 扫描 `~/.agents/skills` 和 `<repo>/.agents/skills` |
| `claudeSkills` | `true` | 扫描 `~/.claude/skills`、`<repo>/.claude/skills` 以及已启用的 Claude 插件技能 |
| `runtimeSkills` | `true` | 导入当前执行引擎内置的技能目录 |
| `claudeMcp` | `true` | 自动发现 `~/.claude.json`、已启用的 Claude 插件和项目 `.mcp.json` 中的 MCP 服务 |
| `cursorMcp` | `true` | 自动发现 `~/.cursor/mcp.json` 和项目 `.cursor/mcp.json` 中的 MCP 服务 |
| `runtimeMcp` | `true` | 导入当前执行引擎的全局 MCP 配置 |
