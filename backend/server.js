const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
const { v4: uuidv4 } = require('uuid');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT || 1209);
const DB_DIR = process.env.DB_DIR || path.join(__dirname, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DB_DIR, 'mcp_gateway.sqlite');

fs.mkdirSync(DB_DIR, { recursive: true });
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, '../frontend')));

const db = new sqlite3.Database(DB_PATH);
const run = (sql, params=[]) => new Promise((resolve,reject)=>db.run(sql, params, function(err){err?reject(err):resolve(this)}));
const get = (sql, params=[]) => new Promise((resolve,reject)=>db.get(sql, params, (err,row)=>err?reject(err):resolve(row)));
const all = (sql, params=[]) => new Promise((resolve,reject)=>db.all(sql, params, (err,rows)=>err?reject(err):resolve(rows)));

function safeJsonParse(value, fallback) { try { if (!value) return fallback; return typeof value === 'string' ? JSON.parse(value) : value; } catch { return fallback; } }
function parseHeaders(headers) { return safeJsonParse(headers, {}); }
function nowIso(){ return new Date().toISOString(); }
function cleanId(v){ return (v || uuidv4()).toString().trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-'); }
function normalizeExposeOutputs(value) {
  const raw = Array.isArray(value) ? value : safeJsonParse(value, ['mcp']);
  const allowed = new Set(['mcp','sse','openai','openapi']);
  const out = (Array.isArray(raw) ? raw : ['mcp']).map(x => String(x || '').trim().toLowerCase()).filter(x => allowed.has(x));
  return [...new Set(out.length ? out : ['mcp'])];
}
function exposureRoutes(id, outputs) {
  const expose = normalizeExposeOutputs(outputs);
  const routes = {};
  if (expose.includes('mcp')) routes.mcp = `/toolset/${id}/mcp`;
  if (expose.includes('sse')) routes.sse = `/toolset/${id}/sse`;
  if (expose.includes('openai')) routes.openai = `/v1/toolsets/${id}/chat/completions`;
  if (expose.includes('openapi')) routes.openapi = `/toolsets/${id}/openapi.json`;
  return routes;
}
function serverExposureRoutes(id, outputs) {
  const expose = normalizeExposeOutputs(outputs);
  const routes = {};
  if (expose.includes('mcp')) routes.mcp = `/server/${id}/mcp`;
  if (expose.includes('sse')) routes.sse = `/server/${id}/sse`;
  if (expose.includes('openai')) routes.openai = `/server/${id}/openai/tools`;
  if (expose.includes('openapi')) routes.openapi = `/servers/${id}/openapi.json`;
  return routes;
}

function stripTrailingSlash(v) { return String(v || '').trim().replace(/\/+$/, ''); }
function getRequestBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return stripTrailingSlash(`${proto}://${host}`);
}
async function getPublicBaseUrl(req) {
  const configured = stripTrailingSlash(await getSetting('public_base_url', ''));
  return configured || getRequestBaseUrl(req);
}
function cleanPublicHost(value) {
  const raw = stripTrailingSlash(value || '');
  return raw && /^https?:\/\//i.test(raw) ? raw : '';
}
async function getToolsetPublicBaseUrl(req, toolset) {
  const custom = cleanPublicHost(toolset && toolset.public_host);
  return custom || await getPublicBaseUrl(req);
}
function joinUrl(base, route) { return `${stripTrailingSlash(base)}${String(route || '').startsWith('/') ? route : '/' + route}`; }
async function routesWithBase(id, outputs, req, kind='toolset') {
  const base = await getPublicBaseUrl(req);
  const routes = kind === 'server' ? serverExposureRoutes(id, outputs) : exposureRoutes(id, outputs);
  return Object.fromEntries(Object.entries(routes).map(([k,v]) => [k, joinUrl(base, v)]));
}
function buildToolOpenApiSpec({ runtime, req, publicBaseUrl, kind='toolset' }) {
  const id = runtime.toolset.id;
  const titleBase = runtime.toolset.name || id;
  const executePrefix = kind === 'server' ? `/server/${id}/openai/tools` : `/toolset/${id}/openai/tools`;
  const paths = {};
  for (const t of runtime.allowedTools || []) {
    const name = t.name;
    const schema = t.inputSchema || { type: 'object', properties: {} };
    paths[`${executePrefix}/${encodeURIComponent(name)}`] = {
      post: {
        operationId: `${cleanId(id)}_${cleanId(name)}`.replace(/-/g, '_'),
        summary: t.description || `Call ${name}`,
        description: `Execute tool ${name} through Kim MCP Gateway.`,
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  arguments: schema,
                  args: schema
                },
                additionalProperties: true
              }
            }
          }
        },
        responses: {
          '200': { description: 'Tool result', content: { 'application/json': { schema: { type: 'object' } } } },
          '401': { description: 'API key required' },
          '502': { description: 'Upstream tool error' }
        }
      }
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: `${titleBase} OpenAPI Tools`,
      version: '1.0.0',
      description: `OpenAPI schema generated by Kim MCP Gateway for ${kind} ${id}. Import this URL into ChatGPT Builder Actions or other OpenAPI clients.`
    },
    servers: [{ url: publicBaseUrl }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
        apiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key' }
      }
    },
    paths
  };
}

