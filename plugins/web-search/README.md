# Web Search

Provides a multi-engine search backend with automatic fallback for Mira's built-in `web_search` tool, ready to use out of the box.

## Built-in Search Engines

| Engine | ID | Keyless | Keychain Secret ID | Env Var Fallback |
|---|---|---|---|---|
| **Parallel** (default preferred) | `parallel` | Yes | `web-search:parallel` | `PARALLEL_API_KEY` |
| **Exa** | `exa` | Yes | `web-search:exa` | `EXA_API_KEY` |
| **Tavily** | `tavily` | Key required | `web-search:tavily` | `TAVILY_API_KEY` |
| **Perplexity** | `perplexity` | Key required | `web-search:perplexity` | `PERPLEXITY_API_KEY` |
| **Brave Search** | `brave` | Key required | `web-search:brave` | `BRAVE_API_KEY` |
| **SearXNG** (self-hosted) | `searxng` | Instance URL required | `web-search:searxng` | `SEARXNG_TOKEN` |
| **DuckDuckGo** | `duckduckgo` | Yes | — | — |
| **Hacker News** (vertical routing) | `hackernews` | Yes | — | — |

## Usage

- **Zero-config ready**: Uses `auto` fallback mode by default, preferring Parallel's public search endpoint to return page titles, URLs, publish dates, and text excerpts. On rate limits (HTTP `429`), it automatically enters cooldown and fails over to the next available engine.
- **Higher quota**: Configure your own API key in **Settings → Tools** or run `mira secret set web-search:parallel <API_KEY>` in the terminal to automatically switch to the official high-quota endpoint.
- **Vertical site acceleration**: Queries scoped to `site:news.ycombinator.com` automatically prefer the Hacker News search endpoint for live discussions and comments.
