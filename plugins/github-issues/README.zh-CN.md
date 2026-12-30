# GitHub Issues

把 GitHub 仓库的 Issue 接入 Mira 的统一需求视图，状态分为待开工、进行中、已完成和不可开工。可以查看完整的 Markdown 描述和讨论评论、一键同步、查看关联 PR，并用全局统一的主控模型、思考强度和权限选择器开启编码或分诊会话。除了单个开工，还支持「智能开工」（由智能体根据项目技能和内置工具自己挑选并认领要做的 Issue），以及在列表中多选后「团队开工」或分别开工。

插件内置了无需脚本的认领锁、改动路径重叠检测、状态标签自动流转和认领守卫：开工时自动加锁，避免多个窗口或设备撞车；面板实时显示当前认领人，支持一键交接或释放；一个会话可以同时绑定多个 Issue 和多个 PR（包括单会话批量协作开工，以及智能开工或普通对话中由智能体用 `issue_claim` 临时认领、自动挂载的 Issue；未安装需求看板插件 `issue-board` 时使用兼容工具 `github_issue_claim`）。会话顶栏用一个紧凑的聚合标签展示它们，可以下拉跳转到任一关联的 Issue 或 PR；创建 PR 后，按 PR 的关联声明和分支名准确归到对应 Issue；PR 合并或标记完成后，认领锁自动释放，进行中的状态标签被清理；所有状态通知都通过 Mira 的通知中心推送到桌面和全局启用的外部通知渠道。

## 配置（全局默认值 + 按仓库覆盖）

### 基础与开工设置

- **repo**：默认仓库，格式 `owner/repo`（本地没有 Git 远程 `origin` 时使用）。
- **token**：GitHub Personal Access Token（私有仓库可选；留空时依次读取 `GITHUB_TOKEN` / `GH_TOKEN` 环境变量、本机 `gh` 命令行的登录凭据）。如果已用 `mira github app set` 配置了 GitHub App，且目标仓库在 App 安装范围内，插件优先使用 App 安装令牌（额度独立）；其他情况仍按上述顺序取令牌。
- **labels**：可选的标签过滤，多个标签用英文逗号分隔。
- **state**：同步状态（`open` / `closed` / `all`，默认 `open`）。
- **defaultWorkspace**：开工时默认的工作区路径（留空使用当前项目目录）。
- **defaultModel**：开工时默认的主控模型（格式 `provider/model[:effort]`；留空时，团队模式下自动匹配主控候选，否则跟随默认对话模型）。
- **defaultTeamMode**：开工时默认开启团队模式（默认开启）。
- **useWorktree**：开工时是否默认为该 Issue 创建隔离的 Git Worktree 分支（默认开启）。
- **defaultPermissionMode**：开工时默认的权限模式（默认 `turbo` 全速自动执行，高危破坏性命令仍受安全护栏保护；可选 `review` / `default` / `auto` / `turbo`）。
- **defaultDeliveryTarget**：开工时默认的交付终点（默认 `auto`：开 PR 后由改动闸门决定能否自动合并；`pr`：停在 PR 由你合并；越权的推送或合并会被内置守卫自动拦截）。旧值自动迁移：`merge`、`merge_if_safe` → `auto`，其他 → `pr`。
- **promptMode**：开工时默认的提示词模式（默认 `minimal` 只发一句 `Please work on GitHub Issue #<编号>`；`full` 还附带完整描述和最近评论）。
- **autoStartPrompt**：智能开工时默认发给智能体的指令（默认「开工」）。
- **syncIntervalMinutes**：后台自动同步间隔（分钟，默认 `3`；`0` 表示只手动同步）。令牌优先级：GitHub App 安装令牌（已配置且仓库在安装范围内），然后是插件配置、`GITHUB_TOKEN` / `GH_TOKEN`，最后是本机 `gh` 登录状态。

