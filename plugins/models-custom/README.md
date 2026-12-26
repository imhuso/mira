# Custom Model Providers (`models-custom`)

Reads user-configured cloud providers, compatible gateways, and local inference endpoints (OpenAI, Anthropic, Gemini, OpenRouter, Ollama, and more) from `~/.mira/config.yml` and registers them as hot-reloading model providers.

> [!TIP]
> API keys are encrypted and stored centrally in the system keychain (`secret://<id>`). Only secure references are written to configuration files—plaintext keys are never stored on disk.

## Features

- **Multi-protocol support**: Supports major protocols including OpenAI Responses / Completions, Anthropic Messages, and Google Generative AI.
- **Connection verification and model discovery**: Queries the remote `/models` endpoint to sync the model list automatically, with one-click connectivity testing in the **Settings → Model services → Add provider** wizard.
- **Instant hot reload**: Provides the `models.custom` service so adding, editing, or deleting a model provider refreshes the model picker immediately without restarting.

## Configuration Example

```yaml
# ~/.mira/config.yml
models:
  providers:
    - id: openrouter
      label: OpenRouter
      api: openai-completions
      baseUrl: https://openrouter.ai/api/v1
      key: secret://openrouter
      enabled: true
```

## Contributions and Dependencies

| Item | Details |
|---|---|
| Plugin ID | `models-custom` |
| Type | Built-in plugin |
| Provided service | `models.custom` |
| Extension point | `model.provider` |
