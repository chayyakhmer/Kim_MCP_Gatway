# Kim MCP Gateway Patch - Custom Host When Expose

Add-only patch. No existing routes removed.

## Added

- Per-toolset custom public host field in UI: `Custom Public Host for Expose URLs`
- SQLite auto-migration column: `toolsets.public_host TEXT DEFAULT ''`
- Toolset API save/load support for `public_host`
- Toolset table shows Custom Host column
- Expose URLs use custom host when provided:
  - `/toolset/{id}/mcp`
  - `/toolset/{id}/sse`
  - `/v1/toolsets/{id}/chat/completions`
  - `/toolsets/{id}/openapi.json`
- `/api/toolsets/{id}/curl` uses the toolset custom host
- `/toolsets/{id}/openapi.json` uses custom host in OpenAPI `servers[0].url`
- Claude config generation uses custom host when provided

## DB

No manual DB renewal needed. The app auto-adds:

```sql
ALTER TABLE toolsets ADD COLUMN public_host TEXT DEFAULT '';
```

## Usage

When creating a Toolset, fill:

```text
Custom Public Host for Expose URLs = https://your-domain.com
```

Then your displayed endpoints become:

```text
https://your-domain.com/toolset/{id}/mcp
https://your-domain.com/toolset/{id}/sse
https://your-domain.com/v1/toolsets/{id}/chat/completions
https://your-domain.com/toolsets/{id}/openapi.json
```