**额度保护**：插件的所有 GitHub 请求都走同一个客户端：GET 请求使用 ETag 条件缓存，远端没有变化时 GitHub 返回 304，不消耗额度；插件会跟踪 `x-ratelimit-*` 中的剩余额度，剩余不足 20% 时拒绝后台请求（定时同步等，本轮跳过、下轮重试），不足 5% 时只放行你主动触发的请求；遇到 403 或 429 时按 `retry-after` / `x-ratelimit-reset` 冷却，冷却期间请求直接返回限流错误。冲突预检用一次 GraphQL 请求查询所有打开 PR 的改动文件。

**凭证权限检查**：用只读请求检查 Mira 当前使用的 GitHub 凭证在仓库上有哪些权限（仓库读取、Issues、Pull requests、Contents、Checks、Commit statuses），缺什么就给出对应的修复方法；「未检测到 CI」只表示仓库最新提交没有检查结果，不是权限问题。插件**配置**页的「凭证权限」区域逐项显示结果，打开时复用最近一次结果（仅在没有结果或界面语言改变时重新检查），也可以点「重新检查」。

- **credentialPreflight**：凭证或仓库设置变更、首次打开项目时自动检查（默认开启）。不想自动检查就关掉它，界面开关等同于 `mira plugin settings.set github-issues credentialPreflight false`；关闭后仍可手动运行 `mira github preflight`。
- 没有单次生效的 `--no-preflight` 参数：GitHub 凭证和仓库只能通过通用插件设置修改（界面或 `mira plugin settings.set`），是否跳过自动检查统一由上面的开关控制。

### 认领锁、冲突预检与生命周期策略（可按仓库覆盖）

- **claimMode**：认领锁模式。`remote` 基于 GitHub 远程引用 `refs/claims/issue-<编号>` 的原子租约锁，跨工具、跨设备共享（默认）；`local` 只在本机防止多个会话撞车（不写远程引用）；`off` 关闭认领锁。
- **claimLeaseMinutes**：认领租约时长（分钟，默认 `60`，可设 5 到 1440）；活跃的 Mira 会话在剩余不足一半时自动续期；过期的租约不会被自动抢占，只能用 `--takeover` 显式接手（会记录并通知）。
- **claimRefPrefix**：远程认领锁的引用前缀（默认 `claims/issue-`，对应 `refs/claims/issue-<编号>`）。
- **autoClaimOnStart**：开工或批量开工时启用认领协调，PR 合并或标记完成后自动释放认领锁（默认开启）。
- **startClaimPolicy**：开工时的认领策略。`adaptive` 开工前先原子加锁（默认，等同于 `auto`）；`check-only` 只做开工前冲突检查，由会话内的智能体按需认领；`auto` 开工时立即加锁；`off` 开工时跳过认领预检和自动加锁。
- **maxActiveClaimsPerSession**：单个会话同时持有的进行中认领上限（默认 `0` 不限）。
- **claimBudgetMinutes**：单个 Issue 认领的时间预算（分钟，默认 `0` 不限；开启认领守卫时，超出预算后继续派发会提示拆分或确认）。
- **enforceClaimGuard**：开启认领守卫拦截。派发执行子智能体或运行 `gh pr create / merge` 之前，自动核对关联 Issue 的认领归属和时间预算（默认关闭；派发子智能体时，引用到的未认领 Issue 如果已关闭（`state=closed`）会自动跳过，查询失败时仍按安全策略拦截）。
- **checkBlockedDependencies**：远程认领和开工前，自动核对正文声明与分页后的 GitHub 原生 `blockedBy` 的并集依赖中是否有未关闭的（默认开启）。详情读取、认领、开工检查和流程依赖条件共用同一个解析器；认领、开工检查与 `fresh` 流程判定始终实时查询 GitHub。自动化候选筛选目前仅检查正文引用（`issue.blockedBy`），但 `issue.start` 会在真正开工前执行完整的实时校验。关联 PR 已合并时在上述解析路径上统一按已完成处理。
- **skipParentIssues**：还有未关闭 GitHub 原生子 Issue（`subIssuesSummary` 未全部完成）的父级 Issue 不会自动开工：自动化、智能开工和批量自动挑选都会跳过（跳过原因 `parent_issue`，并写明子 Issue 数量）；手动 `mira github start` 默认拒绝，只有显式传 `--ignore-parent "<原因>"` 才放行；子 Issue 全部关闭后恢复正常（默认开启）。
- **requiredCommentHeading**：开工前 Issue 评论（或正文）中必须有的 Markdown 标题文字，如「设计说明」，只认可信作者。没有的 Issue 会跳过（原因 `missing_required_comment`）；评论读取失败时也不开工（默认留空，不检查）。
- **requiredCommentPrompt**：缺少该评论时的处理说明。自动驾驶按这段说明为每个 Issue 派一次只读分诊会话，每个项目同时最多两个，评论补上后自动开工（默认留空，只跳过）。
- **blockingLabels**：视为暂缓或受限的标签列表（逗号分隔；命中后 Issue 归为不可开工，智能体不能自动认领）。
- **overlapBaseBranch**：改动路径重叠检查的基线分支（例如 `main` 或 `dev`；留空自动识别仓库默认分支）。
- **syncStatusLabels**：自动同步 GitHub 状态标签（认领或开工 → 开发中，关联 PR → 待审查，受阻 → 阻塞，完成或关闭 → 清除状态标签；默认关闭）。
- **statusLabelMap**：状态标签映射（默认 `ready=状态:待开工,in_progress=状态:开发中,review=状态:待审查,blocked=状态:阻塞`）。
- **deliveryTarget**：按仓库覆盖默认交付终点（`auto` / `pr`）；未设置时沿用全局的 `defaultDeliveryTarget`。

