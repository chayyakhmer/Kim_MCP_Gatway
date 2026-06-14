# Kim MCP Gateway - Agentic OpenWebUI Patch

Added without removing existing routes:

## New routes

- `GET /v1/tools`
  - Lists enabled MCP toolsets exposed as OpenAI-compatible function tools.

- `GET /v1/agent/tools`
  - Lists detailed tool metadata and mapping.

- `POST /v1/agent/chat/completions`
  - Agentic chat endpoint.
  - Sends available MCP tools to the selected model.
  - Executes returned `tool_calls` against MCP servers.
  - Feeds tool results back to the model.

- `POST /v1/chat/completions`
  - Existing route remains.
  - New behavior only triggers when:
    - model starts with `agent/`, for example `agent/qwen_coder_7b/qwen2.5-coder-7b`, or
    - body has `"kim_agentic": true`, or
    - header has `x-kim-agentic: true`.

## New model list behavior

`GET /v1/models` now returns both normal and agentic variants:

- `qwen_coder_7b/qwen2.5-coder-7b`
- `agent/qwen_coder_7b/qwen2.5-coder-7b`

Choose the `agent/...` model in Open WebUI when you want tool-calling behavior.

## Requirements

MCP toolsets must have `OpenAI Compatible` / `openai` exposure enabled.

## Test commands

```cmd
curl -i http://localhost:1209/v1/models ^
  -H "Authorization: Bearer sk-657708f804af410a99daaee1cf7238c6"
```

```cmd
curl -i http://localhost:1209/v1/tools ^
  -H "Authorization: Bearer sk-657708f804af410a99daaee1cf7238c6"
```

```cmd
curl -X POST http://localhost:1209/v1/agent/chat/completions ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer sk-657708f804af410a99daaee1cf7238c6" ^
  -d "{\"model\":\"qwen_coder_7b/qwen2.5-coder-7b\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello.\"}],\"temperature\":0.2}"
```

Open WebUI model URL:

```text
http://host.docker.internal:1209/v1
```

Model for normal chat:

```text
qwen_coder_7b/qwen2.5-coder-7b
```

Model for Kim agentic tool loop:

```text
agent/qwen_coder_7b/qwen2.5-coder-7b
```

## Limitations

This makes Kim Proxy more agentic for OpenAI-compatible clients. It does not turn Kim Proxy into OpenClaw's WebSocket Control UI. OpenClaw's own gateway protocol is separate.
