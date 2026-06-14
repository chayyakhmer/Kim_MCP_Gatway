# OpenClaw Bridge Strict Mode Patch

This patch only adds/modifies. It does not remove or depreciate existing MCP Servers, Model Providers, Toolsets, API Keys, OpenAPI, agentic OpenWebUI, or existing OpenClaw Bridge routes.

## Added

- `bridge_mode` on OpenClaw Bridge entries:
  - `strict` = Strict OpenClaw only, no raw fallback.
  - `fallback` = fallback to selected Model Provider for safe/raw testing.
- `strict_no_fallback` compatibility column.
- UI field: **Bridge Mode** in the OpenClaw Bridge modal.
- Clear error response when strict mode cannot complete the OpenClaw agent handoff:
  - `OPENCLAW_BRIDGE_FAILED`
  - `OPENCLAW_STRICT_MODE_NO_RAW_FALLBACK`
- Usage logs now show whether the bridge used:
  - `OpenClaw-Bridge-Strict`
  - `OpenClaw-Bridge-Fallback`
- Fallback mode returns headers:
  - `X-Kim-OpenClaw-Bridge-Mode: fallback`
  - `X-Kim-OpenClaw-Fallback: true`

## Why

Previously, the OpenClaw bridge route could silently use fallback/raw Qwen. This made Open WebUI show an `openclaw/...` model name while the answer was actually from fallback Qwen.

Strict mode prevents fake success. If the real OpenClaw agent/runtime is not reached, Kim Proxy returns a clear error instead of pretending.

## Recommended test

In Kim Proxy → OpenClaw Bridge tab:

```text
Bridge Mode: Strict OpenClaw only - no raw fallback
```

Then in Open WebUI select:

```text
openclaw/openclaw_qwen/qwen_proxy/qwen2.5-coder-7b
```

Ask:

```text
Create a file named kim_openclaw_test.txt in your OpenClaw workspace with the exact text KIM_OPENCLAW_BRIDGE_OK, then read it back. If you cannot actually write files, reply exactly: NO_RUNTIME_ACCESS
```

Expected before real WebSocket agent protocol is mapped:

```json
{
  "error": "OPENCLAW_BRIDGE_FAILED",
  "code": "OPENCLAW_STRICT_MODE_NO_RAW_FALLBACK"
}
```

This is correct and proves Kim Proxy is no longer returning fake fallback Qwen as OpenClaw.

## Safe raw-model test

If you only want the model to reply while bridge protocol is unfinished, set:

```text
Bridge Mode: Fallback to provider if bridge cannot complete
Fallback Provider: qwen_coder_7b
Fallback Model: qwen2.5-coder-7b
```

That reply is raw/fallback Qwen, not OpenClaw agent finalization.