### 收到回复后在原分诊会话中继续

自动化使用 `github.issues.triage` 来源（已配置 `retriggerMarker`）和 `github.triage` 动作时，默认每条回复都会新开会话。要在上次分诊该 Issue 的会话中继续，请在动作参数中加上 `"replyCommentId": "{{item.data.replyCommentId}}"`。Issue 的首次分诊不受影响。

- 原会话正忙时不会打断，回复留到之后的运行再送达。
- 原会话已归档时先恢复再继续。
- 原会话已删除、无法恢复，或上下文已用到 75% 及以上时，改为新开会话，并在新会话上记录原因。
- 提示词缓存过期后继续一个很长的会话，费用可能比新开会话更高。

### 自动交付（`auto`）与改动闸门

交付终点为 `auto` 时，当前仓库生效的高风险规则会随会话上下文自动注入，也可以通过只读地址 `read("team://guard")` 查看（在命令行排查时仍可运行 `mira github merge-gate <PR 号>` 手动评估）。闸门只看三类确定性的高风险改动，其他 PR 不论大小和 CI 结果都直接放行：

- **敏感路径**（`changeGate.blockedPaths`）：例如 `.env*`、密钥目录、部署和 CI 配置（k8s、helm、Dockerfile、`.github/workflows` 等）。
- **破坏性 SQL**（`changeGate.sqlScan`，默认开启）：迁移脚本或 `.sql` 文件中的 `DROP`、`TRUNCATE`、不带 `WHERE` 的 `DELETE` / `UPDATE` 等；改动内容读不到的迁移也按高风险处理。测试目录下的 SQL 样例除外。
- **阻断标签**（`changeGate.blockedLabels`，默认 `待人工验证`）。

其他规则：

- **未命中就直接合并**：智能体可以用 `gh pr merge` 合并。事先没有运行 `merge-gate` 也没关系，守卫会针对 PR 当前最新提交自动评估一次。
- **命中规则时，由你在会话里批准**：守卫拦下 `gh pr merge`，智能体改为运行 `mira github merge-gate request <PR 号...>`（可一次传多个，例如 `request 331 334`）。Mira 在当前会话插入批准卡片，列出仓库、PR、命中的规则和提交 SHA：
  - 点「批准合并」后，Mira 按卡片上的提交 SHA 通过 GitHub API 合并（默认 squash，遵循仓库允许的合并方式，并删除同仓库的源分支），并在 PR 评论中留下记录。
  - 批准后如果有人推送了新提交，GitHub 会拒绝合并，Mira 按新提交重新评估：仍命中就再出一张卡片请你确认；不再命中则交回智能体用 `gh pr merge` 合并。
  - 点「不合」后，智能体停在 PR，把 PR 链接和命中的规则报告给你，不会重试。
  - 这张卡片只能由你本人在 Mira 里点击；会话、代你回复的命令行、远程设备和聊天渠道都不能替你批准。在聊天里说「可以合并」也不算数。
