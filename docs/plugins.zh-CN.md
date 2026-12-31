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

可选字段还有 `readme` 和 `settings`（Zod schema，Mira 据此生成设置表单）。

### 语言

`name`、`description`、`readme` 和设置项的 `.describe()` 用英文写，其他语言放在 `locales` 里。Mira 按界面语言读取，缺少的文案显示英文：

```ts
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";

export default {
  // ...
  api: "^1.1",              // ctx.t 从宿主 API 1.1 开始提供
  name: en.name,
  description: en.description,
  locales: { en, "zh-CN": zhCN },
};
```

```json
{
  "name": "My Plugin",
  "description": "What it does",
  "settings": {
    "mode": { "label": "Mode", "description": "How it runs", "options": { "fast": "Fast" } }
  },
  "messages": { "synced": "Synced {{count}} items" }
}
```

语言包还可以带 `readme`。运行时显示的文案用 `ctx.t("synced", { count })` 读取，在显示时调用，切换语言才会生效。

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
| `ctx.t(key, params)` | 按界面语言读取插件自己的文案 |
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
| `command` | `mira` CLI 和命令面板里的命令。效果难以撤销，或者会降低保护、扩大访问范围时，设置 `destructive: true`，命令面板会先确认再执行。用 `safeguardOverrides` 声明会绕过保护校验的参数字段，规则引擎会拒绝设置这些字段的动作 |
| `hook` | 会话和工具调用前后的检查；250 毫秒超时，默认出错放行 |
| `role` | 智能体角色 |
| `skill.source`、`context.source`、`mcp.source` | 技能、项目指令和 MCP 服务 |
| `automation.source` | 自动化的条目来源 |
| `flow.trigger`、`flow.condition` | 确定性任务流规则的触发器和前置条件（动作复用标记了 `automationAction: true` 的 `command`） |
| `change.check` | 改动风险闸门的额外检查 |
| `privacy.detector` | 出站敏感信息检测器 |
| `storage.area` | 存储占用统计与安全清理区域（上报占用、预览可清理与保留原因，并通过受保护的 `StorageFs` 执行清理） |
| `channel` | 消息通道 |
| `channel.intake` | 接管指定已绑定渠道，运行隔离、仅提案的外部入口，并引用原消息回传状态 |
| `secretary` | 启用秘书 |
| `ui.page`、`ui.status`、`ui.composer.top`、`ui.content` | 声明式页面、状态项、会话上方横幅、聊天内容渲染 |
| `composer.completion` | 输入框打字时的补全提示 |
| `ui.skin` | [皮肤](#皮肤)：配色、背景和会动的形象 |
| `deeplink.handler` | `mira://plugin/<id>/...` 链接 |

类型定义在 `packages/*-api`。

### 皮肤

皮肤是可以带素材的配色主题，只有数据，不含 CSS 和脚本。不想写插件时，开启内置的**本地皮肤**插件，再运行 `mira skin create alice.forest`。插件则向 `ui.skin` 贡献 `{ manifest, readAsset(path) }`。

```json
{
  "schema": 1,
  "id": "alice.forest",
  "name": { "en": "Forest", "zh": "森林" },
  "extends": "sage",
  "colors": {
    "light": { "brand": "#2f7a4f", "brand-fg": "#ffffff" },
    "dark": { "brand": "#6fcf97", "brand-fg": "#0c1510" }
  },
  "slots": {
    "window.background": { "light": "assets/light.webp", "dark": "assets/dark.webp", "fit": "cover", "dim": 0.7 },
    "composer.figure": {
      "width": 84,
      "height": 60,
      "states": { "idle": { "image": "assets/idle.webp", "frames": 24, "fps": 12 } }
    }
  }
}
```

- `extends` 指定一个内置主题，皮肤没写的颜色都取自它。状态颜色不能改。
- 文字颜色和它背后的颜色要成对设置，并有足够的对比度。
- 素材位：`window.background`、`sidebar.background`、`composer.figure`（输入框上，最高 96 像素）、`home.figure`（空白首页，最高 240 像素）。
- `dim` 是背景色盖住图片的比例，0.3 到 1。
- 一段动画是一张横向长图，每帧等宽。只有 `idle` 是必需的。系统开启减少动态效果时，形象静止。
- 状态按优先级从高到低：
  - `waiting`（等你审批）。
  - 工作中：`thinking`（思考或输出文字）、`reading`（读文件、搜索、查网页）、`editing`（改文件）、`command`（跑命令），其他工作是 `running`。缺少时先用 `running`，再用 `idle`。操作动画至少停留 1.2 秒。
  - `poke`（点一下，播一遍）。
  - `error`、`done`（回复刚刚出错或完成，显示约 4 秒后回到常态；打开早已出错的会话不会重播）。
  - `greet`（打开应用或久未操作后回来，播一遍）、`hover`（鼠标移上去）、`typing`（正在输入）、`sleeping`（5 分钟没有操作）。缺少时用 `idle`。
- `home.figure` 使用 `idle`、`poke`、`greet`、`hover`、`sleeping`。
- 窄屏下输入框上的形象缩小到 56 像素高。形象底部贴着输入框上沿，带一层柔和的接触阴影，图片应让脚踩在帧的底边。从首页发出第一条消息时，形象会移动到输入框上。
- 所有形象移上去会轻微抬起，点击时压扁回弹，发送消息或回复完成时跳一下，不需要皮肤提供素材。
- 图片支持 PNG、WebP、JPEG，每张不超过 4 MB，并且要放在皮肤里。

### 应用服务

在 `requires` 中加入 `"app"`，再调用 `ctx.service("app").forPlugin(id)`，即可使用会话、工作区、存储、钥匙串密钥、定时任务（`every`）、通知和一次性模型调用。需要走正常路由校验而非直接调用处理器时，使用 `app.commands.dispatch(id, input)`。状态消息请用 `app.notify(...)` 发送，这样用户的通知设置才会生效。

### 渠道接管（`channel.intake`）

插件可向 `CHANNEL_INTAKE_CONTRIBUTION_POINT`（`"channel.intake"`）贡献 `ChannelIntakeProvider`，接管指定的消息渠道 ID，无需在核心中添加渠道专用逻辑。

- **入站触发标记**：`ChannelInboundEvent`（`kind: "text"`）提供可选布尔字段 `addressed?: boolean`（例如 @ 本机器人、直接回复本机器人或私聊）；缺失时视为 `false`。渠道识别出未 @ 但明显是对机器人说的消息时，可设置可选字段 `directTrigger?: boolean`；这类消息可进入外部入口，仍受同样的身份、限额与名单校验，且绝不能用于批准。
- **流量隔离**：被接管的渠道不会收到待决策卡片、秘书汇报、动态或普通通知（包括显式指定渠道与合并摘要），不计入卡片覆盖范围，绑定时与接管后都不自动创建分流话题，并忽略控制命令与卡片按钮回调；绑定流程照常可用。仅三条群内命令例外：`/id`（任何人可用，只返回发送者自己的 ID），`/stop` 与 `/steer <补充说明>`（仅限已验证的主人，只作用于当前外部轮次或所回复消息对应的任务）。对应的核心命令为 `remoteControl.identity`、`remoteControl.stopIntake`（标记 `destructive: true`）与 `remoteControl.steerIntake`。
- **核心强制不变量**：
  - 每个 `(handler, channel, peer, sender)` 作用域使用独立隔离会话，不包含主人上下文、记忆、档案或笔记。
  - 插件可在顶层声明 `allowedProjectIds`（默认为空，即不开放任何项目、仅普通问答）。核心按精确项目 ID 与 `realpath` 校验（阻止同名项目、符号链接别名、嵌套目录绕过），统一约束 `project_list`、只读调查、提案提交、全部批准派发路径（卡片、命令、群内回复）以及开 PR。
  - 仅暴露名单内的 `project_list`（仅 `id` 与 `name`）和由核心封装的仅提案提交工具；与内置秘书工具重名或格式非法的工具名会被拒绝。名单外与不存在的项目返回完全一致的拒绝结果，不生成提案、不通知主人，且不再回退为提案。
  - 批准派发和开 PR 前按当前名单重新校验；已移出名单的旧提案拒绝执行，仅通知主人原因。
  - 提交始终只生成待批准提案，绝不直接派发（离席、受信任项目、无人值守模式下也一样）。
  - 来源信息严格取自入站事件，不接受模型参数传入。
  - 提交限额由核心硬封顶（每人同时待批准最多 3 条、24 小时内最多 10 条）；模型轮次硬封顶为每发送者 5 次/分钟与 30 次/天、每渠道 15 次/分钟与 100 次/天（每个窗口最多提示一次）。插件只能收紧、不能放宽。经核验的主人（绑定群时记录的账号）不受模型轮次和提案限额限制，也不占用全群额度；排队上限、去重与批准流程对主人照常生效。隔离会话上限 20 个，闲置超过 24 小时自动归档。
  - 原文（600 字）与整理内容（800 字）在审批卡片与派发提示词间按同一上限截断，截断时明确标出并丢弃超出部分。
  - 批准后的提案在独立 git worktree 中以不可信外部数据包裹执行（不合并、不发布）。带 `metadata.untrustedOrigin === true` 的会话（及其子代理）绝不继承离席/`turbo` 放行或 `auto` 模式（上限 `default`，保留更严的 `review`），不纳入全局或单会话无人值守，移除外部 MCP 及记忆/会话/提醒/虚拟资源工具，并把所有核心读取与搜索工具（`read`、`grep`、`glob`、`lsp`）限制在本会话 worktree 内（拒绝绝对路径、`..`、符号链接、内部/HTTP URL、`.git` 及密钥文件越界）。这类会话的命令只在沙箱里运行：只能读写 worktree 和一个临时目录，不能联网，看不到其他进程，并且仍由主人逐条批准。没有沙箱能全部做到时（目前 macOS 上一律如此），命令会被拒绝，改动只用文件工具完成，不运行任何检查。不提供 `eval`、`debug`、`web_fetch`、`web_search`、后台任务和插件工具。仓库的 git 配置里含有凭据，或指定了项目内的程序时，不会开工。会话只能读 `.git`，提交由 Mira 完成。
  - 各状态回传（`submitted`、`accepted`、`rejected`、`expired`、`completed`、`blocked`、`failed`）引用原消息各发送一次（无法引用时普通发送），并经核心脱敏。
- **停用后保持暂停**：已绑定渠道一旦被接管，插件停用或移除后仍会暂停接收主人的待决策、汇报与普通通知（包括重启后插件尚未就绪的间隙）；已提交的提案仍可处理并继续回传原消息。需由主人显式执行 `mira remote-control release-channel <channel>`（`remoteControl.releaseChannel`，标记 `destructive: true`）恢复；插件仍启用且继续声明该渠道时，核心拒绝释放。
- **可选自动只读调查**：在插件顶层 `allowedProjectIds`（默认为空，即不开放任何项目）范围内返回 `{ action: "investigate", projectId }` 时，核心在隔离会话中仅暴露 `tracked_files_list`、`tracked_file_read`、`tracked_file_search`（仅限该项目内 git 已跟踪文件，经 `lstat`/`realpath` 防止符号链接逃逸，排除嵌套的非白名单项目及 `.env`/密钥等敏感文件）及结论提交工具；不包含写入、命令、联网、子代理、会话或记忆读取工具。名单外或不存在的项目统一拒绝，不再回退为提案。核心硬封顶（插件只能更严）：每发送者并发 1 / 每日 5、每渠道并发 2 / 每日 20、单次 90 秒、100,000 加权 token（缓存读取按 0.1 计；接近上限时停止读文件，并给出注明未查完的结论）、结论最多 800 字（超出时先让模型精简一次，仍超出则在完整句子处结束并注明）；经核验的主人不受两项每日次数限制，也不占用其额度，其余上限照常生效；结论自动去除大段代码、本机路径、内部 ID、链接与密钥。*注意：token 预算中止依赖运行时在轮次内上报 `usage` 事件；若运行时未上报，则仅依赖硬超时与单次读取上限。*
- **批准完整性与执行权限**：外部提案载荷包含覆盖项目、标题、说明、原文、调查结论、需求图片、目标仓库/分支与交付模式的 SHA-256 `approvalHash`；内容若在提交后被改动，`acceptProposal` 会拒绝并要求重新批准。批准后派出的会话仍封顶为 `default` 权限模式（绝不升到 `auto`/`turbo` 或无人值守），写入、命令、联网与硬闸门继续由主人逐项批准。核心不会自动放行检查命令，因为这些命令会执行受外部需求影响的代码。
- **可选固定 PR 交付**：当调查提案启用 `prDelivery.enabled` 时，核心在独立 worktree 中创建专用分支 `mira-ext/<proposalId>`，任务完成后执行固定推送与开 PR 动作（仓库取自项目 git 远程配置；不强推、不推默认分支、不合并、不发版）。推送前扫描新增行密钥（命中则阻断并通知主人）；涉及 CI 工作流、安装脚本、依赖清单或锁文件时暂停，需主人单独运行 `mira remote-control confirm-sensitive-pr <proposalId>`（`remoteControl.confirmSensitivePr`，标记 `destructive: true`）确认。状态持久化，重启或重复回调最多只开一个 PR。
- **补充信息与渠道元数据**：`ChannelInboundEvent`（`kind: "text"`）支持可选 `replyToMessageId?: string`。核心严格按 `replyToMessageId` 在同一渠道和群内匹配已知事项的原消息或机器人回传消息 ID；缺少 `replyToMessageId` 的消息绝不用于批准或补充归属。只有原提交者和主人可追加不可信补充说明，且绝不改动已批准字段或 `approvalHash`。
- **扩展状态回复**：`ChannelIntakeProposalStatus` 在原有状态外新增 `received`、`investigating`、`conclusion`、`waiting_approval`、`started`、`pr_opened`。每种状态按锚点仅发送一次、引用原消息（无法引用时普通发送），且去重状态跨重启持久化。项目移出 `allowedProjectIds` 或插件停用后，不再回传执行进展。
- **可选渠道能力**：渠道提供时核心才使用，未提供则保持原有行为。`loadInboundImage` 读取事件 `images` 中的图片（每条消息最多 4 张、单张 5 MB，仅在触发、名单与限额校验都通过后才下载）；图片属于不可信内容，绝不能触发批准，当前模型看不了图片时会明确回复。`recentContext` 附上限长的近期群消息，并按不可信数据包裹。`editText` 把首条回复作为进度消息，只显示通用步骤，最后改成正式答复。`sendImages` 在批准前把提案附带的图片发给主人。
- **可选追问**：启用 `clarification.enabled` 后，外部轮次与调查可使用 `ask_submitter` 工具，在群里引用原消息提一个问题。只有原提交者回复该问题才会继续，并重新经过名单与限额校验。未回答的问题 24 小时后失效，重启后不保留。
- **按需调查（可选）**：启用 `investigation.onRequest` 后，外部轮次可使用 `request_investigation` 工具，把涉及代码的问题转为只读调查。只开放一个项目时默认查该项目，多个项目时按 ID 或唯一名称匹配。项目名单与全部调查限额照常生效。
- **任务完成后的追问**：任务结束后回复它的消息，会依据 Core 为该任务保存的摘要与改动回答；内容已脱敏并限制长度，不会读取工作树。
- **只 @ 机器人的回复**：按被回复的文字和图片回答；这些内容仍不可信，绝不能触发批准。回复机器人自己的消息时只算追问，不会追加补充说明，也不会新建提案。没有文字、图片和被回复内容的 @ 会被忽略。
- **排队**：同一渠道的请求逐条处理，最多 10 条等待。停止、失败或超时的轮次都会释放队列。因排队已满被拒绝的请求不占用发送者的每日次数，重复送达的同一条消息只处理一次。重启后，未完成的请求会标为已中断，由发送者重新发送，不会自动重跑。
