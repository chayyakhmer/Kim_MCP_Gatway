# Kim MCP Gateway v2.1 - Security/API Patch

This patch only adds/modifies features. Existing MCP server registry, toolsets, SQLite persistence, SSE discovery, and `/toolset/:id/mcp` remain unchanged.

## Added

- Security & API tab in `/mcp_reg`
- SQLite security settings table
- API key scopes and security levels
- Full API key display remains unchanged
- Curl example API
- Toolset-specific curl example API
- Request logs in SQLite
- MCP POST API-key enforcement when enabled
- GET test endpoint can remain open for browser/curl health checks

## Security levels

- `open`: current behavior. No key required.
- `protected`: MCP POST requires API key. GET test can stay open.
- `strict`: API key required and checked against toolset scope.

## Main APIs

```cmd
curl http://localhost:1209/api/security
curl http://localhost:1209/api/curl-examples
curl http://localhost:1209/api/toolsets/testtoolset_id_1/curl
curl http://localhost:1209/api/request-logs
```

Update security:

```cmd
curl -X PUT http://localhost:1209/api/security ^
  -H "Content-Type: application/json" ^
  -d "{\"security_level\":\"protected\",\"require_api_key_for_mcp\":true,\"allow_get_test_without_key\":true,\"log_requests\":true}"
```

Create an API key:

```cmd
curl -X POST http://localhost:1209/api/api-keys ^
  -H "Content-Type: application/json" ^
  -d "{\"key_name\":\"Open WebUI Key\",\"security_level\":\"admin\"}"
```

Use MCP endpoint with key:

```cmd
curl -X POST http://localhost:1209/toolset/testtoolset_id_1/mcp ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer YOUR_FULL_API_KEY" ^
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"
```

## Security patch notes

MCP toolset endpoints are now protected by default.

Without an API key, this should return `401`:

```cmd
curl http://localhost:1209/toolset/testtoolset_id_1/mcp
```

Use an API key:

```cmd
curl http://localhost:1209/toolset/testtoolset_id_1/mcp -H "Authorization: Bearer <API_KEY>"
```

POST example:

```cmd
curl -X POST http://localhost:1209/toolset/testtoolset_id_1/mcp ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer <API_KEY>" ^
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"
```

To intentionally keep old open mode, start with:

```cmd
set ALLOW_OPEN_MCP=true
npm start
```

## Added in this patched build: Multi-output exposure

This patch is additive only. Existing MCP server registration, toolsets, API keys, logs, and `/toolset/:id/mcp` behavior are kept.

### New Add Server / Toolset option
Each server and toolset can now save `expose_outputs` as a JSON array:

```json
["mcp", "sse", "openai", "rest"]
```

The UI shows checkboxes for:
- MCP JSON-RPC
- SSE Stream
- OpenAI Tools
- REST Tools

### New direct server routes
For a server ID such as `excel_mcp`:

```text
GET/POST /server/excel_mcp/mcp
GET      /server/excel_mcp/sse
GET      /server/excel_mcp/openai/tools
POST     /server/excel_mcp/openai/tools/{toolName}
GET      /api/servers/excel_mcp/tools
```

### New toolset routes
For a toolset ID such as `finance_tools`:

```text
GET/POST /toolset/finance_tools/mcp
GET      /toolset/finance_tools/sse
GET      /toolset/finance_tools/openai/tools
POST     /toolset/finance_tools/openai/tools/{toolName}
POST     /v1/toolsets/finance_tools/tools/{toolName}
POST     /v1/toolsets/finance_tools/chat/completions
GET      /api/toolsets/finance_tools/tools
```

### Important note
The OpenAI-compatible route exposes tools and tool execution wrappers. It is not a full LLM proxy. Use it to list/call MCP tools from clients that expect OpenAI-style tool metadata.

## v2.3 Patch - Toolset Server Selection First

Additive patch only. Existing MCP server, toolset, security, log, and expose behavior remains.

### Added
- New Toolset modal now shows **Available Servers** before tool selection.
- Toolset creation now requires selecting one or more upstream servers.
- `Allow all tools` now means allow all tools only from the selected servers, not blindly from every server.
- `Pick tools one by one` now filters the picker to selected servers only.
- Toolset expose outputs are visible in the modal: MCP, SSE, OpenAI, REST.
- Added All/None quick buttons for server selection.

### Correct flow
1. Add MCP/SSE/HTTP/STDIO servers.
2. Create Toolset.
3. Select available servers.
4. Choose Allow All or Pick Tools.
5. Choose expose outputs.
6. Create toolset route(s).


## v2.4 public expose cleanup

Toolset and server public expose choices are now shown as three main output types only:

- MCP: `/toolset/{id}/mcp`
- SSE: `/toolset/{id}/sse`
- OpenAI Compatible: `/v1/toolsets/{id}/chat/completions`

OpenAI helper endpoints such as `/toolset/{id}/openai/tools` and `/toolset/{id}/openai/tools/{toolName}` remain available for testing/schema inspection, but they are not displayed as separate expose types in the UI. Existing MCP behavior is unchanged.