- **结论绑定提交**：评估结论只对 PR 当前最新提交有效，推送新提交会重新评估。
- **调整规则**：按项目查看或修改：`mira change gate policy get --cwd <仓库路径>`、`mira change gate.policy.set --cwd <仓库路径> --blocked-paths "**/.env*,deploy/**"`。
- **迁移版本顺序检查**：PR 新增的版本化迁移（例如 `V1.2.3__xxx.sql`、`001_xxx.sql`）版本号必须高于目标分支同一迁移目录中已有的最高版本，否则需要你批准，并会提示抬高版本号。不这样做，按版本顺序执行迁移的环境会悄悄跳过它。
- **拆分建议**：涉及数据库迁移的 Issue 最好拆成「只含迁移的 PR」和「应用代码 PR」，先提交前者。
- **不改写已推送的历史**：会话中禁止强制推送（`--force`、`--force-with-lease`、`+branch`），也禁止在同一条命令里 `git reset` 后推送；通过 `gh api` 直接合并或直接推送主分支同样被禁止。
- **重复拦截后停止**：同一会话第二次被同一规则拦下时，提示会明确要求停止重试、不要转派其他智能体，直接向你报告。

### 自动开工的准入

默认所有 Issue 都可准入，再经过可信作者和只读复核策略过滤。过渡期内，已带 `mira:auto` 标签的 Issue 仍视为已确认并放行。

- **可信作者与自家机器人**：仓库所有者、组织成员、协作者，以及当前连接的 GitHub App 机器人账号创建的 Issue 直接进入自动开工，不需要手动维护作者名单或打标签（登录名自动支持 `app/<名称>` 和 `<名称>[bot]`，同名普通账号无法冒充）。
- **已指派给维护者**：Issue 明确指派给仓库所有者或已知的可信维护者，且没有复核拒绝标签或 `待确认` 标签（并且策略未设为全部复核）时，同样准入；准入后外部评论仍会被过滤。注意：公开仓库不要在 Issue 模板里预设维护者为负责人，以免外部用户建 Issue 时被自动准入。
- **外部 Issue 先复核**：其他人创建且未指派给维护者的 Issue，先由只读复核会话检查（不改代码、不写仓库）；无效、重复或有害的打标签或关闭；合理的改写成规范说明写回 Issue，并打上 `待确认`。
- **只按规范说明开工**：经过复核的外部 Issue 开工时只使用复核写回的规范说明，不读原始正文和外部评论。因指派给维护者而直接准入、没有规范说明的外部 Issue，使用原始正文开工（指派前请先确认正文）；外部评论始终过滤。可信作者的 Issue 同样只采纳可信作者的评论。
- **放行模式（按仓库）**：严格模式（公开仓库默认）要等你移除 `待确认` 或点开工后才开始；宽松模式自动放行低风险小改动（文档、文案、明确的小缺陷）。
- 以上设置都可以在设置界面或用 `mira github policy set` 按仓库调整；不想自动处理的 Issue 用排除标签挡掉。

## GitHub 身份与额度

插件默认用你的个人 GitHub 登录访问 GitHub；多个会话同时工作时，个人额度可能用尽而被限流。可以在插件**配置**页顶部的「GitHub 身份」中连接一个专用的 GitHub App，之后在它覆盖的仓库里 Mira 以 App 身份工作，使用独立额度：

1. 填写 App 名称（不能与已有的 GitHub 用户、组织或 App 重名，最多 34 个字符；留空自动生成），点「连接 GitHub」。
2. 浏览器打开 GitHub：确认创建 App，再选择要授权的仓库并安装。整个过程需在 10 分钟内完成。
3. 回到 Mira，该区域显示机器人账号、覆盖的仓库数量和剩余额度。

