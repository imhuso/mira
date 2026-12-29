# 插件

[English](plugins.md) | **简体中文**

内置插件随 Mira 发布。外部插件由你安装到 `~/.mira/plugins/`，只在启用时运行。可选插件在 [imhuso/mira-plugins](https://github.com/imhuso/mira-plugins)。

**信任：** 外部插件在 Mira 内以你的用户权限运行，没有沙箱。请只安装你信任的插件。

## 安装、更新和卸载

在桌面应用中打开 **设置 → 插件 → 安装插件**。选择官方可选插件，或填写 GitHub 地址、git 地址或本地目录（以 `/` 或 `~` 开头）。安装后默认立即启用，不需要时先关闭 **安装后立即启用**。在插件详情页更新或卸载。

命令行方式：

```bash
mira plugin add imhuso/mira-plugins/<name> --enable   # GitHub 上的 owner/repo/plugin
mira plugin add <git-url> --path my-plugin            # 其他 git 仓库
mira plugin add ./my-plugin --enable                  # 本地目录
mira plugin update [id]                               # 更新一个或全部
mira plugin remove <id>                               # 保留设置和密钥
```

更新从 git 安装的插件会丢弃检出目录里的本地改动。新版本加载失败时，Mira 会退回上一版本。本地目录直接原地使用：改动后运行 `mira plugin update <id>`。远程设备只有在 `full` [权限档位](remote.md#command-scopes)下才能管理插件。

## 编写插件

在 `~/.mira/plugins/<id>` 生成起步代码，然后加载并启用：

```bash
mira plugin scaffold my-plugin --name "My Plugin" --template app   # 或 channel、content
mira plugin reload
mira plugin enable my-plugin
```

### 入口文件

Mira 按以下顺序查找入口：`mira-plugin.json` 的 `entry`，`package.json` 的 `mira.entry` 或 `main`，然后是 `index.ts`、`index.js`、`index.mjs`。入口的默认导出（或 `plugin` 导出）就是清单：

```ts
export default {
  id: "my-plugin",          // 必填，全局唯一
  api: "^1",                // 必填，兼容的宿主 API 范围
  name: "My Plugin",
  description: "What it does",
  version: "0.1.0",
  author: "You",
  requires: ["app"],        // 依赖的服务
  provides: [],             // 提供的服务
  extensionPoints: ["ui.page"],
  apply(ctx) {
    // 在这里注册贡献和服务
  },
};
```

可选字段还有 `readme` 和 `settings`（Zod schema，Mira 据此生成设置表单）。`readme` 可以是字符串，也可以是 `{ zh, en }`，只写一种语言也行：只有一种时直接显示，两种都有时跟随界面语言。

### 打包

从 git 安装插件时不会执行安装或构建。请提交包含全部依赖的单个 ESM 打包文件，并让入口指向它。`@mira/*` 契约包没有发布到 npm，也要打进去。

```bash
bun build src/index.ts --target=bun --outfile dist/index.js
```

### 上下文

| 方法 | 用途 |
| --- | --- |
| `ctx.provide(name, impl)` | 提供服务 |
| `ctx.service(name)`、`ctx.tryService(name)` | 获取服务；缺失时 `service` 抛错 |
| `ctx.contribute(point, item)` | 向扩展点贡献 |
| `ctx.contributions(point)`、`ctx.onContributionsChange(fn)` | 读取和订阅贡献 |
| `ctx.on(event, fn)`、`ctx.emit(event, payload)` | 订阅和发布事件 |
| `ctx.config`、`ctx.onConfig(fn)` | 读取和订阅设置；非法值回退默认值 |
| `ctx.onDispose(fn)` | 插件停止时清理 |

插件停止或失败时，它注册的内容全部撤销。插件之间不互相 import，只通过服务协作。

### 扩展点

| 扩展点 | 提供什么 |
| --- | --- |
| `runtime` | 智能体运行时 |
| `model.provider`、`model.provider.refreshHook` | 模型服务，以及刷新前的更新步骤 |
| `memory.provider` | 长期记忆后端 |
| `issue.provider` | 需求看板的需求来源 |
| `tool` | 给智能体的工具 |
| `command` | `mira` CLI 和命令面板里的命令。效果难以撤销，或者会降低保护、扩大访问范围时，设置 `destructive: true`，命令面板会先确认再执行 |
| `hook` | 会话和工具调用前后的检查；250 毫秒超时，默认出错放行 |
| `role` | 智能体角色 |
| `skill.source`、`context.source`、`mcp.source` | 技能、项目指令和 MCP 服务 |
| `automation.source` | 自动化的条目来源 |
| `change.check` | 改动风险闸门的额外检查 |
| `privacy.detector` | 出站敏感信息检测器 |
| `storage.area` | 存储占用统计与安全清理区域（上报占用、预览可清理与保留原因，并通过受保护的 `StorageFs` 执行清理） |
| `channel` | 消息通道 |
| `secretary` | 启用秘书 |
| `ui.page`、`ui.status`、`ui.composer.top`、`ui.content` | 声明式页面、状态项、会话上方横幅、聊天内容渲染 |
| `composer.completion` | 输入框打字时的补全提示 |
| `deeplink.handler` | `mira://plugin/<id>/...` 链接 |

类型定义在 `packages/*-api`。

### 应用服务

在 `requires` 中加入 `"app"`，再调用 `ctx.service("app").forPlugin(id)`，即可使用会话、工作区、存储、钥匙串密钥、定时任务（`every`）、通知和一次性模型调用。状态消息请用 `app.notify(...)` 发送，这样用户的通知设置才会生效。
