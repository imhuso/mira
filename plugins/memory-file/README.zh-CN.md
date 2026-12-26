# 文件记忆（memory-file）

Mira 默认的长期记忆后端，没有额外依赖，也不调用任何模型。

## 保存位置

- 全局记忆：`~/.mira/memory/MEMORY.md`
- 项目记忆：`<repo>/.mira/memory/MEMORY.md`

纯 Markdown 列表格式（`- <内容> (YYYY-MM-DD)`），可以直接手动编辑，也可以用 Git 做版本管理。

## 功能

- **会话开始时注入**：原样读取 `MEMORY.md`，先全局、后项目；超过字符上限时截掉末尾并给出提示。
- **记住（`retain`）**：追加一行条目，不去重、不建向量索引，也不用模型整理。
- **管理（`list` / `forget`）**：列出和删除条目。
