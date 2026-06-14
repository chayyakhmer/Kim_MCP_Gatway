# Kim MCP Gateway - OpenClaw Bridge Tab Patch

This patch only adds and modifies. It does not remove existing MCP, model provider, toolset, OpenAPI, or agentic routes.

## Added UI

- New top menu tab: **OpenClaw Bridge**
- Add/Edit/Delete OpenClaw Bridge records
- Fields:
  - Bridge ID
  - Name
  - Control URL, for example `http://127.0.0.1:18791`
  - WebSocket URL, for example `ws://127.0.0.1:18791`
  - Gateway Token
  - Agent Model ID shown in OpenWebUI
  - Fallback Provider for safe testing
  - Fallback Model
- Test Control URL button

## Added backend storage

New SQLite table:

```sql
openclaw_bridges
```

## Added backend API

```text
GET    /api/openclaw-bridges
POST   /api/openclaw-bridges
PUT    /api/openclaw-bridges/:id
DELETE /api/openclaw-bridges/:id
POST   /api/openclaw-bridges/test
POST   /api/openclaw-bridges/:id/test
GET    /openclaw/:id/control
GET    /v1/openclaw/models
POST   /v1/openclaw/:id/chat/completions
```

## Added OpenAI-compatible model listing

`GET /v1/models` now also shows bridge models like:

```text
openclaw/<bridge_id>/<agent_model>
```

Example:

```text
openclaw/openclaw_qwen/qwen_proxy/qwen2.5-coder-7b
```

## Important note

OpenClaw port `18791` is the Control UI / WebSocket gateway, not a normal OpenAI `/v1/chat/completions` API. This patch adds the dedicated bridge menu and backend bridge foundation without mixing OpenClaw into MCP Servers or Model Providers.

For safe testing, select a fallback provider such as `qwen_coder_7b`. This lets OpenWebUI call the bridge model ID without breaking existing flows. Full OpenClaw final-agent handoff requires the exact OpenClaw WebSocket message protocol mapping, which can be added later by modifying only `runOpenClawBridgeChatCompletion()`.

## OpenWebUI usage

Base URL:

```text
http://host.docker.internal:1209/v1
```

API Key:

```text
<your Kim Proxy key>
```

Then select a model beginning with:

```text
openclaw/
```
