# 联网搜索

为 Mira 内置的 `web_search` 工具提供多引擎搜索，并自动切换备用引擎，开箱即用。

## 内置搜索引擎

| 引擎 | ID | 免密钥 | 钥匙串密钥 ID | 备用环境变量 |
|---|---|---|---|---|
| **Parallel**（默认优先） | `parallel` | 是 | `web-search:parallel` | `PARALLEL_API_KEY` |
| **Exa** | `exa` | 是 | `web-search:exa` | `EXA_API_KEY` |
| **Tavily** | `tavily` | 需要密钥 | `web-search:tavily` | `TAVILY_API_KEY` |
| **Perplexity** | `perplexity` | 需要密钥 | `web-search:perplexity` | `PERPLEXITY_API_KEY` |
| **Brave Search** | `brave` | 需要密钥 | `web-search:brave` | `BRAVE_API_KEY` |
| **SearXNG**（自建） | `searxng` | 需要实例地址 | `web-search:searxng` | `SEARXNG_TOKEN` |
| **DuckDuckGo** | `duckduckgo` | 是 | — | — |
| **Hacker News**（站点专用） | `hackernews` | 是 | — | — |

## 使用方法

- **免配置**：默认使用 `auto` 模式，优先调用 Parallel 的公开搜索接口，返回网页标题、链接、发布日期和正文摘录。遇到限流（HTTP `429`）时，该引擎自动进入冷却，改用下一个可用引擎。
- **更高额度**：在**设置 → 工具**中配置自己的 API 密钥，或在终端运行 `mira secret set web-search:parallel <API_KEY>`，会自动改用官方的高额度接口。
- **站点专用加速**：限定 `site:news.ycombinator.com` 的查询会自动优先使用 Hacker News 搜索接口，获取最新讨论和评论。
