# Runtime Model Bridge (`models-pi`)

Automatically maps model providers with configured credentials in the active Agent Runtime into Mira's model registry—ready out of the box with zero duplicate setup.

> [!NOTE]
> This is a core built-in Mira plugin (`essential: true`). It references existing runtime models and credentials read-only and never modifies or copies the underlying runtime's configuration files.

## Features

- **Automatic discovery of ready models**: Queries the host runtime via `runtime-api` at startup for model providers and models that already have valid credentials.
- **Read-only isolation**: Mapped entries are marked as read-only sources in **Settings → Model services**. Individual providers can be disabled on the Mira side without ever writing back to external configuration.
- **Capability metadata passthrough**: Preserves context window size, tool-calling support, vision input, reasoning levels, and pricing metadata.

## Contributions and Dependencies

| Item | Details |
|---|---|
| Plugin ID | `models-pi` |
| Type | Core built-in plugin (cannot be disabled) |
| Required service | `runtime` |
| Extension point | `model.provider` |