通过 App 发布的评论、PR 和提交显示为 `<App 名称>[bot]`。要改名称、头像或仓库范围，点「管理」到 GitHub 上修改；「断开连接」会删除本机保存的 App 密钥并改回个人登录，GitHub 上的 App 需要你自己删除。也可以在命令行连接：`mira github app connect --name <名称>`。

App 默认申请 Issues、Pull requests、Contents 的读写权限，以及 Metadata、Commit statuses、Checks 的只读权限；Commit statuses 只读权限用于读取提交的 CI 状态。如果你在此功能上线前就连接过 App，请到该 App 的设置里把 **Commit statuses** 设为 **Read-only** 并保存，然后在打开的页面或重新安装时接受新权限，否则相关仓库的 CI 状态会读取失败。

## 流程触发器与安全护栏覆盖项

- 提供触发器 **`pullRequest.merged`**（可选参数：`number`），发生键为 `<owner/repo>#<number>`，在检测到合并时实时发出，并由 `task-flow` 扫描最近合并的 Pull Request 恢复。
- `github.start` 声明了 `safeguardOverrides`（`ignoreBlocked`、`ignoreParent`、`takeover`、`forceClaim`、`allowOverlap`、`fromTriage`），自动化规则不能绕过这些检查。

## 智能体内置工具

插件自动向会话提供以下结构化工具，智能体无需外部脚本就能完成认领和冲突预检：

- `issue_claim`：查询单个或全部进行中的认领（`status`）、原子认领（`acquire`，支持用 `paths` 做重叠预检）、原子交接（`handover`）和释放（`release`）。安装了通用的需求看板插件 `issue-board` 时由它提供；未安装时，本插件提供参数和操作相同的兼容工具 `github_issue_claim`，智能开工提示词和认领守卫提示也按实际可用的工具使用对应名称。认领时填写了已有的工作树，会话会绑定到该工作树。
- `github_issue_overlap`：把候选改动路径前缀与远程打开的 PR、本地活跃的 Git Worktree 对比，找出重叠修改。

## 命令行

```bash
# 全局插件设置
mira plugin settings.set github-issues repo owner/repo
mira plugin settings.set github-issues token ghp_xxx
mira plugin settings.set github-issues claimMode remote

# 按仓库覆盖和重置认领与生命周期策略
mira github policy --cwd /path/to/repo
mira github policy set --cwd /path/to/repo --claim-mode remote --start-claim-policy adaptive --max-active-claims-per-session 3 --enforce-claim-guard true --sync-status-labels true
mira github policy reset --cwd /path/to/repo

# 同步、查看和开工
mira github preflight --repo owner/repo
mira github sync
mira github issues
mira github show 42 --sync
mira github start 42 --worktree true --branch issue-42 --delivery pr --paths src/auth,src/api
mira github start 42 --force-claim
mira github start-auto --delivery pr --prompt "优先认领并修复高优先级缺陷"
mira github start-batch 12,15,18 --mode team-session --delivery pr
mira github configure 42 --model openai/gpt-5 --permission auto --delivery auto
mira github policy set --cwd /path/to/repo --delivery-target pr

# 认领锁、路径重叠预检和状态标签同步
mira github claim status
mira github claim status 42
mira github claim acquire 42 --paths src/billing
mira github claim handover 42 --session <sessionId> --force true
mira github claim release 42
mira github overlap src/billing,src/orders
mira github status-label 42 review

# 改动闸门评估、会话内批准和规则管理
mira github merge-gate 108 --cwd /path/to/repo
mira github merge-gate request 108 109 --cwd /path/to/repo
mira change gate policy get --cwd /path/to/repo
mira change gate.policy.set --cwd /path/to/repo --sql-scan true --blocked-labels 待人工验证
mira change gate.stats --cwd /path/to/repo

# 关联 PR 与收尾
mira github pr 42 --sync
mira github pr 42 --link https://github.com/owner/repo/pull/108
mira github done 42
mira github reopen 42
```