async function addColumnIfMissing(table, name, ddl) {
  const cols = await all(`PRAGMA table_info(${table})`);
  if (!cols.some(c => c.name === name)) await run(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
async function setSettingDefault(key, value) {
  const row = await get('SELECT key FROM security_settings WHERE key=?', [key]).catch(() => null);
  if (!row) await run('INSERT INTO security_settings (key,value,updated_at) VALUES (?,?,?)', [key, value, nowIso()]);
}
async function getSetting(key, fallback='') {
  const row = await get('SELECT value FROM security_settings WHERE key=?', [key]).catch(() => null);
  return row ? row.value : fallback;
}
async function getSecuritySettings() {
  const rows = await all('SELECT key,value FROM security_settings').catch(() => []);
  const obj = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return {
    security_level: obj.security_level || 'open',
    require_api_key_for_mcp: truthyFlag(obj.require_api_key_for_mcp),
    require_api_key_for_admin_api: truthyFlag(obj.require_api_key_for_admin_api),
    log_requests: obj.log_requests === undefined ? true : truthyFlag(obj.log_requests),
    public_base_url: obj.public_base_url || '',
    allow_get_test_without_key: obj.allow_get_test_without_key === undefined ? true : truthyFlag(obj.allow_get_test_without_key)
  };
}

async function initDb() {
  await run(`CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    endpoint TEXT DEFAULT '',
    command TEXT DEFAULT '',
    args TEXT DEFAULT '[]',
    headers TEXT DEFAULT '{}',
    enabled INTEGER DEFAULT 1,
    health_status TEXT DEFAULT 'unknown',
    health_message TEXT DEFAULT '',
    last_checked_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS tool_calls (
    tool_call_id TEXT PRIMARY KEY,
    server_id TEXT,
    tool_name TEXT DEFAULT '',
    status TEXT DEFAULT 'created',
    request_json TEXT DEFAULT '{}',
    response_json TEXT DEFAULT '{}',
    error TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(server_id) REFERENCES mcp_servers(id)
  )`);
  await run(`CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    key_name TEXT NOT NULL,
    key_prefix TEXT DEFAULT '',
    api_key TEXT NOT NULL,
    access_group TEXT DEFAULT 'All Access Groups',
    enabled INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS toolsets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    server_ids TEXT DEFAULT '[]',
    tools TEXT DEFAULT '[]',
    enabled INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS model_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT DEFAULT 'openai-compatible',
    base_url TEXT DEFAULT '',
    api_key TEXT DEFAULT '',
    headers TEXT DEFAULT '{}',
    default_model TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1,
    health_status TEXT DEFAULT 'unknown',
    health_message TEXT DEFAULT '',
    last_checked_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS openclaw_bridges (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    control_url TEXT DEFAULT '',
    ws_url TEXT DEFAULT '',
    token TEXT DEFAULT '',
    agent_model TEXT DEFAULT '',
    fallback_provider_id TEXT DEFAULT '',
    fallback_model TEXT DEFAULT '',
    bridge_mode TEXT DEFAULT 'strict',
    strict_no_fallback INTEGER DEFAULT 1,
    enabled INTEGER DEFAULT 1,
    health_status TEXT DEFAULT 'unknown',
    health_message TEXT DEFAULT '',
    last_checked_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS security_settings (
    key TEXT PRIMARY KEY,
    value TEXT DEFAULT '',
    updated_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS request_logs (
    id TEXT PRIMARY KEY,
    method TEXT DEFAULT '',
    path TEXT DEFAULT '',
    api_key_id TEXT DEFAULT '',
    status_code INTEGER DEFAULT 0,
    request_json TEXT DEFAULT '{}',
    response_json TEXT DEFAULT '{}',
    ip TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  await run(`CREATE TABLE IF NOT EXISTS mcp_usage_logs (
    id TEXT PRIMARY KEY,
    time TEXT NOT NULL,
    type TEXT DEFAULT 'MCP',
    status TEXT DEFAULT 'pending',
    status_code INTEGER DEFAULT 0,
    request_id TEXT DEFAULT '',
    session_id TEXT DEFAULT '',
    tool_call_id TEXT DEFAULT '',
    api_key_id TEXT DEFAULT '',
    api_key_name TEXT DEFAULT '',
    key_hash TEXT DEFAULT '',
    toolset_id TEXT DEFAULT '',
    server_id TEXT DEFAULT '',
    server_name TEXT DEFAULT '',
    tool_name TEXT DEFAULT '',
    method TEXT DEFAULT '',
    transport TEXT DEFAULT '',
    security_level TEXT DEFAULT '',
    duration_ms INTEGER DEFAULT 0,
    ttft_ms INTEGER DEFAULT 0,
    request_bytes INTEGER DEFAULT 0,
    response_bytes INTEGER DEFAULT 0,
    client_ip TEXT DEFAULT '',
    user_agent TEXT DEFAULT '',
    error_message TEXT DEFAULT '',
    request_json TEXT DEFAULT '{}',
    response_json TEXT DEFAULT '{}',
    created_at TEXT NOT NULL
  )`);
  await addColumnIfMissing('mcp_servers', 'alias', `alias TEXT DEFAULT ''`);
  await addColumnIfMissing('mcp_servers', 'auth_type', `auth_type TEXT DEFAULT 'none'`);
  await addColumnIfMissing('mcp_servers', 'access_groups', `access_groups TEXT DEFAULT '[]'`);
  await addColumnIfMissing('mcp_servers', 'network_access', `network_access TEXT DEFAULT 'Public'`);
  await addColumnIfMissing('mcp_servers', 'credential', `credential TEXT DEFAULT ''`);
  await addColumnIfMissing('mcp_servers', 'tools', `tools TEXT DEFAULT '[]'`);
  await addColumnIfMissing('mcp_servers', 'expose_outputs', `expose_outputs TEXT DEFAULT '["mcp"]'`);
  await addColumnIfMissing('toolsets', 'allow_all', `allow_all INTEGER DEFAULT 0`);
  await addColumnIfMissing('toolsets', 'expose_outputs', `expose_outputs TEXT DEFAULT '["mcp"]'`);
  await addColumnIfMissing('toolsets', 'public_host', `public_host TEXT DEFAULT ''`);
  await addColumnIfMissing('api_keys', 'security_level', `security_level TEXT DEFAULT 'admin'`);
  await addColumnIfMissing('api_keys', 'allowed_toolsets', `allowed_toolsets TEXT DEFAULT '[]'`);
  await addColumnIfMissing('api_keys', 'allowed_servers', `allowed_servers TEXT DEFAULT '[]'`);
  await addColumnIfMissing('api_keys', 'allowed_model_providers', `allowed_model_providers TEXT DEFAULT '[]'`);
  await addColumnIfMissing('api_keys', 'allowed_openclaw_bridges', `allowed_openclaw_bridges TEXT DEFAULT '[]'`);
  await addColumnIfMissing('openclaw_bridges', 'bridge_mode', `bridge_mode TEXT DEFAULT 'strict'`);
  await addColumnIfMissing('openclaw_bridges', 'strict_no_fallback', `strict_no_fallback INTEGER DEFAULT 1`);
  await addColumnIfMissing('api_keys', 'expires_at', `expires_at TEXT DEFAULT ''`);
  await setSettingDefault('security_level', 'protected');
  await setSettingDefault('require_api_key_for_mcp', 'true');
  await setSettingDefault('require_api_key_for_admin_api', 'false');
  await setSettingDefault('log_requests', 'true');
  await setSettingDefault('allow_get_test_without_key', 'false');
  await setSettingDefault('public_base_url', '');

  // Security repair: previous builds defaulted to open mode, so existing SQLite DBs may still allow
  // GET /toolset/:id/mcp without an API key. By default, lock MCP endpoints while keeping
  // admin UI/API open enough to create/manage keys. Set ALLOW_OPEN_MCP=true if you intentionally
  // want the old open behavior.
  if (String(process.env.ALLOW_OPEN_MCP || '').toLowerCase() !== 'true') {
    const now = nowIso();
    await run(`INSERT INTO security_settings (key,value,updated_at) VALUES ('security_level','protected',?) ON CONFLICT(key) DO UPDATE SET value='protected', updated_at=excluded.updated_at`, [now]);
    await run(`INSERT INTO security_settings (key,value,updated_at) VALUES ('require_api_key_for_mcp','true',?) ON CONFLICT(key) DO UPDATE SET value='true', updated_at=excluded.updated_at`, [now]);
    await run(`INSERT INTO security_settings (key,value,updated_at) VALUES ('allow_get_test_without_key','false',?) ON CONFLICT(key) DO UPDATE SET value='false', updated_at=excluded.updated_at`, [now]);
  }
  if (process.env.REQUIRE_API_KEY_FOR_ADMIN_API !== undefined) {
    const now = nowIso();
    await run(`INSERT INTO security_settings (key,value,updated_at) VALUES ('require_api_key_for_admin_api',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, [truthyFlag(process.env.REQUIRE_API_KEY_FOR_ADMIN_API) ? 'true' : 'false', now]);
  }
  // Repair older rows from previous builds where Allow All was saved only inside the tools JSON.
  await run(`UPDATE toolsets SET allow_all=1 WHERE tools='["*"]' OR tools='["*"]' OR lower(COALESCE(tools,'')) LIKE '%"name":"*"%'`).catch(() => null);

  // Do not auto-recreate sample servers after users delete them.
  // Optional sample seed is still available for fresh demos only by setting SEED_SAMPLE_SERVER=true.
  const countRow = await get('SELECT COUNT(*) AS count FROM mcp_servers');
  const shouldSeedSample = String(process.env.SEED_SAMPLE_SERVER || '').toLowerCase() === 'true';
  if (shouldSeedSample && (!countRow || countRow.count === 0)) {
    const now = nowIso();
    await run(`INSERT INTO mcp_servers (id,name,type,alias,endpoint,enabled,health_status,tools,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['powerbi','Power BI MCP','sse','bi_mcp_server','http://localhost:1189/sse',1,'unknown',JSON.stringify(['list_tables','list_measures','query_model','create_visual']),now,now]);
  }
}

function normalizeServer(row) {
  return {
    ...row,
    alias: row.alias || row.id,
    url: row.endpoint || '',
    transport: row.type || 'sse',
    auth_type: row.auth_type || (safeJsonParse(row.headers, {})?.Authorization ? 'bearer' : 'none'),
    access_groups: safeJsonParse(row.access_groups, []),
    network_access: row.network_access || 'Public',
    credential: row.credential || '',
    enabled: Boolean(row.enabled),
    args: safeJsonParse(row.args, []),
    headers: safeJsonParse(row.headers, {}),
    tools: normalizeToolList(safeJsonParse(row.tools, [])),
    expose_outputs: normalizeExposeOutputs(row.expose_outputs),
    output_routes: serverExposureRoutes(row.id, row.expose_outputs)
  };
}

function modelProviderRoutes(id) {
  return {
    models: `/provider/${id}/v1/models`,
    chat_completions: `/provider/${id}/v1/chat/completions`,
    global_models: `/v1/models`,
    global_chat_completions: `/v1/chat/completions`
  };
}
function normalizeModelProvider(row) {
  return {
    ...row,
    type: row.type || 'openai-compatible',
    base_url: stripTrailingSlash(row.base_url || ''),
    headers: safeJsonParse(row.headers, {}),
    api_key: row.api_key || '',
    default_model: row.default_model || '',
    enabled: Boolean(row.enabled),
    output_routes: modelProviderRoutes(row.id)
  };
}

function openClawBridgeRoutes(id) {
  return {
    control_ui: `/openclaw/${id}/control`,
    openai_chat: `/v1/openclaw/${id}/chat/completions`,
    global_chat_completions: `/v1/chat/completions`,
    model_id: `openclaw/${id}`
  };
}
function normalizeOpenClawBridge(row) {
  return {
    ...row,
    control_url: stripTrailingSlash(row.control_url || ''),
    ws_url: String(row.ws_url || '').trim(),
    token: row.token || '',
    agent_model: row.agent_model || '',
    fallback_provider_id: row.fallback_provider_id || '',
    fallback_model: row.fallback_model || '',
    bridge_mode: row.bridge_mode || (row.strict_no_fallback ? 'strict' : 'fallback'),
    strict_no_fallback: row.strict_no_fallback === undefined ? true : !!row.strict_no_fallback,
    enabled: Boolean(row.enabled),
    output_routes: openClawBridgeRoutes(row.id)
  };
}
function normalizeOpenClawBridgeSaveBody(body={}) {
  return {
    id: cleanId(body.id || body.name || `openclaw_${uuidv4()}`),
    name: body.name || body.id || 'OpenClaw Bridge',
    control_url: stripTrailingSlash(body.control_url || body.controlUrl || body.url || 'http://localhost:18791'),
    ws_url: String(body.ws_url || body.wsUrl || body.websocket_url || 'ws://127.0.0.1:18791').trim(),
    token: body.token || body.gateway_token || '',
    agent_model: body.agent_model || body.model || '',
    fallback_provider_id: body.fallback_provider_id || body.provider_id || '',
    fallback_model: body.fallback_model || body.default_model || '',
    bridge_mode: ['strict','fallback'].includes(String(body.bridge_mode || '').toLowerCase()) ? String(body.bridge_mode).toLowerCase() : (body.strict_no_fallback === false ? 'fallback' : 'strict'),
    strict_no_fallback: (body.bridge_mode ? String(body.bridge_mode).toLowerCase() === 'strict' : body.strict_no_fallback !== false) ? 1 : 0,
    enabled: body.enabled === false || body.enabled === 0 || String(body.enabled).toLowerCase() === 'false' ? 0 : 1
  };
}
async function testOpenClawBridge(bridge) {
  if (!bridge.control_url && !bridge.ws_url) return { health_status:'error', health_message:'Missing Control URL or WebSocket URL' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const url = bridge.control_url || String(bridge.ws_url || '').replace(/^ws/i,'http');
    const response = await fetch(url, { method:'GET', signal:controller.signal });
    const text = await response.text().catch(()=>'');
    clearTimeout(timeout);
    const looksOpenClaw = /OpenClaw Control|openclaw-app|openclaw/i.test(text);
    return { health_status: response.ok ? 'healthy' : 'error', health_message: `${response.status} ${response.statusText}${looksOpenClaw ? ' · OpenClaw Control UI detected' : ''}`.trim() };
  } catch (err) {
    clearTimeout(timeout);
    return { health_status:'error', health_message:err.message || String(err) };
  }
}
async function loadEnabledOpenClawBridge(id) {
  const row = await get('SELECT * FROM openclaw_bridges WHERE id=? AND enabled=1', [id]).catch(() => null);
  return row ? normalizeOpenClawBridge(row) : null;
}
function isOpenClawModelName(model='') {
  return String(model || '').startsWith('openclaw/');
}
function stripOpenClawModelPrefix(model='') {
  const parts = String(model || '').split('/');
  if (parts[0] !== 'openclaw') return { bridgeId:'', modelName:model };
  const bridgeId = parts[1] || '';
  const modelName = parts.slice(2).join('/') || '';
  return { bridgeId, modelName };
}
async function runOpenClawBridgeChatCompletion(req, res, bridge, body, auth, modelName='') {
  // OpenClaw Bridge boundary:
  // - strict mode never silently falls back to the raw model.
  // - fallback mode keeps the previous safe-test behavior.
  // The exact OpenClaw Control UI WebSocket agent protocol is intentionally not faked here.
  const started = Date.now();
  const mode = (bridge.bridge_mode || (bridge.strict_no_fallback ? 'strict' : 'fallback') || 'strict').toLowerCase();
  const fallbackProviderId = bridge.fallback_provider_id || '';

  async function logBridge(status, statusCode, responseJson, toolName='') {
    await insertMcpUsageLog({
      id:`log_${uuidv4()}`, time:nowIso(), type:'OpenClawBridge', status, status_code:statusCode,
      request_id:req.headers['x-request-id'] || `req_${uuidv4()}`, api_key_id:auth.apiKey?.id || '', api_key_name:auth.apiKey?.key_name || '',
      server_id:bridge.id, server_name:bridge.name, tool_name:toolName || modelName || bridge.agent_model || '', method:'POST chat/completions bridge',
      transport: mode === 'strict' ? 'OpenClaw-Bridge-Strict' : 'OpenClaw-Bridge-Fallback', security_level:auth.settings?.security_level || '', duration_ms:Date.now()-started,
      client_ip:req.ip || req.socket?.remoteAddress || '', user_agent:req.headers['user-agent'] || '',
      request_json:safeStringifyJson(body), response_json:safeStringifyJson(responseJson), created_at:nowIso()
    }).catch(()=>null);
  }

  if (mode === 'strict') {
    const payload = {
      error: 'OPENCLAW_BRIDGE_FAILED',
      code: 'OPENCLAW_STRICT_MODE_NO_RAW_FALLBACK',
      message: 'Strict OpenClaw mode is enabled. Kim Proxy will not silently use fallback/raw Qwen. The OpenClaw Control UI WebSocket agent handoff is not completed for this bridge yet, so no raw model answer is returned.',
      bridge_id: bridge.id,
      bridge_name: bridge.name,
      bridge_mode: mode,
      control_url: bridge.control_url,
      ws_url: bridge.ws_url,
      agent_model: bridge.agent_model,
      next_step: 'Use Fallback mode only for safe raw-model testing, or patch the real OpenClaw WebSocket agent protocol mapping. This error proves the response is not fake OpenClaw.'
    };
    await logBridge('Error', 502, payload);
    return res.status(502).json(payload);
  }

  if (!fallbackProviderId) {
    const payload = {
      error: 'OpenClaw Bridge fallback mode is enabled but no fallback provider is selected.',
      bridge_id: bridge.id,
      bridge_mode: mode,
      next_step: 'Choose Fallback Provider = qwen_coder_7b and Fallback Model = qwen2.5-coder-7b for safe raw-model testing, or switch Bridge Mode to Strict OpenClaw only.',
      control_url: bridge.control_url,
      ws_url: bridge.ws_url
    };
    await logBridge('Error', 400, payload);
    return res.status(400).json(payload);
  }
  const provider = await loadEnabledProvider(fallbackProviderId);
  if (!provider) {
    const payload = { error:'Fallback model provider not found or disabled', bridge_id:bridge.id, fallback_provider_id:fallbackProviderId, bridge_mode:mode };
    await logBridge('Error', 404, payload);
    return res.status(404).json(payload);
  }
  const upstreamBody = { ...body, model: bridge.fallback_model || provider.default_model || modelName };
  delete upstreamBody.kim_openclaw_bridge;
  await logBridge('Success', 200, {fallback_provider_id:fallbackProviderId, fallback_model:upstreamBody.model, note:'Fallback mode used raw model; this is not OpenClaw agent finalization.'}, upstreamBody.model);
  res.setHeader('X-Kim-OpenClaw-Bridge-Mode', 'fallback');
  res.setHeader('X-Kim-OpenClaw-Fallback', 'true');
  return forwardToModelProvider(req,res,provider,'chat/completions',{method:'POST',body:upstreamBody,apiKey:auth.apiKey,settings:auth.settings,model:upstreamBody.model});
}

function normalizeModelProviderSaveBody(body={}) {
  return {
    id: cleanId(body.id || body.name || `provider_${uuidv4()}`),
    name: body.name || body.id || 'Untitled Model Provider',
    type: body.type || 'openai-compatible',
    base_url: stripTrailingSlash(body.base_url || body.endpoint || ''),
    api_key: body.api_key || '',
    headers: typeof body.headers === 'string' ? body.headers : JSON.stringify(body.headers || {}),
    default_model: body.default_model || body.model || '',
    enabled: body.enabled === false || body.enabled === 0 || String(body.enabled).toLowerCase() === 'false' ? 0 : 1
  };
}
function providerHeaders(provider, extra={}) {
  const h = { ...safeJsonParse(provider.headers, {}), ...extra };
  if (provider.api_key && !h.Authorization && !h.authorization) h.Authorization = `Bearer ${provider.api_key}`;
  return h;
}
function providerUrl(provider, suffix) {
  return `${stripTrailingSlash(provider.base_url || '')}/${String(suffix || '').replace(/^\/+/, '')}`;
}
async function testModelProvider(provider) {
  if (!provider.base_url) return { health_status: 'error', health_message: 'Missing Base URL' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(providerUrl(provider, 'models'), { method: 'GET', headers: providerHeaders(provider), signal: controller.signal });
    const text = await response.text().catch(() => '');
    clearTimeout(timeout);
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    const count = Array.isArray(parsed?.data) ? parsed.data.length : 0;
    return { health_status: response.ok ? 'healthy' : 'error', health_message: response.ok ? `${response.status} OK · ${count} model(s)` : `${response.status} ${response.statusText} ${text.slice(0,120)}`.trim(), models: parsed?.data || [] };
  } catch (err) {
    clearTimeout(timeout);
    return { health_status: 'error', health_message: err.message || String(err), models: [] };
  }
}
async function loadEnabledProvider(id) {
  const row = await get('SELECT * FROM model_providers WHERE id=? AND enabled=1', [id]);
  return row ? normalizeModelProvider(row) : null;
}
async function forwardToModelProvider(req, res, provider, suffix, opts={}) {
  if (!provider) return res.status(404).json({ error: 'Model provider not found or disabled' });
  if (!provider.base_url) return res.status(400).json({ error: 'Model provider Base URL is empty', model_provider_id: provider.id });
  const started = Date.now();
  const method = opts.method || req.method || 'GET';
  const url = providerUrl(provider, suffix);
  const headers = providerHeaders(provider, { accept: 'application/json' });
  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body !== undefined ? opts.body : (req.body || {}));
  }
  try {
    const upstream = await fetch(url, { method, headers, body });
    const text = await upstream.text().catch(() => '');
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    res.status(upstream.status);
    const contentType = upstream.headers.get('content-type') || 'application/json';
    res.setHeader('content-type', contentType.includes('json') ? 'application/json; charset=utf-8' : contentType);
    const out = parsed !== null ? parsed : text;
    await insertMcpUsageLog({
      id: `log_${uuidv4()}`,
      time: nowIso(),
      type: 'Model',
      status: upstream.ok ? 'Success' : 'Error',
      status_code: upstream.status,
      request_id: req.headers['x-request-id'] || `req_${uuidv4()}`,
      api_key_id: opts.apiKey?.id || '',
      api_key_name: opts.apiKey?.key_name || '',
      key_hash: opts.apiKey?.api_key ? simpleHash(opts.apiKey.api_key) : '',
      server_id: provider.id,
      server_name: provider.name,
      tool_name: req.body?.model || opts.model || '',
      method: `${method} ${suffix}`,
      transport: 'OpenAI-Compatible',
      security_level: opts.settings?.security_level || '',
      duration_ms: Date.now() - started,
      response_bytes: Buffer.byteLength(text || ''),
      request_bytes: Buffer.byteLength(body || ''),
      client_ip: req.ip || req.socket?.remoteAddress || '',
      user_agent: req.headers['user-agent'] || '',
      error_message: upstream.ok ? '' : (parsed?.error?.message || text.slice(0,200)),
      request_json: safeStringifyJson(req.body || {}),
      response_json: safeStringifyJson(parsed || { text: String(text || '').slice(0,2000) }),
      created_at: nowIso()
    }).catch(() => null);
    if (parsed !== null) return res.json(parsed);
    return res.send(text);
  } catch (err) {
    await insertMcpUsageLog({ type:'Model', status:'Error', status_code:502, server_id:provider.id, server_name:provider.name, method:`${method} ${suffix}`, transport:'OpenAI-Compatible', error_message:err.message, created_at:nowIso() }).catch(()=>null);
    return res.status(502).json({ error: 'Model provider forwarding failed', model_provider_id: provider.id, message: err.message });
  }
}
function normalizeApiKey(row) {
  return {
    ...row,
    enabled: Boolean(row.enabled),
    full_key: row.api_key,
    masked_key: row.api_key,
    security_level: row.security_level || 'admin',
    allowed_toolsets: safeJsonParse(row.allowed_toolsets, []),
    allowed_servers: safeJsonParse(row.allowed_servers, []),
    allowed_model_providers: safeJsonParse(row.allowed_model_providers, []),
    allowed_openclaw_bridges: safeJsonParse(row.allowed_openclaw_bridges, [])
  };
}
function extractApiKey(req) {
  const h = req.headers || {};
  const raw = h['x-api-key'] || h['x-litellm-api-key'] || h['authorization'] || h['Authorization'] || '';
  return String(raw).replace(/^Bearer\s+/i, '').trim();
}
async function lookupApiKey(req) {
  const key = extractApiKey(req);
  if (!key) return null;
  const row = await get('SELECT * FROM api_keys WHERE api_key=? AND enabled=1', [key]).catch(() => null);
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  return normalizeApiKey(row);
}
function apiKeyAllowsToolset(apiKey, toolsetId) {
  if (!apiKey) return false;
  if (apiKey.security_level === 'admin') return true;
  const allowed = Array.isArray(apiKey.allowed_toolsets) ? apiKey.allowed_toolsets : [];
  return allowed.length === 0 || allowed.includes(toolsetId) || allowed.includes('*');
}
function apiKeyAllowsServer(apiKey, serverId) {
  if (!apiKey) return false;
  if (apiKey.security_level === 'admin') return true;
  const allowed = Array.isArray(apiKey.allowed_servers) ? apiKey.allowed_servers : [];
  return allowed.length === 0 || allowed.includes(serverId) || allowed.includes('*');
}
function apiKeyAllowsModelProvider(apiKey, providerId) {
  if (!apiKey) return false;
  if (apiKey.security_level === 'admin') return true;
  const allowed = Array.isArray(apiKey.allowed_model_providers) ? apiKey.allowed_model_providers : [];
  return allowed.length === 0 || allowed.includes(providerId) || allowed.includes('*');
}
function apiKeyAllowsOpenClawBridge(apiKey, bridgeId) {
  if (!apiKey) return false;
  if (apiKey.security_level === 'admin') return true;
  const allowed = Array.isArray(apiKey.allowed_openclaw_bridges) ? apiKey.allowed_openclaw_bridges : [];
  return allowed.length === 0 || allowed.includes(bridgeId) || allowed.includes('*');
}
async function requireApiKeyForOpenClawBridge(req, res, bridgeId='*') {
  const settings = await getSecuritySettings();
  const strict = settings.security_level === 'strict';
  const protectedMode = settings.security_level === 'protected' || strict || settings.require_api_key_for_mcp;
  if (!protectedMode) return { ok: true, settings, apiKey: null };
  if (req.method === 'GET' && settings.allow_get_test_without_key) return { ok: true, settings, apiKey: null };
  const apiKey = await lookupApiKey(req);
  if (!apiKey) {
    res.status(401).json({ error: 'API key required', security_level: settings.security_level, headers: ['Authorization: Bearer <key>', 'x-api-key: <key>'] });
    return { ok: false, settings, apiKey: null };
  }
  if (bridgeId !== '*' && !apiKeyAllowsOpenClawBridge(apiKey, bridgeId)) {
    res.status(403).json({ error: 'API key not allowed for this openclaw_bridge', bridge_id: bridgeId });
    return { ok: false, settings, apiKey };
  }
  return { ok: true, settings, apiKey };
}
async function requireApiKeyForModelProvider(req, res, providerId='*') {
  const settings = await getSecuritySettings();
  const strict = settings.security_level === 'strict';
  const protectedMode = settings.security_level === 'protected' || strict || settings.require_api_key_for_mcp;
  if (!protectedMode) return { ok: true, settings, apiKey: null };
  if (req.method === 'GET' && settings.allow_get_test_without_key) return { ok: true, settings, apiKey: null };
  const apiKey = await lookupApiKey(req);
  if (!apiKey) {
    res.status(401).json({ error: 'API key required', security_level: settings.security_level, headers: ['Authorization: Bearer <key>', 'x-api-key: <key>'] });
    return { ok: false, settings, apiKey: null };
  }
  if (providerId !== '*' && !apiKeyAllowsModelProvider(apiKey, providerId)) {
    res.status(403).json({ error: 'API key not allowed for this model_provider', model_provider_id: providerId });
    return { ok: false, settings, apiKey };
  }
  return { ok: true, settings, apiKey };
}
async function requireApiKeyForMcp(req, res, resourceId, resourceType='toolset') {
  const settings = await getSecuritySettings();
  const strict = settings.security_level === 'strict';
  const protectedMode = settings.security_level === 'protected' || strict || settings.require_api_key_for_mcp;
  if (!protectedMode) return { ok: true, settings, apiKey: null };
  if (req.method === 'GET' && settings.allow_get_test_without_key) return { ok: true, settings, apiKey: null };
  const apiKey = await lookupApiKey(req);
  if (!apiKey) {
    res.status(401).json({ error: 'API key required', security_level: settings.security_level, headers: ['Authorization: Bearer <key>', 'x-api-key: <key>'] });
    return { ok: false, settings, apiKey: null };
  }
  const allowed = resourceType === 'server' ? apiKeyAllowsServer(apiKey, resourceId) : apiKeyAllowsToolset(apiKey, resourceId);
  if (!allowed) {
    res.status(403).json({ error: `API key not allowed for this ${resourceType}`, [`${resourceType}_id`]: resourceId });
    return { ok: false, settings, apiKey };
  }
  return { ok: true, settings, apiKey };
}
async function requireApiKeyForAdminApi(req, res) {
  const settings = await getSecuritySettings();
  const protectedMode = settings.security_level === 'strict' || settings.require_api_key_for_admin_api;
  if (!protectedMode) return { ok: true, settings, apiKey: null };
  const apiKey = await lookupApiKey(req);
  if (!apiKey) {
    res.status(401).json({ error: 'Admin API key required', security_level: settings.security_level, headers: ['Authorization: Bearer <key>', 'x-api-key: <key>'] });
    return { ok: false, settings, apiKey: null };
  }
  if (apiKey.security_level !== 'admin') {
    res.status(403).json({ error: 'Admin API requires an admin-level API key' });
    return { ok: false, settings, apiKey };
  }
  return { ok: true, settings, apiKey };
}

async function adminApiGuard(req, res, next) {
  // Security endpoints and API key creation remain open unless strict/admin protection is enabled,
  // so the first key can still be created from the UI. When strict/admin protection is enabled,
  // read/write admin routes require an admin API key.
  if (req.path === '/security' || req.path === '/security/test-key' || req.path === '/api-keys') {
    const settings = await getSecuritySettings().catch(() => ({ security_level: 'protected', require_api_key_for_admin_api: false }));
    if (!(settings.security_level === 'strict' || settings.require_api_key_for_admin_api)) return next();
  }
  const auth = await requireApiKeyForAdminApi(req, res);
  if (!auth.ok) return;
  next();
}

async function logRequestRow(req, statusCode, responseJson={}) {
  const settings = await getSecuritySettings().catch(() => ({log_requests:true}));
  if (!settings.log_requests) return;
  const apiKey = await lookupApiKey(req).catch(() => null);
  const body = req.body && Object.keys(req.body || {}).length ? req.body : {};
  await run(`INSERT INTO request_logs (id,method,path,api_key_id,status_code,request_json,response_json,ip,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    [`req_${uuidv4()}`, req.method, req.originalUrl || req.url, apiKey?.id || '', statusCode || 0, JSON.stringify(body), JSON.stringify(responseJson || {}), req.ip || '', nowIso()]).catch(() => null);
}

function safeStringifyJson(value, maxChars = 20000) {
  try {
    const text = JSON.stringify(value == null ? {} : value);
    return text.length > maxChars ? text.slice(0, maxChars) + '...[truncated]' : text;
  } catch {
    return '{}';
  }
}
function simpleHash(value) {
  const str = String(value || '');
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16).padStart(8, '0');
}
function extractJsonRpcToolName(body) {
  if (!body || typeof body !== 'object') return '';
  if (body.method === 'tools/call') return body.params?.name || '';
  if (body.method) return body.method;
  return '';
}
async function insertMcpUsageLog(row) {
  const settings = await getSecuritySettings().catch(() => ({ log_requests: true }));
  if (!settings.log_requests) return;
  await run(`INSERT INTO mcp_usage_logs (
    id,time,type,status,status_code,request_id,session_id,tool_call_id,api_key_id,api_key_name,key_hash,toolset_id,server_id,server_name,tool_name,method,transport,security_level,duration_ms,ttft_ms,request_bytes,response_bytes,client_ip,user_agent,error_message,request_json,response_json,created_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    row.id || `log_${uuidv4()}`,
    row.time || nowIso(),
    row.type || 'MCP',
    row.status || 'pending',
    row.status_code || 0,
    row.request_id || '',
    row.session_id || '',
    row.tool_call_id || '',
    row.api_key_id || '',
    row.api_key_name || '',
    row.key_hash || '',
    row.toolset_id || '',
    row.server_id || '',
    row.server_name || '',
    row.tool_name || '',
    row.method || '',
    row.transport || '',
    row.security_level || '',
    row.duration_ms || 0,
    row.ttft_ms || 0,
    row.request_bytes || 0,
    row.response_bytes || 0,
    row.client_ip || '',
    row.user_agent || '',
    row.error_message || '',
    row.request_json || '{}',
    row.response_json || '{}',
    row.created_at || nowIso()
  ]).catch(err => console.error('mcp_usage_log insert failed:', err.message));
}
function installMcpTelemetryMiddleware() {
  app.use('/toolset/:id/mcp', async (req, res, next) => {
    const started = Date.now();
    const requestId = req.headers['x-request-id'] || `req_${uuidv4()}`;
    const sessionId = req.headers['mcp-session-id'] || req.headers['x-session-id'] || '';
    let firstWriteAt = 0;
    let responseBytes = 0;
    let capturedResponse = null;
    let statusFromResponse = '';
    let toolCallIdFromResponse = '';
    res.setHeader('x-request-id', requestId);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origJson = res.json.bind(res);
    res.write = function(chunk, encoding, cb) {
      if (!firstWriteAt) firstWriteAt = Date.now();
      if (chunk) responseBytes += Buffer.byteLength(Buffer.isBuffer(chunk) ? chunk : String(chunk), encoding);
      return origWrite(chunk, encoding, cb);
    };
    res.end = function(chunk, encoding, cb) {
      if (!firstWriteAt) firstWriteAt = Date.now();
      if (chunk) responseBytes += Buffer.byteLength(Buffer.isBuffer(chunk) ? chunk : String(chunk), encoding);
      return origEnd(chunk, encoding, cb);
    };
    res.json = function(obj) {
      capturedResponse = obj;
      try {
        statusFromResponse = obj?.error ? 'Error' : (res.statusCode >= 400 ? 'Error' : 'Success');
        toolCallIdFromResponse = obj?.tool_call_id || obj?.error?.data?.tool_call_id || '';
      } catch {}
      return origJson(obj);
    };
    res.on('finish', async () => {
      try {
        const apiKey = await lookupApiKey(req).catch(() => null);
        const settings = await getSecuritySettings().catch(() => ({}));
        const duration = Date.now() - started;
        const reqBody = req.body && Object.keys(req.body || {}).length ? req.body : {};
        const requestText = safeStringifyJson(reqBody);
        const responseText = safeStringifyJson(capturedResponse || {});
        const status = statusFromResponse || (res.statusCode >= 200 && res.statusCode < 400 ? 'Success' : res.statusCode === 401 || res.statusCode === 403 ? 'Blocked' : 'Error');
        await insertMcpUsageLog({
          id: `log_${uuidv4()}`,
          time: nowIso(),
          type: req.body?.method === 'tools/call' ? 'Tool' : 'MCP',
          status,
          status_code: res.statusCode,
          request_id: requestId,
          session_id: String(sessionId || ''),
          tool_call_id: toolCallIdFromResponse,
          api_key_id: apiKey?.id || '',
          api_key_name: apiKey?.key_name || '',
          key_hash: apiKey?.api_key ? simpleHash(apiKey.api_key) : '',
          toolset_id: req.params.id,
          server_id: capturedResponse?.server_id || '',
          server_name: capturedResponse?.server_name || '',
          tool_name: extractJsonRpcToolName(reqBody),
          method: reqBody.method || req.method,
          transport: 'HTTP',
          security_level: settings.security_level || '',
          duration_ms: duration,
          ttft_ms: firstWriteAt ? firstWriteAt - started : duration,
          request_bytes: Buffer.byteLength(requestText),
          response_bytes: responseBytes || Buffer.byteLength(responseText),
          client_ip: req.ip || req.socket?.remoteAddress || '',
          user_agent: req.headers['user-agent'] || '',
          error_message: capturedResponse?.error?.message || (res.statusCode >= 400 ? res.statusMessage || '' : ''),
          request_json: requestText,
          response_json: responseText,
          created_at: nowIso()
        });
      } catch (err) { console.error('MCP telemetry finish failed:', err.message); }
    });
    next();
  });
}
function truthyFlag(value) {
  return value === 1 || value === true || ['1','true','yes','on','all'].includes(String(value || '').toLowerCase());
}
function normalizeToolsetToolStrings(value) {
  const raw = Array.isArray(value) ? value : safeJsonParse(value, []);
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object') out.push(item.qualified_name || item.qualifiedName || item.id || item.name || '');
  }
  return [...new Set(out.map(x => String(x || '').trim()).filter(Boolean))];
}
function normalizeToolset(row) {
  const toolStrings = normalizeToolsetToolStrings(row.tools);
  const allowAllFlag = truthyFlag(row.allow_all) || toolStrings.includes('*');
  return {
    ...row,
    enabled: Boolean(row.enabled),
    allow_all: allowAllFlag,
    server_ids: Array.isArray(row.server_ids) ? row.server_ids : safeJsonParse(row.server_ids, []),
    tools: allowAllFlag ? ['*'] : toolStrings,
    expose_outputs: normalizeExposeOutputs(row.expose_outputs),
    public_host: cleanPublicHost(row.public_host || ''),
    output_routes: exposureRoutes(row.id, row.expose_outputs),
    public_output_routes: row.public_host ? Object.fromEntries(Object.entries(exposureRoutes(row.id, row.expose_outputs)).map(([k,v]) => [k, joinUrl(cleanPublicHost(row.public_host), v)])) : null
  };
}

async function checkHttpLikeServer(server) {
  if (!server.endpoint) return { health_status: 'error', health_message: 'Missing endpoint' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(server.endpoint, { method: 'GET', headers: parseHeaders(server.headers), signal: controller.signal });
    clearTimeout(timeout);
    const ok = response.status >= 200 && response.status < 500;
    return { health_status: ok ? 'healthy' : 'error', health_message: `${response.status} ${response.statusText || ''}`.trim() };
  } catch (err) {
    clearTimeout(timeout);
    return { health_status: 'error', health_message: err.message || String(err) };
  }
}
async function checkStdioServer(server) {
  if (!server.command) return { health_status: 'error', health_message: 'Missing command' };
  const args = Array.isArray(server.args) ? server.args : safeJsonParse(server.args, []);
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(server.command, args, { shell: true, stdio: ['ignore','pipe','pipe'] });
    const timer = setTimeout(() => { if (!settled) { settled = true; child.kill(); resolve({ health_status: 'healthy', health_message: 'Process started successfully' }); } }, 1500);
    child.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ health_status: 'error', health_message: err.message }); } });
    child.on('exit', (code) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ health_status: code === 0 ? 'healthy' : 'warning', health_message: `Process exited with code ${code}` }); } });
  });
}

function parseRpcText(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  try { return JSON.parse(trimmed); } catch {}
  const dataLines = trimmed.split(/\r?\n/).filter(l => l.trim().startsWith('data:')).map(l => l.replace(/^data:\s?/, '').trim()).filter(Boolean);
  for (let i = dataLines.length - 1; i >= 0; i--) {
    try { return JSON.parse(dataLines[i]); } catch {}
  }
  return null;
}

function normalizeToolObject(t) {
  if (typeof t === 'string') return { name: t, description: '' };
  if (!t || !t.name) return null;
  return {
    name: String(t.name),
    description: t.description ? String(t.description) : '',
    inputSchema: t.inputSchema || t.input_schema || t.schema || null
  };
}
function normalizeToolList(tools) {
  if (!Array.isArray(tools)) return [];
  const map = new Map();
  for (const raw of tools) {
    const t = normalizeToolObject(raw);
    if (t && !map.has(t.name)) map.set(t.name, t);
  }
  return [...map.values()];
}
function extractToolsFromRpc(value) {
  const tools = value?.result?.tools || value?.tools || value?.result?.capabilities?.tools || [];
  return normalizeToolList(tools);
}

function resolveUrl(baseUrl, maybePath) {
  try { return new URL(maybePath, baseUrl).toString(); } catch { return maybePath; }
}
async function rpcPost(url, headers, body, sessionId) {
  const mergedHeaders = { ...headers, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' };
  if (sessionId) mergedHeaders['mcp-session-id'] = sessionId;
  const response = await fetch(url, { method: 'POST', headers: mergedHeaders, body: JSON.stringify(body) });
  const text = await response.text().catch(() => '');
  const parsed = parseRpcText(text);
  return { response, parsed, text, sessionId: response.headers.get('mcp-session-id') || sessionId || '' };
}
async function discoverStreamableTools(server) {
  const headers = parseHeaders(server.headers);
  let init = await rpcPost(server.endpoint, headers, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'kim-mcp-gateway', version: '1.0.0' } }
  });
  await rpcPost(server.endpoint, headers, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, init.sessionId).catch(()=>null);
  const listed = await rpcPost(server.endpoint, headers, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, init.sessionId);
  return { tools: extractToolsFromRpc(listed.parsed), detail: listed.parsed || listed.text || `${listed.response.status} ${listed.response.statusText}` };
}
async function openSseForDiscovery(server) {
  const controller = new AbortController();
  const headers = { ...parseHeaders(server.headers), accept: 'text/event-stream' };
  const response = await fetch(server.endpoint, { method: 'GET', headers, signal: controller.signal });
  if (!response.ok) throw new Error(`SSE open failed: ${response.status} ${response.statusText}`);
  if (!response.body) throw new Error('SSE response has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let messageEndpoint = '';
  const pending = new Map();

  function parseBlock(block) {
    const lines = String(block).split(/\r?\n/);
    let event = 'message';
    const dataParts = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) dataParts.push(line.slice(5).trim());
    }
    return { event, data: dataParts.join('\n') };
  }

  function handleData(event, data) {
    if (!data) return;
    if (event === 'endpoint' && !messageEndpoint) {
      messageEndpoint = resolveUrl(server.endpoint, data);
      return;
    }
    let parsed = null;
    try { parsed = JSON.parse(data); } catch { return; }
    const id = parsed && parsed.id != null ? String(parsed.id) : '';
    if (id && pending.has(id)) {
      pending.get(id).resolve(parsed);
      pending.delete(id);
    }
  }

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';
        for (const part of parts) {
          const { event, data } = parseBlock(part);
          handleData(event, data);
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      for (const item of pending.values()) item.reject(err);
      pending.clear();
    }
  })().catch(() => null);

  async function waitForEndpoint(timeoutMs = 6000) {
    const start = Date.now();
    while (!messageEndpoint && Date.now() - start < timeoutMs) {
      await new Promise(r => setTimeout(r, 50));
    }
    if (!messageEndpoint) throw new Error('Could not read MCP SSE message endpoint');
    return messageEndpoint;
  }

  function waitForResponse(id, timeoutMs = 8000) {
    id = String(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for SSE response id ${id}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
    });
  }

  function close() {
    for (const item of pending.values()) item.reject(new Error('SSE discovery closed'));
    pending.clear();
    try { controller.abort(); } catch {}
    try { reader.cancel().catch(() => null); } catch {}
  }

  return { waitForEndpoint, waitForResponse, close, pump };
}

async function ssePostOnly(url, headers, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
    body: JSON.stringify(body)
  });
  const text = await response.text().catch(() => '');
  return { response, text, parsed: parseRpcText(text) };
}

async function discoverSseTools(server) {
  const sse = await openSseForDiscovery(server);
  try {
    const messageUrl = await sse.waitForEndpoint();
    const headers = parseHeaders(server.headers);

    const initBody = {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'kim-mcp-gateway', version: '1.0.0' }
      }
    };
    const initWait = sse.waitForResponse(1).catch(err => ({ error: { message: err.message } }));
    const initPost = await ssePostOnly(messageUrl, headers, initBody);
    const initResult = initPost.parsed && (initPost.parsed.result || initPost.parsed.error) ? initPost.parsed : await initWait;
    if (initResult && initResult.error) throw new Error(initResult.error.message || JSON.stringify(initResult.error));

    await ssePostOnly(messageUrl, headers, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }).catch(()=>null);

    const listBody = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
    const listWait = sse.waitForResponse(2).catch(err => ({ error: { message: err.message } }));
    const listPost = await ssePostOnly(messageUrl, headers, listBody);
    const listed = listPost.parsed && (listPost.parsed.result || listPost.parsed.error) ? listPost.parsed : await listWait;
    if (listed && listed.error) throw new Error(listed.error.message || JSON.stringify(listed.error));

    return { tools: extractToolsFromRpc(listed), detail: listed || listPost.text || `${listPost.response.status} ${listPost.response.statusText}`, message_endpoint: messageUrl };
  } finally {
    sse.close();
  }
}

async function discoverTools(server) {
  const s = normalizeServer({ ...server, args: JSON.stringify(server.args || []), headers: JSON.stringify(server.headers || {}), tools: JSON.stringify(server.tools || []) });
  if (!s.enabled) return { tools: [], message: 'Server disabled' };
  if (s.type === 'stdio') return { tools: [], message: 'STDIO discovery is not available from the browser UI. Add tools manually or connect through an HTTP/SSE wrapper.' };
  if (!s.endpoint) return { tools: [], message: 'Missing endpoint' };
  if (s.type === 'sse' || /\/sse\/?$/i.test(s.endpoint)) return discoverSseTools(s);
  if (['streamable-http','http'].includes(s.type)) return discoverStreamableTools(s);
  return { tools: [], message: `Tool discovery not supported for ${s.type}` };
}

async function healthCheck(server) {
  const s = normalizeServer(server);
  if (!s.enabled) return { health_status: 'disabled', health_message: 'Server disabled' };
  if (['sse','streamable-http','http','websocket'].includes(s.type)) return checkHttpLikeServer(s);
  if (s.type === 'stdio') return checkStdioServer(s);
  return { health_status: 'warning', health_message: `Unknown type: ${s.type}` };
}

app.use('/api', adminApiGuard);

app.get('/api/servers', async (req,res)=>{ try { res.json((await all('SELECT * FROM mcp_servers ORDER BY created_at DESC')).map(normalizeServer)); } catch(err){ res.status(500).json({error:err.message}); } });
app.post('/api/servers/test', async (req,res)=>{ try { res.json(await healthCheck({ ...req.body, id:req.body.id || 'unsaved', name:req.body.name || 'Unsaved' })); } catch(err){ res.status(500).json({error:err.message}); } });
app.post('/api/servers/discover-tools', async (req,res)=>{ try { const result = await discoverTools({ ...req.body, id:req.body.id || 'unsaved', name:req.body.name || 'Unsaved' }); res.json(result); } catch(err){ res.status(500).json({error:err.message, tools: []}); } });
app.post('/api/servers', async (req,res)=>{
  try {
    const now = nowIso(); const id = cleanId(req.body.id || req.body.name); const type = req.body.type || req.body.transport || 'sse';
    await run(`INSERT INTO mcp_servers (id,name,type,alias,endpoint,command,args,headers,auth_type,access_groups,network_access,credential,tools,expose_outputs,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, req.body.name || id, type, req.body.alias || id, req.body.endpoint || req.body.url || '', req.body.command || '', JSON.stringify(Array.isArray(req.body.args)?req.body.args:safeJsonParse(req.body.args,[])), JSON.stringify(parseHeaders(req.body.headers)), req.body.auth_type || 'none', JSON.stringify(Array.isArray(req.body.access_groups)?req.body.access_groups:safeJsonParse(req.body.access_groups,[])), req.body.network_access || 'Public', req.body.credential || '', JSON.stringify(Array.isArray(req.body.tools)?req.body.tools:safeJsonParse(req.body.tools,[])), JSON.stringify(normalizeExposeOutputs(req.body.expose_outputs || req.body.outputs || ['mcp'])), req.body.enabled === false ? 0 : 1, now, now]);
    res.status(201).json(normalizeServer(await get('SELECT * FROM mcp_servers WHERE id=?',[id])));
  } catch(err){ res.status(400).json({error:err.message}); }
});
app.put('/api/servers/:id', async (req,res)=>{
  try {
    const current = await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id]); if(!current) return res.status(404).json({error:'Server not found'});
    const merged = { ...normalizeServer(current), ...req.body }; const now = nowIso();
    await run(`UPDATE mcp_servers SET name=?,type=?,alias=?,endpoint=?,command=?,args=?,headers=?,auth_type=?,access_groups=?,network_access=?,credential=?,tools=?,expose_outputs=?,enabled=?,updated_at=? WHERE id=?`,
      [merged.name, merged.type || merged.transport || 'sse', merged.alias || req.params.id, merged.endpoint || merged.url || '', merged.command || '', JSON.stringify(Array.isArray(merged.args)?merged.args:safeJsonParse(merged.args,[])), JSON.stringify(parseHeaders(merged.headers)), merged.auth_type || 'none', JSON.stringify(Array.isArray(merged.access_groups)?merged.access_groups:safeJsonParse(merged.access_groups,[])), merged.network_access || 'Public', merged.credential || '', JSON.stringify(Array.isArray(merged.tools)?merged.tools:safeJsonParse(merged.tools,[])), JSON.stringify(normalizeExposeOutputs(merged.expose_outputs || merged.outputs || ['mcp'])), merged.enabled ? 1 : 0, now, req.params.id]);
    res.json(normalizeServer(await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id])));
  } catch(err){ res.status(400).json({error:err.message}); }
});
app.delete('/api/servers/:id', async (req,res)=>{ try{ await run('DELETE FROM mcp_servers WHERE id=?',[req.params.id]); res.json({success:true}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/servers/:id/tools', async (req,res)=>{ try{ const row=await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'Server not found'}); res.json({server_id:req.params.id, tools:normalizeServer(row).tools}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/mcp-servers/:id/tools', async (req,res)=>{ try{ const row=await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'Server not found'}); res.json({server_id:req.params.id, tools:normalizeServer(row).tools}); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/mcp-servers/:id/discover-tools', async (req,res)=>{ try{ const row=await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'Server not found'}); const result=await discoverTools(row); if(Array.isArray(result.tools) && result.tools.length){ const now=nowIso(); await run('UPDATE mcp_servers SET tools=?,updated_at=? WHERE id=?',[JSON.stringify(result.tools),now,req.params.id]); } res.json({server_id:req.params.id,...result}); } catch(err){res.status(500).json({error:err.message, tools:[]});} });
app.post('/api/servers/:id/discover-tools', async (req,res)=>{ try{ const row=await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'Server not found'}); const result=await discoverTools(row); if(Array.isArray(result.tools) && result.tools.length){ const now=nowIso(); await run('UPDATE mcp_servers SET tools=?,updated_at=? WHERE id=?',[JSON.stringify(result.tools),now,req.params.id]); } res.json({server_id:req.params.id,...result}); } catch(err){res.status(500).json({error:err.message, tools:[]});} });
app.post('/api/servers/:id/health', async (req,res)=>{ try{ const row=await get('SELECT * FROM mcp_servers WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'Server not found'}); const result=await healthCheck(row); const now=nowIso(); await run('UPDATE mcp_servers SET health_status=?,health_message=?,last_checked_at=?,updated_at=? WHERE id=?',[result.health_status,result.health_message,now,now,req.params.id]); res.json({id:req.params.id,...result,last_checked_at:now}); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/health/check-all', async (req,res)=>{ try{ const rows=await all('SELECT * FROM mcp_servers ORDER BY created_at DESC'); const results=[]; for(const row of rows){ const result=await healthCheck(row); const now=nowIso(); await run('UPDATE mcp_servers SET health_status=?,health_message=?,last_checked_at=?,updated_at=? WHERE id=?',[result.health_status,result.health_message,now,now,row.id]); results.push({id:row.id,name:row.name,...result,last_checked_at:now}); } res.json(results); } catch(err){res.status(500).json({error:err.message});} });

app.get('/api/tool-calls', async (req,res)=>{ try{ const rows=await all('SELECT * FROM tool_calls ORDER BY created_at DESC LIMIT 100'); res.json(rows.map(r=>({...r,request_json:safeJsonParse(r.request_json,{}),response_json:safeJsonParse(r.response_json,{})}))); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/tool-calls', async (req,res)=>{ try{ const now=nowIso(); const id=req.body.tool_call_id || `call_${uuidv4()}`; await run(`INSERT INTO tool_calls (tool_call_id,server_id,tool_name,status,request_json,response_json,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,[id,req.body.server_id||'',req.body.tool_name||'',req.body.status||'created',JSON.stringify(req.body.request_json||{}),JSON.stringify(req.body.response_json||{}),req.body.error||'',now,now]); res.status(201).json(await get('SELECT * FROM tool_calls WHERE tool_call_id=?',[id])); } catch(err){res.status(400).json({error:err.message});} });

app.get('/api/api-keys', async (req,res)=>{ try{ res.json((await all('SELECT * FROM api_keys ORDER BY created_at DESC')).map(normalizeApiKey)); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/api-keys', async (req,res)=>{ try{ const now=nowIso(); const id=req.body.id || `key_${uuidv4()}`; const key=req.body.api_key || `sk-${uuidv4().replace(/-/g,'')}`; await run(`INSERT INTO api_keys (id,key_name,key_prefix,api_key,access_group,security_level,allowed_toolsets,allowed_servers,expires_at,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,[id,req.body.key_name||'Default API Key',key.slice(0,7),key,req.body.access_group||'All Access Groups',req.body.security_level||'admin',JSON.stringify(Array.isArray(req.body.allowed_toolsets)?req.body.allowed_toolsets:[]),JSON.stringify(Array.isArray(req.body.allowed_servers)?req.body.allowed_servers:[]),req.body.expires_at||'',req.body.enabled===false?0:1,now,now]); res.status(201).json(normalizeApiKey(await get('SELECT * FROM api_keys WHERE id=?',[id]))); } catch(err){res.status(400).json({error:err.message});} });
app.put('/api/api-keys/:id', async (req,res)=>{ try{ const cur=await get('SELECT * FROM api_keys WHERE id=?',[req.params.id]); if(!cur) return res.status(404).json({error:'API key not found'}); const merged={...normalizeApiKey(cur),...req.body}; const now=nowIso(); await run(`UPDATE api_keys SET key_name=?,access_group=?,security_level=?,allowed_toolsets=?,allowed_servers=?,expires_at=?,enabled=?,updated_at=? WHERE id=?`,[merged.key_name,merged.access_group||'All Access Groups',merged.security_level||'admin',JSON.stringify(Array.isArray(merged.allowed_toolsets)?merged.allowed_toolsets:[]),JSON.stringify(Array.isArray(merged.allowed_servers)?merged.allowed_servers:[]),merged.expires_at||'',merged.enabled?1:0,now,req.params.id]); res.json(normalizeApiKey(await get('SELECT * FROM api_keys WHERE id=?',[req.params.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.delete('/api/api-keys/:id', async (req,res)=>{ try{ await run('DELETE FROM api_keys WHERE id=?',[req.params.id]); res.json({success:true}); } catch(err){res.status(500).json({error:err.message});} });


app.get('/api/security', async (req,res)=>{ try{ res.json(await getSecuritySettings()); } catch(err){res.status(500).json({error:err.message});} });
app.put('/api/security', async (req,res)=>{ try{ const allowedLevels=['open','protected','strict']; const body=req.body||{}; const updates={}; if(body.security_level!==undefined){ if(!allowedLevels.includes(body.security_level)) return res.status(400).json({error:'security_level must be open, protected, or strict'}); updates.security_level=body.security_level; } for(const k of ['require_api_key_for_mcp','require_api_key_for_admin_api','log_requests','allow_get_test_without_key']){ if(body[k]!==undefined) updates[k]=truthyFlag(body[k])?'true':'false'; } const now=nowIso(); for(const [k,v] of Object.entries(updates)){ await run('INSERT INTO security_settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',[k,String(v),now]); } res.json(await getSecuritySettings()); } catch(err){res.status(400).json({error:err.message});} });
app.post('/api/security/test-key', async (req,res)=>{ try{ const fakeReq={headers:{authorization:`Bearer ${req.body.api_key||''}`}}; const key=await lookupApiKey(fakeReq); res.json({valid:!!key, api_key:key?{id:key.id,key_name:key.key_name,security_level:key.security_level,allowed_toolsets:key.allowed_toolsets}:null}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/request-logs', async (req,res)=>{ try{ const rows=await all('SELECT * FROM request_logs ORDER BY created_at DESC LIMIT 200'); res.json(rows.map(r=>({...r,request_json:safeJsonParse(r.request_json,{}),response_json:safeJsonParse(r.response_json,{})}))); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/usage-logs', async (req,res)=>{ try{
  const limit = Math.min(Number(req.query.limit || 200), 1000);
  const rows = await all(`SELECT * FROM mcp_usage_logs ORDER BY created_at DESC LIMIT ?`, [limit]);
  res.json(rows.map(r=>({...r,request_json:safeJsonParse(r.request_json,{}),response_json:safeJsonParse(r.response_json,{})})));
} catch(err){res.status(500).json({error:err.message});} });
app.get('/api/usage-logs/:id', async (req,res)=>{ try{
  const row = await get(`SELECT * FROM mcp_usage_logs WHERE id=?`, [req.params.id]);
  if(!row) return res.status(404).json({error:'Log not found'});
  res.json({...row,request_json:safeJsonParse(row.request_json,{}),response_json:safeJsonParse(row.response_json,{})});
} catch(err){res.status(500).json({error:err.message});} });
app.get('/api/usage-analytics', async (req,res)=>{ try{
  const total = await get(`SELECT COUNT(*) AS n FROM mcp_usage_logs`);
  const success = await get(`SELECT COUNT(*) AS n FROM mcp_usage_logs WHERE status='Success'`);
  const blocked = await get(`SELECT COUNT(*) AS n FROM mcp_usage_logs WHERE status='Blocked'`);
  const errors = await get(`SELECT COUNT(*) AS n FROM mcp_usage_logs WHERE status='Error'`);
  const avg = await get(`SELECT ROUND(AVG(duration_ms),0) AS n FROM mcp_usage_logs WHERE duration_ms>0`);
  const last15 = await get(`SELECT COUNT(*) AS n FROM mcp_usage_logs WHERE datetime(created_at) >= datetime('now','-15 minutes')`);
  const top_tools = await all(`SELECT COALESCE(NULLIF(tool_name,''),'(non-tool)') AS name, COUNT(*) AS count, ROUND(AVG(duration_ms),0) AS avg_ms FROM mcp_usage_logs GROUP BY COALESCE(NULLIF(tool_name,''),'(non-tool)') ORDER BY count DESC LIMIT 10`);
  const by_status = await all(`SELECT status, COUNT(*) AS count FROM mcp_usage_logs GROUP BY status ORDER BY count DESC`);
  const slow = await all(`SELECT id,created_at,tool_name,method,duration_ms,status,error_message FROM mcp_usage_logs ORDER BY duration_ms DESC LIMIT 10`);
  res.json({total:total.n||0,success:success.n||0,blocked:blocked.n||0,errors:errors.n||0,avg_ms:avg.n||0,last_15_min:last15.n||0,top_tools,by_status,slow});
} catch(err){res.status(500).json({error:err.message});} });
app.get('/api/curl-examples', async (req,res)=>{ try{ const rows=await all('SELECT id,name FROM toolsets ORDER BY created_at DESC LIMIT 20'); const first=rows[0]?.id || 'testtoolset_id_1'; const base=await getPublicBaseUrl(req); res.json({base_url:base, security: await getSecuritySettings(), examples:{openapi:`curl ${base}/toolsets/${first}/openapi.json`,get_toolset_test:`curl ${base}/toolset/${first}/mcp`,tools_list:`curl -X POST ${base}/toolset/${first}/mcp -H "Content-Type: application/json" -H "Authorization: Bearer <API_KEY>" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"`,tool_call:`curl -X POST ${base}/toolset/${first}/mcp -H "Content-Type: application/json" -H "Authorization: Bearer <API_KEY>" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"connection_operations\",\"arguments\":{\"request\":{\"operation\":\"ListConnections\"}}}}"`}}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/toolsets/:id/curl', async (req,res)=>{ try{ const ts=await get('SELECT * FROM toolsets WHERE id=?',[req.params.id]); if(!ts) return res.status(404).json({error:'Toolset not found'}); const base=await getToolsetPublicBaseUrl(req, ts); res.json({toolset_id:req.params.id, endpoint:`${base}/toolset/${req.params.id}/mcp`, openapi:`${base}/toolsets/${req.params.id}/openapi.json`, examples:{openapi:`curl ${base}/toolsets/${req.params.id}/openapi.json`,test:`curl ${base}/toolset/${req.params.id}/mcp`,initialize:`curl -X POST ${base}/toolset/${req.params.id}/mcp -H "Content-Type: application/json" -H "Authorization: Bearer <API_KEY>" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{},\"clientInfo\":{\"name\":\"curl\",\"version\":\"1.0\"}}}"`,tools_list:`curl -X POST ${base}/toolset/${req.params.id}/mcp -H "Content-Type: application/json" -H "Authorization: Bearer <API_KEY>" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}"`}}); } catch(err){res.status(500).json({error:err.message});} });


app.put('/api/settings/public-base-url', async (req,res)=>{ try{ const auth = await requireApiKeyForAdminApi(req, res); if (!auth.ok) return; const raw = String(req.body.public_base_url || '').trim(); if (raw && !/^https?:\/\//i.test(raw)) return res.status(400).json({error:'public_base_url must start with http:// or https://'}); const val = stripTrailingSlash(raw); const now=nowIso(); await run(`INSERT INTO security_settings (key,value,updated_at) VALUES ('public_base_url',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,[val,now]); res.json({success:true, public_base_url:val}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/toolsets', async (req,res)=>{ try{ res.json((await all('SELECT * FROM toolsets ORDER BY created_at DESC')).map(normalizeToolset)); } catch(err){res.status(500).json({error:err.message});} });
function normalizeToolsetSaveBody(body={}) {
  const incomingTools = normalizeToolsetToolStrings(body.tools);
  const allowAll = truthyFlag(body.allow_all) || body.mode === 'all' || incomingTools.includes('*');
  const serverIds = Array.isArray(body.server_ids) ? body.server_ids : safeJsonParse(body.server_ids, []);
  return {
    id: cleanId(body.id || body.name || `toolset_${uuidv4()}`),
    name: body.name || body.id || 'Untitled Toolset',
    description: body.description || '',
    server_ids: [...new Set(serverIds.map(x => String(x || '').trim()).filter(Boolean))],
    tools: allowAll ? ['*'] : incomingTools.filter(x => x !== '*'),
    allow_all: allowAll ? 1 : 0,
    enabled: body.enabled === false || body.enabled === 0 || String(body.enabled).toLowerCase() === 'false' ? 0 : 1,
    expose_outputs: normalizeExposeOutputs(body.expose_outputs || body.outputs || ['mcp']),
    public_host: cleanPublicHost(body.public_host || body.custom_host || body.base_url || '')
  };
}
app.post('/api/toolsets', async (req,res)=>{ try{ const now=nowIso(); const b=normalizeToolsetSaveBody(req.body); await run(`INSERT INTO toolsets (id,name,description,server_ids,tools,allow_all,expose_outputs,public_host,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[b.id,b.name,b.description,JSON.stringify(b.server_ids),JSON.stringify(b.tools),b.allow_all,JSON.stringify(b.expose_outputs),b.public_host,b.enabled,now,now]); res.status(201).json(normalizeToolset(await get('SELECT * FROM toolsets WHERE id=?',[b.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.put('/api/toolsets/:id', async (req,res)=>{ try{ const cur=await get('SELECT * FROM toolsets WHERE id=?',[req.params.id]); if(!cur) return res.status(404).json({error:'Toolset not found'}); const old=normalizeToolset(cur); const b=normalizeToolsetSaveBody({...old,...req.body,id:req.params.id}); const now=nowIso(); await run(`UPDATE toolsets SET name=?,description=?,server_ids=?,tools=?,allow_all=?,expose_outputs=?,public_host=?,enabled=?,updated_at=? WHERE id=?`,[b.name,b.description,JSON.stringify(b.server_ids),JSON.stringify(b.tools),b.allow_all,JSON.stringify(b.expose_outputs),b.public_host,b.enabled,now,req.params.id]); res.json(normalizeToolset(await get('SELECT * FROM toolsets WHERE id=?',[req.params.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.post('/api/toolsets/:id/allow-all', async (req,res)=>{ try{ const cur=await get('SELECT * FROM toolsets WHERE id=?',[req.params.id]); if(!cur) return res.status(404).json({error:'Toolset not found'}); const now=nowIso(); await run(`UPDATE toolsets SET tools=?,allow_all=?,updated_at=? WHERE id=?`,[JSON.stringify(['*']),1,now,req.params.id]); res.json(normalizeToolset(await get('SELECT * FROM toolsets WHERE id=?',[req.params.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.delete('/api/toolsets/:id', async (req,res)=>{ try{ await run('DELETE FROM toolsets WHERE id=?',[req.params.id]); res.json({success:true}); } catch(err){res.status(500).json({error:err.message});} });


// Model Providers: separate OpenAI-compatible chat model forwarding layer.
app.get('/api/model-providers', async (req,res)=>{ try{ res.json((await all('SELECT * FROM model_providers ORDER BY created_at DESC')).map(normalizeModelProvider)); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/model-providers/test', async (req,res)=>{ try{ const b=normalizeModelProviderSaveBody(req.body); res.json(await testModelProvider(b)); } catch(err){res.status(500).json({error:err.message, models:[]});} });
app.post('/api/model-providers', async (req,res)=>{ try{ const now=nowIso(); const b=normalizeModelProviderSaveBody(req.body); await run(`INSERT INTO model_providers (id,name,type,base_url,api_key,headers,default_model,enabled,health_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[b.id,b.name,b.type,b.base_url,b.api_key,b.headers,b.default_model,b.enabled,'unknown',now,now]); res.status(201).json(normalizeModelProvider(await get('SELECT * FROM model_providers WHERE id=?',[b.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.put('/api/model-providers/:id', async (req,res)=>{ try{ const cur=await get('SELECT * FROM model_providers WHERE id=?',[req.params.id]); if(!cur) return res.status(404).json({error:'Model provider not found'}); const old=normalizeModelProvider(cur); const b=normalizeModelProviderSaveBody({...old,...req.body,id:req.params.id}); const now=nowIso(); await run(`UPDATE model_providers SET name=?,type=?,base_url=?,api_key=?,headers=?,default_model=?,enabled=?,updated_at=? WHERE id=?`,[b.name,b.type,b.base_url,b.api_key,b.headers,b.default_model,b.enabled,now,req.params.id]); res.json(normalizeModelProvider(await get('SELECT * FROM model_providers WHERE id=?',[req.params.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.delete('/api/model-providers/:id', async (req,res)=>{ try{ await run('DELETE FROM model_providers WHERE id=?',[req.params.id]); res.json({success:true}); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/model-providers/:id/test', async (req,res)=>{ try{ const row=await get('SELECT * FROM model_providers WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'Model provider not found'}); const result=await testModelProvider(normalizeModelProvider(row)); const now=nowIso(); await run('UPDATE model_providers SET health_status=?,health_message=?,last_checked_at=?,updated_at=? WHERE id=?',[result.health_status,result.health_message,now,now,req.params.id]); res.json({id:req.params.id,...result,last_checked_at:now}); } catch(err){res.status(500).json({error:err.message});} });


// OpenClaw Bridge: configuration layer for OpenWebUI -> Kim Proxy -> OpenClaw agent architecture.
app.get('/api/openclaw-bridges', async (req,res)=>{ try{ res.json((await all('SELECT * FROM openclaw_bridges ORDER BY created_at DESC')).map(normalizeOpenClawBridge)); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/openclaw-bridges/test', async (req,res)=>{ try{ const b=normalizeOpenClawBridgeSaveBody(req.body); res.json(await testOpenClawBridge(b)); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/openclaw-bridges', async (req,res)=>{ try{ const now=nowIso(); const b=normalizeOpenClawBridgeSaveBody(req.body); await run(`INSERT INTO openclaw_bridges (id,name,control_url,ws_url,token,agent_model,fallback_provider_id,fallback_model,bridge_mode,strict_no_fallback,enabled,health_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[b.id,b.name,b.control_url,b.ws_url,b.token,b.agent_model,b.fallback_provider_id,b.fallback_model,b.bridge_mode,b.strict_no_fallback,b.enabled,'unknown',now,now]); res.status(201).json(normalizeOpenClawBridge(await get('SELECT * FROM openclaw_bridges WHERE id=?',[b.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.put('/api/openclaw-bridges/:id', async (req,res)=>{ try{ const cur=await get('SELECT * FROM openclaw_bridges WHERE id=?',[req.params.id]); if(!cur) return res.status(404).json({error:'OpenClaw Bridge not found'}); const old=normalizeOpenClawBridge(cur); const b=normalizeOpenClawBridgeSaveBody({...old,...req.body,id:req.params.id}); const now=nowIso(); await run(`UPDATE openclaw_bridges SET name=?,control_url=?,ws_url=?,token=?,agent_model=?,fallback_provider_id=?,fallback_model=?,bridge_mode=?,strict_no_fallback=?,enabled=?,updated_at=? WHERE id=?`,[b.name,b.control_url,b.ws_url,b.token,b.agent_model,b.fallback_provider_id,b.fallback_model,b.bridge_mode,b.strict_no_fallback,b.enabled,now,req.params.id]); res.json(normalizeOpenClawBridge(await get('SELECT * FROM openclaw_bridges WHERE id=?',[req.params.id]))); } catch(err){res.status(400).json({error:err.message});} });
app.delete('/api/openclaw-bridges/:id', async (req,res)=>{ try{ await run('DELETE FROM openclaw_bridges WHERE id=?',[req.params.id]); res.json({success:true}); } catch(err){res.status(500).json({error:err.message});} });
app.post('/api/openclaw-bridges/:id/test', async (req,res)=>{ try{ const row=await get('SELECT * FROM openclaw_bridges WHERE id=?',[req.params.id]); if(!row) return res.status(404).json({error:'OpenClaw Bridge not found'}); const result=await testOpenClawBridge(normalizeOpenClawBridge(row)); const now=nowIso(); await run('UPDATE openclaw_bridges SET health_status=?,health_message=?,last_checked_at=?,updated_at=? WHERE id=?',[result.health_status,result.health_message,now,now,req.params.id]); res.json({id:req.params.id,...result,last_checked_at:now}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/openclaw/:id/control', async (req,res)=>{ try{ const row=await get('SELECT * FROM openclaw_bridges WHERE id=?',[req.params.id]); if(!row) return res.status(404).send('OpenClaw Bridge not found'); const b=normalizeOpenClawBridge(row); if(!b.control_url) return res.status(400).send('Missing OpenClaw Control URL'); res.redirect(b.control_url); } catch(err){res.status(500).send(err.message);} });
app.get('/v1/openclaw/models', async (req,res)=>{ try{ const auth=await requireApiKeyForOpenClawBridge(req,res,'*'); if(!auth.ok) return; const rows=(await all('SELECT * FROM openclaw_bridges WHERE enabled=1 ORDER BY created_at DESC')).map(normalizeOpenClawBridge); res.json({object:'list', data: rows.map(b=>({id:`openclaw/${b.id}/${b.agent_model || b.fallback_model || 'agent'}`,object:'model',owned_by:'kim-proxy-openclaw-bridge',bridge_id:b.id,bridge_name:b.name,control_url:b.control_url,ws_url:b.ws_url}))}); } catch(err){res.status(500).json({error:err.message});} });
app.post('/v1/openclaw/:id/chat/completions', async (req,res)=>{ try{ const auth=await requireApiKeyForOpenClawBridge(req,res,req.params.id); if(!auth.ok) return; const bridge=await loadEnabledOpenClawBridge(req.params.id); if(!bridge) return res.status(404).json({error:'OpenClaw Bridge not found or disabled',bridge_id:req.params.id}); const body={...(req.body||{})}; const modelName=body.model || bridge.agent_model || bridge.fallback_model || ''; return runOpenClawBridgeChatCompletion(req,res,bridge,body,auth,modelName); } catch(err){res.status(500).json({error:err.message});} });

app.get('/api/config/claude', async (req,res)=>{ try{ const toolsets=(await all('SELECT * FROM toolsets WHERE enabled=1 ORDER BY created_at DESC')).map(normalizeToolset); const mcpServers={}; for(const t of toolsets){ if((t.expose_outputs||[]).includes('mcp')) { const base = t.public_host || `http://localhost:${PORT}`; mcpServers[t.id]={url:`${base}/toolset/${t.id}/mcp`,headers:{Authorization:'Bearer <API_KEY>'}}; } } res.json({mcpServers, note:'This config exposes gateway toolsets, not raw upstream servers. Use the UI Expose Outputs to enable MCP/SSE/OpenAI routes.'}); } catch(err){res.status(500).json({error:err.message});} });
app.get('/api/db/info', async (req,res)=>{ try{ const serverCount=await get('SELECT COUNT(*) AS count FROM mcp_servers'); const callCount=await get('SELECT COUNT(*) AS count FROM tool_calls'); const keyCount=await get('SELECT COUNT(*) AS count FROM api_keys'); const toolsetCount=await get('SELECT COUNT(*) AS count FROM toolsets'); const modelProviderCount=await get('SELECT COUNT(*) AS count FROM model_providers').catch(()=>({count:0})); const openClawBridgeCount=await get('SELECT COUNT(*) AS count FROM openclaw_bridges').catch(()=>({count:0})); const logCount=await get('SELECT COUNT(*) AS count FROM mcp_usage_logs').catch(()=>({count:0})); res.json({db_path:DB_PATH,servers:serverCount.count,tool_calls:callCount.count,api_keys:keyCount.count,toolsets:toolsetCount.count,model_providers:modelProviderCount.count||0,openclaw_bridges:openClawBridgeCount.count||0,usage_logs:logCount.count}); } catch(err){res.status(500).json({error:err.message});} });


async function loadToolsetRuntime(toolsetId) {
  const tsRow = await get('SELECT * FROM toolsets WHERE id=?', [toolsetId]);
  if (!tsRow) return null;
  const toolset = normalizeToolset(tsRow);
  if (!toolset.enabled) return { toolset, servers: [], allowedTools: [], disabled: true, discovery: [] };

  let servers = (await all('SELECT * FROM mcp_servers WHERE enabled=1 ORDER BY created_at DESC')).map(normalizeServer);
  if (Array.isArray(toolset.server_ids) && toolset.server_ids.length) {
    const allowed = new Set(toolset.server_ids);
    servers = servers.filter(s => allowed.has(s.id));
  }

  // If a toolset has no picked tools, treat it as Allow All.
  // The UI never allows creating a picked toolset with zero tools, so this safely repairs old rows where allow_all was not saved.
  const allowAll = !!toolset.allow_all || (Array.isArray(toolset.tools) && (toolset.tools.includes('*') || toolset.tools.length === 0));
  const discovery = [];
  const allowedTools = [];

  for (const server of servers) {
    let serverTools = normalizeToolList(server.tools || []);
    let discoveryMessage = serverTools.length ? `Using ${serverTools.length} cached tool(s)` : 'No cached tools';

    // Important patch: when toolset is Allow All, do not depend only on saved tool rows.
    // If tools are empty, retrieve live from the MCP server, save to SQLite, then expose them.
    if (allowAll && serverTools.length === 0) {
      try {
        const result = await discoverTools(server);
        serverTools = normalizeToolList(result.tools || []);
        discoveryMessage = serverTools.length ? `Discovered ${serverTools.length} tool(s) live` : (result.message || 'Discovery returned no tools');
        if (serverTools.length) {
          await run('UPDATE mcp_servers SET tools=?,health_status=?,health_message=?,last_checked_at=?,updated_at=? WHERE id=?',
            [JSON.stringify(serverTools), 'healthy', discoveryMessage, nowIso(), nowIso(), server.id]);
          server.tools = serverTools;
          server.health_status = 'healthy';
          server.health_message = discoveryMessage;
        }
      } catch (err) {
        discoveryMessage = err.message || String(err);
        await run('UPDATE mcp_servers SET health_status=?,health_message=?,last_checked_at=?,updated_at=? WHERE id=?',
          ['error', discoveryMessage, nowIso(), nowIso(), server.id]).catch(()=>null);
        server.health_status = 'error';
        server.health_message = discoveryMessage;
      }
    }

    discovery.push({ server_id: server.id, server_name: server.name, endpoint: server.endpoint, tools_count: serverTools.length, message: discoveryMessage });

    for (const tool of serverTools) {
      const qualified = `${server.id}:${tool.name}`;
      if (allowAll || toolset.tools.includes(qualified) || toolset.tools.includes(tool.name)) {
        allowedTools.push({ ...tool, server_id: server.id, server_name: server.name, qualified_name: qualified });
      }
    }
  }
  return { toolset, servers, allowedTools, disabled: false, allowAll, discovery };
}


async function loadServerRuntime(serverId) {
  const row = await get('SELECT * FROM mcp_servers WHERE id=?', [serverId]);
  if (!row) return null;
  const server = normalizeServer(row);
  const serverTools = normalizeToolList(server.tools || []);
  return {
    toolset: { id: server.id, name: server.name, description: `Direct server exposure for ${server.name}`, enabled: server.enabled, expose_outputs: server.expose_outputs, output_routes: serverExposureRoutes(server.id, server.expose_outputs) },
    servers: server.enabled ? [server] : [],
    allowedTools: server.enabled ? serverTools.map(t => ({ ...t, server_id: server.id, server_name: server.name, qualified_name: `${server.id}:${t.name}` })) : [],
    disabled: !server.enabled,
    allowAll: true,
    discovery: [{ server_id: server.id, server_name: server.name, endpoint: server.endpoint, tools_count: serverTools.length, message: serverTools.length ? `Using ${serverTools.length} cached tool(s)` : 'No cached tools' }]
  };
}

async function recordToolCall(serverId, toolName, status, requestJson, responseJson, error='') {
  const now = nowIso();
  const id = `call_${uuidv4()}`;
  await run(`INSERT INTO tool_calls (tool_call_id,server_id,tool_name,status,request_json,response_json,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    [id, serverId || '', toolName || '', status || 'created', JSON.stringify(requestJson || {}), JSON.stringify(responseJson || {}), error || '', now, now]);
  return id;
}

async function callStreamableTool(server, toolName, args) {
  const headers = parseHeaders(server.headers);
  const init = await rpcPost(server.endpoint, headers, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'kim-mcp-gateway', version: '1.0.0' } }
  });
  await rpcPost(server.endpoint, headers, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, init.sessionId).catch(()=>null);
  const called = await rpcPost(server.endpoint, headers, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args || {} } }, init.sessionId);
  if (called.parsed) return called.parsed;
  throw new Error(called.text || `${called.response.status} ${called.response.statusText}`);
}

async function callSseTool(server, toolName, args) {
  const sse = await openSseForDiscovery(server);
  try {
    const messageUrl = await sse.waitForEndpoint();
    const headers = parseHeaders(server.headers);
    const initWait = sse.waitForResponse(1).catch(err => ({ error: { message: err.message } }));
    const initPost = await ssePostOnly(messageUrl, headers, { jsonrpc:'2.0', id:1, method:'initialize', params:{ protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{ name:'kim-mcp-gateway', version:'1.0.0' } } });
    const initResult = initPost.parsed && (initPost.parsed.result || initPost.parsed.error) ? initPost.parsed : await initWait;
    if (initResult && initResult.error) throw new Error(initResult.error.message || JSON.stringify(initResult.error));
    await ssePostOnly(messageUrl, headers, { jsonrpc:'2.0', method:'notifications/initialized', params:{} }).catch(()=>null);
    const callWait = sse.waitForResponse(2).catch(err => ({ error: { message: err.message } }));
    const callPost = await ssePostOnly(messageUrl, headers, { jsonrpc:'2.0', id:2, method:'tools/call', params:{ name: toolName, arguments: args || {} } });
    const result = callPost.parsed && (callPost.parsed.result || callPost.parsed.error) ? callPost.parsed : await callWait;
    if (!result) throw new Error(callPost.text || `${callPost.response.status} ${callPost.response.statusText}`);
    return result;
  } finally { sse.close(); }
}

async function callToolOnServer(server, toolName, args) {
  if (server.type === 'sse' || /\/sse\/?$/i.test(server.endpoint || '')) return callSseTool(server, toolName, args);
  if (['streamable-http','http'].includes(server.type)) return callStreamableTool(server, toolName, args);
  throw new Error(`Tool calls are not supported for ${server.type} in this gateway yet.`);
}


function toolToOpenAiFunction(t) {
  return { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.inputSchema || { type: 'object', properties: {} } } };
}


// === Agentic OpenAI-compatible tool bridge patch ===
// This layer lets Open WebUI / OpenAI-compatible clients use Kim Proxy as BOTH:
// 1) a model proxy, and 2) an agentic tool runner over enabled MCP toolsets.
// It does not remove or change existing MCP routes. It only adds new /v1 tools and agent behavior.
function openAiSafeToolName(parts) {
  return String(parts.filter(Boolean).join('__')).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}
function toolToOpenAiFunctionNamed(t, nameOverride) {
  return {
    type: 'function',
    function: {
      name: nameOverride || t.name,
      description: `${t.description || ''}\n\nKim route: toolset=${t.toolset_id || ''}; server=${t.server_id || ''}; tool=${t.name || ''}`.trim(),
      parameters: t.inputSchema || { type: 'object', properties: {} }
    }
  };
}
function extractToolResultText(value) {
  const result = value?.result || value?.upstream?.result || value?.upstream || value;
  const content = result?.content || result?.structuredContent || result?.data;
  if (Array.isArray(content)) {
    return content.map(item => {
      if (typeof item === 'string') return item;
      if (item?.type === 'text') return item.text || '';
      return safeStringifyJson(item, 4000);
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'string') return content;
  if (result?.text) return String(result.text);
  return safeStringifyJson(result, 6000);
}
async function loadAllAgenticTools(apiKey) {
  const rows = await all('SELECT * FROM toolsets WHERE enabled=1 ORDER BY created_at DESC').catch(() => []);
  const out = [];
  const map = new Map();
  for (const row of rows) {
    const toolset = normalizeToolset(row);
    if (!apiKeyAllowsToolset(apiKey || { security_level: 'admin' }, toolset.id)) continue;
    const runtime = await loadToolsetRuntime(toolset.id).catch(err => ({ error: err.message, allowedTools: [] }));
    if (!runtime || runtime.disabled || runtime.error) continue;
    // For OpenAI tool calling, only include toolsets with openai exposure enabled OR allow all when no exposure is set.
    const exposed = normalizeExposeOutputs(runtime.toolset.expose_outputs || []);
    if (!exposed.includes('openai')) continue;
    for (const t of runtime.allowedTools || []) {
      const safeName = openAiSafeToolName(['kim', runtime.toolset.id, t.server_id, t.name]);
      const enriched = { ...t, toolset_id: runtime.toolset.id, toolset_name: runtime.toolset.name, openai_name: safeName };
      out.push({ tool: enriched, runtime });
      map.set(safeName, { tool: enriched, runtime });
    }
  }
  return { tools: out, map };
}
function parseToolArgs(args) {
  if (!args) return {};
  if (typeof args === 'object') return args;
  try { return JSON.parse(args); } catch { return { value: String(args) }; }
}
function extractAssistantMessage(payload) {
  return payload?.choices?.[0]?.message || null;
}
function hasToolCalls(message) {
  return Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
}
async function callProviderJson(provider, body, timeoutSeconds=300) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutSeconds) * 1000);
  try {
    const response = await fetch(providerUrl(provider, 'chat/completions'), {
      method: 'POST',
      headers: providerHeaders(provider, { 'content-type': 'application/json', accept: 'application/json' }),
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await response.text().catch(() => '');
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    if (!response.ok) {
      const msg = parsed?.error?.message || text || `${response.status} ${response.statusText}`;
      const err = new Error(msg); err.statusCode = response.status; err.payload = parsed || { text }; throw err;
    }
    return parsed || { text };
  } finally { clearTimeout(timer); }
}
async function runAgenticChatCompletion(req, res, provider, body, auth, modelName) {
  const started = Date.now();
  const maxToolRounds = Number(body.kim_max_tool_rounds || body.max_tool_rounds || 4);
  const toolMode = body.tool_choice || body.kim_tool_choice || 'auto';
  const { tools, map } = await loadAllAgenticTools(auth.apiKey);
  const openaiTools = tools.map(x => toolToOpenAiFunctionNamed(x.tool, x.tool.openai_name));
  const messages = Array.isArray(body.messages) ? [...body.messages] : [];
  const trace = [];
  let upstreamBody = { ...body, model: modelName, messages, tools: openaiTools, tool_choice: toolMode, stream: false };
  delete upstreamBody.kim_agentic; delete upstreamBody.kim_max_tool_rounds; delete upstreamBody.max_tool_rounds; delete upstreamBody.kim_tool_choice;

  let finalPayload = null;
  for (let round = 0; round <= maxToolRounds; round++) {
    const payload = await callProviderJson(provider, upstreamBody, Number(provider.timeoutSeconds || 300));
    finalPayload = payload;
    const msg = extractAssistantMessage(payload);
    if (!hasToolCalls(msg)) break;
    upstreamBody.messages.push(msg);
    for (const tc of msg.tool_calls) {
      const fn = tc.function || {};
      const info = map.get(fn.name);
      const args = parseToolArgs(fn.arguments);
      if (!info) {
        const errText = `Kim Proxy tool not found: ${fn.name}`;
        trace.push({ tool_call_id: tc.id, name: fn.name, status: 'error', error: errText });
        upstreamBody.messages.push({ role: 'tool', tool_call_id: tc.id, name: fn.name, content: errText });
        continue;
      }
      try {
        const result = await callRuntimeTool(info.runtime, info.tool.qualified_name || info.tool.name, args, req);
        const text = extractToolResultText(result);
        trace.push({ tool_call_id: tc.id, name: fn.name, original_tool: info.tool.name, server_id: info.tool.server_id, toolset_id: info.tool.toolset_id, status: 'success', gateway_tool_call_id: result.callId });
        upstreamBody.messages.push({ role: 'tool', tool_call_id: tc.id, name: fn.name, content: text });
      } catch (err) {
        const errText = err.message || String(err);
        trace.push({ tool_call_id: tc.id, name: fn.name, status: 'error', error: errText, gateway_tool_call_id: err.tool_call_id || '' });
        upstreamBody.messages.push({ role: 'tool', tool_call_id: tc.id, name: fn.name, content: `Tool error: ${errText}` });
      }
    }
    upstreamBody = { ...upstreamBody, messages: upstreamBody.messages };
  }
  if (finalPayload && typeof finalPayload === 'object') {
    finalPayload.kim_proxy = {
      mode: 'agentic_tools',
      provider_id: provider.id,
      model: modelName,
      tool_count: openaiTools.length,
      trace,
      duration_ms: Date.now() - started
    };
  }
  await insertMcpUsageLog({
    id: `log_${uuidv4()}`,
    time: nowIso(),
    type: 'Agent',
    status: 'Success',
    status_code: 200,
    request_id: req.headers['x-request-id'] || `req_${uuidv4()}`,
    api_key_id: auth.apiKey?.id || '',
    api_key_name: auth.apiKey?.key_name || '',
    key_hash: auth.apiKey?.api_key ? simpleHash(auth.apiKey.api_key) : '',
    server_id: provider.id,
    server_name: provider.name,
    tool_name: modelName,
    method: 'POST chat/completions agentic',
    transport: 'OpenAI-Compatible+MCP',
    security_level: auth.settings?.security_level || '',
    duration_ms: Date.now() - started,
    request_bytes: Buffer.byteLength(safeStringifyJson(body)),
    response_bytes: Buffer.byteLength(safeStringifyJson(finalPayload)),
    client_ip: req.ip || req.socket?.remoteAddress || '',
    user_agent: req.headers['user-agent'] || '',
    request_json: safeStringifyJson(body),
    response_json: safeStringifyJson(finalPayload),
    created_at: nowIso()
  }).catch(() => null);
  return res.json(finalPayload);
}
function isAgenticModelName(modelName) {
  const m = String(modelName || '');
  return m.startsWith('agent/') || m.startsWith('kim-agent/') || m.startsWith('agent:') || m.endsWith(':agent');
}
function stripAgentModelPrefix(modelName) {
  let m = String(modelName || '');
  m = m.replace(/^kim-agent\//, '').replace(/^agent\//, '').replace(/^agent:/, '').replace(/:agent$/, '');
  return m;
}
async function ensureExposure(req, res, runtime, output) {
  const exposed = normalizeExposeOutputs(runtime?.toolset?.expose_outputs || ['mcp']);
  if (!exposed.includes(output)) {
    res.status(404).json({ error: `${output} output is not enabled for this toolset`, enabled_outputs: exposed, toolset_id: req.params.id });
    return false;
  }
  return true;
}
async function callRuntimeTool(runtime, toolName, args, req) {
  const selected = runtime.allowedTools.find(t => t.name === toolName || t.qualified_name === toolName);
  if (!selected) throw Object.assign(new Error(`Tool not allowed or not found: ${toolName}`), { statusCode: 404 });
  const server = runtime.servers.find(s => s.id === selected.server_id);
  const callId = await recordToolCall(server.id, selected.name, 'running', { toolName, args }, {}, '');
  try {
    const upstream = await callToolOnServer(server, selected.name, args || {});
    await run('UPDATE tool_calls SET status=?,response_json=?,updated_at=? WHERE tool_call_id=?', ['success', JSON.stringify(upstream), nowIso(), callId]);
    return { upstream, callId, selected, server };
  } catch (err) {
    await run('UPDATE tool_calls SET status=?,error=?,updated_at=? WHERE tool_call_id=?', ['error', err.message || String(err), nowIso(), callId]).catch(()=>null);
    err.tool_call_id = callId;
    throw err;
  }
}

installMcpTelemetryMiddleware();


// OpenAI-compatible model provider proxy routes.
app.get('/provider/:id/v1/models', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,req.params.id); if(!auth.ok) return;
    const provider=await loadEnabledProvider(req.params.id); if(!provider) return res.status(404).json({error:'Model provider not found or disabled'});
    return forwardToModelProvider(req,res,provider,'models',{method:'GET',apiKey:auth.apiKey,settings:auth.settings});
  }catch(err){res.status(500).json({error:err.message});}
});
app.post('/provider/:id/v1/chat/completions', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,req.params.id); if(!auth.ok) return;
    const provider=await loadEnabledProvider(req.params.id); if(!provider) return res.status(404).json({error:'Model provider not found or disabled'});
    const body={...(req.body||{})}; if(!body.model && provider.default_model) body.model=provider.default_model;
    return forwardToModelProvider(req,res,provider,'chat/completions',{method:'POST',body,apiKey:auth.apiKey,settings:auth.settings,model:body.model});
  }catch(err){res.status(500).json({error:err.message});}
});

app.get('/v1/tools', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,'*'); if(!auth.ok) return;
    const { tools } = await loadAllAgenticTools(auth.apiKey);
    res.json({ object:'list', data: tools.map(x => toolToOpenAiFunctionNamed(x.tool, x.tool.openai_name)), kim_proxy:{ mode:'agentic_tools', count:tools.length } });
  }catch(err){res.status(500).json({error:err.message});}
});
app.get('/v1/agent/tools', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,'*'); if(!auth.ok) return;
    const { tools } = await loadAllAgenticTools(auth.apiKey);
    res.json({ object:'list', data: tools.map(x => ({ name:x.tool.openai_name, original_name:x.tool.name, qualified_name:x.tool.qualified_name, server_id:x.tool.server_id, server_name:x.tool.server_name, toolset_id:x.tool.toolset_id, toolset_name:x.tool.toolset_name, schema:x.tool.inputSchema || {type:'object',properties:{}} })) });
  }catch(err){res.status(500).json({error:err.message});}
});
app.post('/v1/agent/chat/completions', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,'*'); if(!auth.ok) return;
    const body={...(req.body||{}), kim_agentic:true};
    let providerId='', modelName=stripAgentModelPrefix(body.model||'');
    if(String(modelName).includes('/')){ const parts=String(modelName).split('/'); providerId=parts.shift(); modelName=parts.join('/'); }
    let provider=providerId ? await loadEnabledProvider(providerId) : null;
    if(!provider){ const rows=(await all('SELECT * FROM model_providers WHERE enabled=1 ORDER BY created_at DESC')).map(normalizeModelProvider); provider=rows.find(p=>p.default_model && p.default_model===modelName) || rows[0]; }
    if(!provider) return res.status(404).json({error:'No enabled model providers'});
    if(!modelName) modelName=provider.default_model;
    return runAgenticChatCompletion(req,res,provider,{...body,model:modelName},auth,modelName);
  }catch(err){res.status(err.statusCode || 500).json({error:err.message, detail:err.payload || null});}
});
app.get('/v1/models', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,'*'); if(!auth.ok) return;
    const providers=(await all('SELECT * FROM model_providers WHERE enabled=1 ORDER BY created_at DESC')).map(normalizeModelProvider);
    const data=[];
    for(const p of providers){
      try{
        const r=await fetch(providerUrl(p,'models'),{headers:providerHeaders(p)}); const j=await r.json();
        for(const m of (j.data||[])) {
          data.push({...m,id:`${p.id}/${m.id}`,provider_id:p.id,provider_name:p.name,root:m.root||m.id});
          data.push({...m,id:`agent/${p.id}/${m.id}`,object:'model',owned_by:'kim-proxy-agentic',provider_id:p.id,provider_name:p.name,root:m.root||m.id, kim_agentic:true});
        }
      }catch(err){
        data.push({id:`${p.id}/${p.default_model||'unavailable'}`,object:'model',owned_by:p.name,provider_id:p.id,error:err.message});
        data.push({id:`agent/${p.id}/${p.default_model||'unavailable'}`,object:'model',owned_by:'kim-proxy-agentic',provider_id:p.id,error:err.message, kim_agentic:true});
      }
    }
    const bridges=(await all('SELECT * FROM openclaw_bridges WHERE enabled=1 ORDER BY created_at DESC').catch(()=>[])).map(normalizeOpenClawBridge);
    for (const b of bridges) data.push({id:`openclaw/${b.id}/${b.agent_model || b.fallback_model || 'agent'}`,object:'model',owned_by:'kim-proxy-openclaw-bridge',bridge_id:b.id,bridge_name:b.name,kim_openclaw_bridge:true});
    res.json({object:'list',data});
  }catch(err){res.status(500).json({error:err.message});}
});
app.post('/v1/chat/completions', async (req,res)=>{
  try{
    const auth=await requireApiKeyForModelProvider(req,res,'*'); if(!auth.ok) return;
    const body={...(req.body||{})};
    const requestedModel = body.model || '';
    if (isOpenClawModelName(requestedModel) || body.kim_openclaw_bridge === true) {
      const parsed = isOpenClawModelName(requestedModel) ? stripOpenClawModelPrefix(requestedModel) : { bridgeId: body.openclaw_bridge_id || '', modelName: body.model || '' };
      const bridgeId = parsed.bridgeId || body.openclaw_bridge_id || '';
      if (!bridgeId) return res.status(400).json({ error:'OpenClaw bridge model must be openclaw/<bridge_id>/<model>' });
      const authBridge = await requireApiKeyForOpenClawBridge(req,res,bridgeId); if(!authBridge.ok) return;
      const bridge = await loadEnabledOpenClawBridge(bridgeId);
      if(!bridge) return res.status(404).json({ error:'OpenClaw Bridge not found or disabled', bridge_id:bridgeId });
      return runOpenClawBridgeChatCompletion(req,res,bridge,{...body, model: parsed.modelName || bridge.agent_model || bridge.fallback_model || ''},authBridge,parsed.modelName || bridge.agent_model || bridge.fallback_model || '');
    }
    const agenticRequested = body.kim_agentic === true || String(req.headers['x-kim-agentic'] || '').toLowerCase() === 'true' || isAgenticModelName(requestedModel);
    let providerId='', modelName=agenticRequested ? stripAgentModelPrefix(requestedModel) : requestedModel;
    if(String(modelName).includes('/')){ const parts=String(modelName).split('/'); providerId=parts.shift(); modelName=parts.join('/'); }
    let provider=null;
    if(providerId) provider=await loadEnabledProvider(providerId);
    if(!provider){
      const rows=(await all('SELECT * FROM model_providers WHERE enabled=1 ORDER BY created_at DESC')).map(normalizeModelProvider);
      provider=rows.find(p=>p.default_model && p.default_model===modelName) || rows[0];
    }
    if(!provider) return res.status(404).json({error:'No enabled model providers'});
    if(!modelName) modelName=provider.default_model;
    const upstreamBody={...body, model:modelName};
    if (agenticRequested) return runAgenticChatCompletion(req, res, provider, upstreamBody, auth, modelName);
    return forwardToModelProvider(req,res,provider,'chat/completions',{method:'POST',body:upstreamBody,apiKey:auth.apiKey,settings:auth.settings,model:modelName});
  }catch(err){res.status(500).json({error:err.message});}
});

app.get('/toolset/:id/mcp', async (req, res) => {
  try {
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset: req.params.id });
    res.json({
      status: runtime.disabled ? 'disabled' : 'ok',
      toolset: { id: runtime.toolset.id, name: runtime.toolset.name, description: runtime.toolset.description },
      mcp_endpoint: `/toolset/${runtime.toolset.id}/mcp`,
      methods: ['initialize', 'tools/list', 'tools/call'],
      note: 'This endpoint supports JSON-RPC POST for MCP clients. GET returns this test page JSON only when a valid API key is provided in protected/strict mode.',
      servers: runtime.servers.map(s => ({ id: s.id, name: s.name, transport: s.type, endpoint: s.endpoint, health_status: s.health_status, health_message: s.health_message || '' })),
      discovery: runtime.discovery || [],
      allow_all: !!runtime.allowAll,
      tools: runtime.allowedTools.map(t => ({ name: t.name, description: t.description || '', server_id: t.server_id, server_name: t.server_name, qualified_name: t.qualified_name, inputSchema: t.inputSchema || null }))
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/toolset/:id/mcp', async (req, res) => {
  const body = req.body || {};
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id); if (!auth.ok) return;
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32004, message: 'Toolset not found' } });
    if (runtime.disabled) return res.status(403).json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32003, message: 'Toolset disabled' } });
    if (body.method === 'initialize') {
      return res.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: runtime.toolset.name, version: '2.1.0' } } });
    }
    if (body.method === 'notifications/initialized') return res.status(204).end();
    if (body.method === 'tools/list') {
      const payload = { jsonrpc: '2.0', id: body.id, result: { tools: runtime.allowedTools.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || { type: 'object', properties: {} } })) } };
      await logRequestRow(req, 200, payload);
      return res.json(payload);
    }
    if (body.method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments || {};
      const selected = runtime.allowedTools.find(t => t.name === name || t.qualified_name === name);
      if (!selected) return res.status(404).json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `Tool not allowed or not found: ${name}` } });
      const server = runtime.servers.find(s => s.id === selected.server_id);
      const callId = await recordToolCall(server.id, selected.name, 'running', body, {}, '');
      try {
        const upstream = await callToolOnServer(server, selected.name, args);
        await run('UPDATE tool_calls SET status=?,response_json=?,updated_at=? WHERE tool_call_id=?', ['success', JSON.stringify(upstream), nowIso(), callId]);
        const payload = { ...upstream, id: body.id ?? upstream.id, tool_call_id: callId };
        await logRequestRow(req, 200, payload);
        return res.json(payload);
      } catch (err) {
        const errorPayload = { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32000, message: err.message || String(err), data: { tool_call_id: callId } } };
        await run('UPDATE tool_calls SET status=?,response_json=?,error=?,updated_at=? WHERE tool_call_id=?', ['error', JSON.stringify(errorPayload), err.message || String(err), nowIso(), callId]);
        await logRequestRow(req, 502, errorPayload);
        return res.status(502).json(errorPayload);
      }
    }
    return res.status(400).json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: `Unsupported MCP method: ${body.method}` } });
  } catch (err) { res.status(500).json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32000, message: err.message || String(err) } }); }
});



app.get('/server/:id/mcp', async (req, res) => {
  try {
    const runtime = await loadServerRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Server not found', server_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'mcp'))) return;
    res.json({ status: runtime.disabled ? 'disabled' : 'ok', server: runtime.toolset, mcp_endpoint: `/server/${runtime.toolset.id}/mcp`, methods: ['initialize','tools/list','tools/call'], routes: serverExposureRoutes(runtime.toolset.id, runtime.toolset.expose_outputs), tools: runtime.allowedTools.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || null })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/server/:id/mcp', async (req, res) => {
  const body = req.body || {};
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id, 'server'); if (!auth.ok) return;
    const runtime = await loadServerRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32004, message: 'Server not found' } });
    if (!(await ensureExposure(req, res, runtime, 'mcp'))) return;
    if (runtime.disabled) return res.status(403).json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32003, message: 'Server disabled' } });
    if (body.method === 'initialize') return res.json({ jsonrpc:'2.0', id: body.id, result:{ protocolVersion:'2024-11-05', capabilities:{tools:{}}, serverInfo:{ name: runtime.toolset.name, version:'2.1.0' } } });
    if (body.method === 'notifications/initialized') return res.status(204).end();
    if (body.method === 'tools/list') return res.json({ jsonrpc:'2.0', id: body.id, result:{ tools: runtime.allowedTools.map(t => ({ name:t.name, description:t.description||'', inputSchema:t.inputSchema||{type:'object',properties:{}} })) } });
    if (body.method === 'tools/call') {
      const result = await callRuntimeTool(runtime, body.params?.name, body.params?.arguments || {}, req);
      return res.json({ ...result.upstream, id: body.id ?? result.upstream.id, tool_call_id: result.callId });
    }
    return res.status(400).json({ jsonrpc:'2.0', id: body.id ?? null, error:{ code:-32601, message:`Unsupported MCP method: ${body.method}` } });
  } catch (err) { res.status(err.statusCode || 502).json({ jsonrpc:'2.0', id: body.id ?? null, error:{ code:-32000, message:err.message || String(err), data:{ tool_call_id:err.tool_call_id || '' } } }); }
});

app.get('/server/:id/sse', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id, 'server'); if (!auth.ok) return;
    const runtime = await loadServerRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Server not found', server_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'sse'))) return;
    res.setHeader('Content-Type','text/event-stream'); res.setHeader('Cache-Control','no-cache'); res.setHeader('Connection','keep-alive');
    res.write(`event: gateway\ndata: ${JSON.stringify({ status:'ok', server: runtime.toolset.id, outputs: runtime.toolset.expose_outputs, routes: serverExposureRoutes(runtime.toolset.id, runtime.toolset.expose_outputs) })}\n\n`);
    res.write(`event: tools\ndata: ${JSON.stringify({ tools: runtime.allowedTools.map(t => ({ name:t.name, description:t.description||'', inputSchema:t.inputSchema||{type:'object',properties:{}} })) })}\n\n`);
    const timer = setInterval(()=>res.write(`event: ping\ndata: ${JSON.stringify({ time: nowIso() })}\n\n`), 25000);
    req.on('close', ()=>clearInterval(timer));
  } catch(err){ if(!res.headersSent) res.status(500).json({error:err.message}); }
});

app.get('/server/:id/openai/tools', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id, 'server'); if (!auth.ok) return;
    const runtime = await loadServerRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Server not found', server_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openai'))) return;
    res.json({ object:'list', data: runtime.allowedTools.map(toolToOpenAiFunction), server_id: runtime.toolset.id, routes: serverExposureRoutes(runtime.toolset.id, runtime.toolset.expose_outputs) });
  } catch(err){ res.status(500).json({error:err.message}); }
});

app.post('/server/:id/openai/tools/:toolName', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id, 'server'); if (!auth.ok) return;
    const runtime = await loadServerRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Server not found', server_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openai'))) return;
    const result = await callRuntimeTool(runtime, req.params.toolName, req.body?.arguments || req.body?.args || req.body || {}, req);
    res.json({ id: result.callId, object:'tool.call', tool_call_id: result.callId, tool: req.params.toolName, result: result.upstream });
  } catch(err){ res.status(err.statusCode || 502).json({ error: err.message || String(err), tool_call_id: err.tool_call_id || '' }); }
});

app.get('/api/toolsets/:id/tools', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id); if (!auth.ok) return;
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset_id: req.params.id });
    res.json({ toolset: runtime.toolset, routes: exposureRoutes(runtime.toolset.id, runtime.toolset.expose_outputs), tools: runtime.allowedTools });
  } catch(err){ res.status(500).json({error:err.message}); }
});


app.get(['/toolsets/:id/openapi.json','/toolset/:id/openapi.json'], async (req,res)=>{
  try {
    // Public OpenAPI schema endpoint for ChatGPT GPT Builder / Actions import.
    // Tool execution endpoints remain protected by requireApiKeyForMcp.
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openapi'))) return;
    const publicBaseUrl = await getToolsetPublicBaseUrl(req, runtime.toolset);
    res.json(buildToolOpenApiSpec({ runtime, req, publicBaseUrl, kind:'toolset' }));
  } catch(err){ res.status(500).json({error:err.message}); }
});
app.get(['/servers/:id/openapi.json','/server/:id/openapi.json'], async (req,res)=>{
  try {
    // Public OpenAPI schema endpoint for OpenAPI import.
    // Direct tool execution remains protected.
    const runtime = await loadServerRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Server not found', server_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openapi'))) return;
    const publicBaseUrl = await getPublicBaseUrl(req);
    res.json(buildToolOpenApiSpec({ runtime, req, publicBaseUrl, kind:'server' }));
  } catch(err){ res.status(500).json({error:err.message}); }
});
app.get('/openapi.json', async (req,res)=>{
  try {
    const first = await get('SELECT id FROM toolsets WHERE enabled=1 ORDER BY created_at DESC LIMIT 1');
    if (!first) return res.status(404).json({error:'No enabled toolset found'});
    req.params.id = first.id;
    const runtime = await loadToolsetRuntime(first.id);
    const publicBaseUrl = await getPublicBaseUrl(req);
    res.json(buildToolOpenApiSpec({ runtime, req, publicBaseUrl, kind:'toolset' }));
  } catch(err){ res.status(500).json({error:err.message}); }
});
app.get('/toolset/:id/sse', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id); if (!auth.ok) return;
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'sse'))) return;
    res.setHeader('Content-Type','text/event-stream');
    res.setHeader('Cache-Control','no-cache');
    res.setHeader('Connection','keep-alive');
    res.write(`event: gateway\ndata: ${JSON.stringify({ status:'ok', toolset: runtime.toolset.id, outputs: runtime.toolset.expose_outputs, routes: exposureRoutes(runtime.toolset.id, runtime.toolset.expose_outputs) })}\n\n`);
    res.write(`event: tools\ndata: ${JSON.stringify({ tools: runtime.allowedTools.map(t => ({ name:t.name, description:t.description||'', inputSchema:t.inputSchema||{type:'object',properties:{}} })) })}\n\n`);
    const timer = setInterval(()=>res.write(`event: ping\ndata: ${JSON.stringify({ time: nowIso() })}\n\n`), 25000);
    req.on('close', ()=>clearInterval(timer));
  } catch(err){ if(!res.headersSent) res.status(500).json({error:err.message}); }
});

app.get('/toolset/:id/openai/tools', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id); if (!auth.ok) return;
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openai'))) return;
    res.json({ object:'list', data: runtime.allowedTools.map(toolToOpenAiFunction), toolset_id: runtime.toolset.id, routes: exposureRoutes(runtime.toolset.id, runtime.toolset.expose_outputs) });
  } catch(err){ res.status(500).json({error:err.message}); }
});

app.post(['/toolset/:id/openai/tools/:toolName','/v1/toolsets/:id/tools/:toolName'], async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id); if (!auth.ok) return;
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openai'))) return;
    const args = req.body?.arguments || req.body?.args || req.body || {};
    const result = await callRuntimeTool(runtime, req.params.toolName, args, req);
    res.json({ id: result.callId, object:'tool.call', tool_call_id: result.callId, tool: req.params.toolName, result: result.upstream });
  } catch(err){ res.status(err.statusCode || 502).json({ error: err.message || String(err), tool_call_id: err.tool_call_id || '' }); }
});

app.post('/v1/toolsets/:id/chat/completions', async (req,res)=>{
  try {
    const auth = await requireApiKeyForMcp(req, res, req.params.id); if (!auth.ok) return;
    const runtime = await loadToolsetRuntime(req.params.id);
    if (!runtime) return res.status(404).json({ error: 'Toolset not found', toolset_id: req.params.id });
    if (!(await ensureExposure(req, res, runtime, 'openai'))) return;
    res.json({ id:`chatcmpl_${uuidv4()}`, object:'chat.completion', created:Math.floor(Date.now()/1000), model:req.body?.model || 'kim-mcp-gateway', choices:[{index:0, message:{role:'assistant', content:'This gateway exposes tools only. Use GET /toolset/'+runtime.toolset.id+'/openai/tools, then POST /toolset/'+runtime.toolset.id+'/openai/tools/{toolName} to execute.'}, finish_reason:'stop'}], tools: runtime.allowedTools.map(toolToOpenAiFunction) });
  } catch(err){ res.status(500).json({error:err.message}); }
});

app.get('/mcp_reg', (req,res)=>res.sendFile(path.join(__dirname,'../frontend/index.html')));
app.get('/', (req,res)=>res.redirect('/mcp_reg'));

// Keep Node running when a closed SSE stream raises a late AbortError during tool discovery.
process.on('unhandledRejection', (err) => {
  if (err && (err.name === 'AbortError' || String(err.message || '').toLowerCase().includes('aborted'))) return;
  console.error('Unhandled rejection:', err);
});

initDb().then(()=>app.listen(PORT,()=>{ console.log(`Kim MCP Gateway running on port ${PORT}`); console.log(`SQLite DB: ${DB_PATH}`); })).catch(err=>{ console.error('Failed to initialize database:',err); process.exit(1); });
