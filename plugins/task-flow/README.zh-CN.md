# 任务流规则

在某项工作完成后自动执行确定性的后续动作，无需一直保持会话打开。

- 每条规则由**触发器**（`on`）、可选的**前置条件**（`when`）和一个或多个**动作**（`do`）组成。
- 触发器和条件由插件通过 `flow.trigger` 和 `flow.condition` 扩展点贡献。
- 动作是标记了 `automationAction: true` 的普通命令，始终走正常命令分发路径，并强制执行保护校验。
- 规则、待处理事件、已处理去重键和评估日志都会持久化保存，重启后自动恢复。停机期间错过的事件会在启动时以及存在活跃规则时每 60 秒扫描恢复。
- 内置 `session.finished` 触发器（仅限成功完成：`done` 或 `can_close`）和 `flow.notify` 通知动作。
- 运行中的规则无法取消；等待中、受阻、等待重试和失败的规则可以取消。
- 默认关闭。在**设置 → 插件**中开启，或运行 `mira plugin enable task-flow`。

命令行：`mira flow create`、`mira flow list`、`mira flow get <id>`、`mira flow cancel <id>`、`mira flow run <id>`、`mira flow check [id]`、`mira flow catalog`。
