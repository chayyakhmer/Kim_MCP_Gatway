# Patch Notes - Model Providers / OpenAI-Compatible Chat Proxy

This patch only adds and modifies; it does not remove the existing MCP server, toolset, OpenAPI, security, or logging features.

## Added

- New **Model Providers** tab in the UI.
- New **Add Model Provider** modal for Qwen, vLLM, LM Studio, LiteLLM, OpenAI-compatible endpoints.
- New SQLite table: `model_providers`.
- New backend API routes:
  - `GET /api/model-providers`
  - `POST /api/model-providers`
  - `PUT /api/model-providers/:id`
  - `DELETE /api/model-providers/:id`
  - `POST /api/model-providers/test`
  - `POST /api/model-providers/:id/test`
- New OpenAI-compatible provider routes:
  - `GET /provider/:id/v1/models`
  - `POST /provider/:id/v1/chat/completions`
- New global OpenAI-compatible routes:
  - `GET /v1/models`
  - `POST /v1/chat/completions`
- Model proxy requests are logged in the existing usage log table as type `Model`.

## Qwen example

Provider ID: `qwen_coder_7b`

Name: `Qwen Coder 7B`

Type: `OpenAI Compatible`

Base URL: `http://colab-qwen-gpu:8000/v1`

Default Model ID: `qwen2.5-coder-7b`

Upstream API Key: `sk-dummy` if vLLM has no auth.

## Test commands

```cmd
curl -i http://localhost:1209/provider/qwen_coder_7b/v1/models ^
  -H "Authorization: Bearer <YOUR_GATEWAY_API_KEY>"
```

```cmd
curl -X POST http://localhost:1209/provider/qwen_coder_7b/v1/chat/completions ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer <YOUR_GATEWAY_API_KEY>" ^
  -d "{\"model\":\"qwen2.5-coder-7b\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello through proxy\"}],\"temperature\":0.2}"
```

Global route:

```cmd
curl -i http://localhost:1209/v1/models ^
  -H "Authorization: Bearer <YOUR_GATEWAY_API_KEY>"
```

```cmd
curl -X POST http://localhost:1209/v1/chat/completions ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer <YOUR_GATEWAY_API_KEY>" ^
  -d "{\"model\":\"qwen_coder_7b/qwen2.5-coder-7b\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello\"}],\"temperature\":0.2}"
```
