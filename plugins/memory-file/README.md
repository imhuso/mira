# File Memory (memory-file)

Mira's default zero-dependency long-term memory backend with zero model calls.

## Storage Locations

- Global memory: `~/.mira/memory/MEMORY.md`
- Project memory: `<repo>/.mira/memory/MEMORY.md`

Plain Markdown list format (`- <content> (YYYY-MM-DD)`), directly editable by hand or tracked in Git version control.

## Capabilities

- **Session-start injection**: Reads `MEMORY.md` verbatim, global first then project; truncates the tail with a notice if the character limit is exceeded.
- **Retain (`retain`)**: Appends a bullet line with no deduplication, vector indexing, or model synthesis.
- **Manage (`list` / `forget`)**: Lists and deletes entries.
