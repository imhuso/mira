# 自定义模型服务（`models-custom`）

从 `~/.mira/config.yml` 读取你配置的云端服务商、兼容网关和本地推理服务（OpenAI、Anthropic、Gemini、OpenRouter、Ollama 等），并注册为可热加载的模型服务。

> [!TIP]
> API 密钥加密保存在系统钥匙串中（`secret://<id>`）。配置文件里只写安全引用，明文密钥不会落盘。

## 功能

- **多协议支持**：支持 OpenAI Responses / Completions、Anthropic Messages、Google Generative AI 等主流协议。
- **连接验证与模型发现**：查询远端 `/models` 接口自动同步模型列表；在**设置 → 模型服务 → 添加服务商**向导中可以一键测试连接。
- **即时热更新**：新增、修改或删除服务商后，模型选择器立即刷新，无需重启。

## 配置示例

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

## 贡献与依赖

| 项目 | 内容 |
|---|---|
| 插件 ID | `models-custom` |
| 类型 | 内置插件 |
| 提供的服务 | `models.custom` |
| 扩展点 | `model.provider` |
