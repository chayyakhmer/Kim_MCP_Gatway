# Public OpenAPI Schema Patch

Add-only patch for Kim MCP Gateway.

## What changed

OpenAPI schema endpoints are now public so ChatGPT GPT Builder / Actions can import the schema by URL without receiving `401 API key required`.

Public schema routes:

- `GET /openapi.json`
- `GET /toolset/:id/openapi.json`
- `GET /toolsets/:id/openapi.json`
- `GET /server/:id/openapi.json`
- `GET /servers/:id/openapi.json`

Protected execution routes remain unchanged:

- `POST /toolset/:id/openai/tools/:toolName`
- `POST /v1/toolsets/:id/tools/:toolName`
- `POST /toolset/:id/mcp`
- `GET /toolset/:id/sse`
- `POST /v1/toolsets/:id/chat/completions`

## Test

Schema import should work without key:

```cmd
curl -i https://mcpgetway.labhome.xyz/toolset/gpt_001/openapi.json
```

Expected:

```http
HTTP/1.1 200 OK
```

Tool execution should still require key:

```cmd
curl -i -X POST https://mcpgetway.labhome.xyz/toolset/gpt_001/openai/tools/connection_operations ^
  -H "Content-Type: application/json" ^
  -d "{\"arguments\":{\"request\":{\"operation\":\"ListLocalInstances\"}}}"
```

Expected:

```http
HTTP/1.1 401 Unauthorized
```

Then with key:

```cmd
curl -i -X POST https://mcpgetway.labhome.xyz/toolset/gpt_001/openai/tools/connection_operations ^
  -H "Content-Type: application/json" ^
  -H "x-api-key: YOUR_KEY" ^
  -d "{\"arguments\":{\"request\":{\"operation\":\"ListLocalInstances\"}}}"
```
