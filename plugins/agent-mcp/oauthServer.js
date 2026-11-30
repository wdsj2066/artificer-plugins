/**
 * 零依赖 OAuth 2.1 授权服务器，供要求标准 OAuth 的 MCP 客户端使用。
 *
 * 覆盖 MCP 授权规范需要的协议面：
 * - RFC 9728 受保护资源元数据（含 /mcp 子路径）与 401 的 resource_metadata 指向
 * - RFC 8414 授权服务器元数据
 * - RFC 7591 动态客户端注册
 * - 授权码 + S256 PKCE、refresh token 轮换、RFC 8707 resource 绑定
 * - RFC 7009 令牌撤销
 *
 * 令牌使用不透明随机串，持久化时只保存 SHA-256 摘要；授权码与待确认请求只留在内存。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const CLIENTS_KEY = 'oauth.clients'
const GRANTS_KEY = 'oauth.grants'
const MAX_BODY_BYTES = 64 * 1024
const CODE_TTL_MS = 5 * 60 * 1000
const PENDING_TTL_MS = 10 * 60 * 1000
const MAX_REDIRECT_URIS = 5
const METADATA_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp'
])
const AUTH_SERVER_METADATA_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/openid-configuration',
  '/.well-known/openid-configuration/mcp'
])

function randomId(prefix, bytes = 24) {
  return `${prefix}${randomBytes(bytes).toString('base64url')}`
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest('base64url')
}

function normalizeResource(value) {
  return String(value || '').trim().replace(/\/+$/, '')
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function firstHeader(value) {
  if (Array.isArray(value)) return String(value[0] || '').trim()
  return String(value || '').split(',')[0].trim()
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    let overflow = false
    const chunks = []
    req.on('data', (chunk) => {
      if (overflow) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        overflow = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (overflow) return reject(Object.assign(new Error('请求体过大'), { status: 413 }))
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

function parseBody(raw, contentType) {
  const text = String(raw || '').trim()
  if (!text) return {}
  if (String(contentType || '').includes('application/json')) {
    try {
      const parsed = JSON.parse(text)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return Object.fromEntries(new URLSearchParams(text))
}

function parseBasicCredentials(req) {
  const authorization = String(req.headers.authorization || '')
  if (!authorization.startsWith('Basic ')) return null
  try {
    const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8')
    const index = decoded.indexOf(':')
    return {
      clientId: index >= 0 ? decoded.slice(0, index) : decoded,
      clientSecret: index >= 0 ? decoded.slice(index + 1) : ''
    }
  } catch {
    return null
  }
}

function normalizeRedirectUri(value) {
  try {
    const url = new URL(String(value))
    if (!['http:', 'https:'].includes(url.protocol)) return null
    if (url.hash) return null
    return url.toString()
  } catch {
    return null
  }
}

function normalizeScope(raw, allowed) {
  const requested = String(raw || '').split(/\s+/).filter(Boolean)
  if (requested.length === 0) return allowed[0]
  if (requested.some((item) => !allowed.includes(item))) return null
  return requested.join(' ')
}

function consentPage({ client, redirectUri, scope, resource, requestId, base, decisionPath = '/oauth/authorize/decision' }) {
  const safeName = escapeHtml(client?.clientName || client?.clientId || '未知客户端')
  const safeRedirect = escapeHtml(redirectUri)
  const safeScope = escapeHtml(scope)
  const safeResource = escapeHtml(resource)
  const safeBase = escapeHtml(base)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权连接 Artificer Agent</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #f4f5f7; color: #1f2329; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
  .card { width: min(560px, calc(100% - 32px)); background: #fff; border-radius: 16px; padding: 32px 32px 24px;
    box-shadow: 0 18px 48px rgba(15, 23, 42, .12); }
  h1 { margin: 0 0 8px; font-size: 22px; font-weight: 650; }
  .sub { margin: 0 0 24px; color: #6b7280; font-size: 13px; line-height: 1.6; }
  .meta { display: grid; grid-template-columns: 86px 1fr; gap: 10px 12px; margin: 0 0 24px;
    padding: 16px; border-radius: 12px; background: #f8fafc; border: 1px solid #e5e7eb; font-size: 13px; }
  .meta dt { color: #6b7280; }
  .meta dd { margin: 0; word-break: break-all; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .warn { margin: 0 0 24px; padding: 12px 14px; border-radius: 10px; background: #fff7ed; border: 1px solid #fed7aa;
    color: #9a3412; font-size: 13px; line-height: 1.6; }
  .actions { display: flex; gap: 12px; justify-content: flex-end; }
  button { appearance: none; border: 0; border-radius: 10px; padding: 10px 20px; font-size: 14px; cursor: pointer; }
  button.approve { background: #2563eb; color: #fff; }
  button.deny { background: #f1f5f9; color: #475569; }
  footer { margin-top: 20px; color: #9ca3af; font-size: 12px; text-align: center; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f1115; color: #e5e7eb; }
    .card { background: #17191f; box-shadow: 0 18px 48px rgba(0,0,0,.45); }
    .meta { background: #1d2027; border-color: #2b2f38; }
    .meta dt, .sub { color: #9ba1ad; }
    .warn { background: #2a1d10; border-color: #5b3a16; color: #fdba74; }
    button.deny { background: #24272f; color: #cbd5e1; }
  }
</style>
</head>
<body>
  <main class="card">
    <h1>允许连接 Artificer Agent？</h1>
    <p class="sub">客户端请求通过 MCP 调用你本机的 Artificer Agent，可读写工作区文件并执行命令。仅在你自己发起此次连接时批准。</p>
    <dl class="meta">
      <dt>客户端</dt><dd>${safeName}</dd>
      <dt>回调地址</dt><dd>${safeRedirect}</dd>
      <dt>权限范围</dt><dd>${safeScope || 'mcp'}</dd>
      <dt>目标资源</dt><dd>${safeResource}</dd>
      <dt>授权服务器</dt><dd>${safeBase}</dd>
    </dl>
    <p class="warn">批准后，该客户端可在令牌有效期内调用本机 Agent，包括执行需要确认之外的工具。不要向不认识的客户端授权。</p>
    <form method="post" action="${escapeHtml(decisionPath)}">
      <input type="hidden" name="requestId" value="${escapeHtml(requestId)}">
      <div class="actions">
        <button type="submit" class="deny" name="decision" value="deny">拒绝</button>
        <button type="submit" class="approve" name="decision" value="approve">批准</button>
      </div>
    </form>
    <footer>Artificer Agent MCP</footer>
  </main>
</body>
</html>`
}

function errorPage(message, status = 400) {
  return {
    status,
    body: `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>授权请求无效</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f5f7;color:#1f2329;font-family:-apple-system,"Microsoft YaHei",sans-serif}
.card{max-width:480px;padding:28px 32px;background:#fff;border-radius:14px;box-shadow:0 16px 40px rgba(15,23,42,.1)}
h1{margin:0 0 10px;font-size:20px}p{margin:0;color:#6b7280;font-size:14px;line-height:1.7}</style></head>
<body><main class="card"><h1>授权请求无效</h1><p>${escapeHtml(message)}</p></main></body></html>`
  }
}

export function createOAuthServer({
  store,
  logger = console,
  allowOAuth = () => true,
  publicUrl = () => '',
  accessTokenTtlSec = 3600,
  refreshTokenTtlSec = 30 * 24 * 3600,
  scopes = ['mcp']
} = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('createOAuthServer 需要插件 store')
  }

  const clients = new Map()
  const grants = new Map()
  const codes = new Map()
  const pending = new Map()
  let loaded = false

  function readStoredArray(key) {
    try {
      const raw = store.get(key)
      if (!raw) return []
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
      return Array.isArray(parsed) ? parsed : []
    } catch (error) {
      logger.warn?.(`[agent-mcp] 读取 ${key} 失败: ${error?.message || error}`)
      return []
    }
  }

  function load() {
    if (loaded) return
    loaded = true
    for (const record of readStoredArray(CLIENTS_KEY)) {
      if (record?.clientId && Array.isArray(record.redirectUris)) clients.set(record.clientId, record)
    }
    for (const record of readStoredArray(GRANTS_KEY)) {
      if (record?.hash && record?.type) grants.set(record.hash, record)
    }
  }

  function persistClients() {
    store.set(CLIENTS_KEY, JSON.stringify([...clients.values()]))
  }

  function persistGrants() {
    store.set(GRANTS_KEY, JSON.stringify([...grants.values()]))
  }

  function prune(now = Date.now()) {
    let grantsChanged = false
    for (const [key, value] of grants) {
      if (!value?.expiresAt || value.expiresAt <= now) {
        grants.delete(key)
        grantsChanged = true
      }
    }
    if (grantsChanged) persistGrants()
    for (const [id, record] of pending) {
      if (record.expiresAt <= now) pending.delete(id)
    }
    for (const [code, record] of codes) {
      if (record.expiresAt <= now) codes.delete(code)
    }
  }

  function enabled() {
    return allowOAuth() !== false
  }

  function configuredBase() {
    return String(publicUrl?.() || '').trim().replace(/\/+$/, '')
  }

  function baseFor(req) {
    const configured = configuredBase()
    if (configured) return configured
    const host = firstHeader(req?.headers?.['x-forwarded-host']) ||
      req?.headers?.host ||
      '127.0.0.1'
    const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
    const proto = firstHeader(req?.headers?.['x-forwarded-proto']) ||
      (req?.socket?.encrypted || !localHost ? 'https' : 'http')
    return `${proto}://${host}`
  }

  function resourceFor(req) {
    return `${baseFor(req)}/mcp`
  }

  // 部分客户端把 MCP 地址当作资源基准，会再拼一次 /mcp，这里同时接受两种写法。
  function acceptedResources(base) {
    return new Set([`${base}/mcp`, `${base}/mcp/mcp`])
  }

  function corsHeaders(extra = {}) {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
      ...extra
    }
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    if (res.writableEnded) return
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(extraHeaders)
    })
    res.end(JSON.stringify(payload))
  }

  function sendHtml(res, status, body, extraHeaders = {}) {
    if (res.writableEnded) return
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(extraHeaders)
    })
    res.end(body)
  }

  function redirect(res, location) {
    res.writeHead(302, {
      Location: location,
      'Cache-Control': 'no-store',
      ...corsHeaders()
    })
    res.end()
  }

  function redirectWith(res, redirectUri, params) {
    const url = new URL(redirectUri)
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
    }
    redirect(res, url.toString())
  }

  function tokenError(res, status, error, description) {
    sendJson(res, status, {
      error,
      ...(description ? { error_description: description } : {})
    })
  }

  function metadataFor(base) {
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: [...scopes],
      bearer_methods_supported: ['header'],
      resource_name: 'Artificer Agent MCP'
    }
  }

  function authorizationMetadataFor(base) {
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      scopes_supported: [...scopes],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      resource_indicators_supported: true
    }
  }

  function verifyPkce(verifier, challenge) {
    if (!verifier || !challenge) return false
    const value = String(verifier)
    if (value.length < 43 || value.length > 128) return false
    if (!/^[A-Za-z0-9\-._~]+$/.test(value)) return false
    return safeEqual(digest(value), challenge)
  }

  function issueTokens({ clientId, scope, resource }) {
    const now = Date.now()
    const accessToken = randomId('mcp_at_', 32)
    const refreshToken = randomId('mcp_rt_', 40)
    grants.set(digest(accessToken), {
      hash: digest(accessToken),
      type: 'access',
      clientId,
      scope,
      resource,
      createdAt: now,
      expiresAt: now + accessTokenTtlSec * 1000
    })
    grants.set(digest(refreshToken), {
      hash: digest(refreshToken),
      type: 'refresh',
      clientId,
      scope,
      resource,
      createdAt: now,
      expiresAt: now + refreshTokenTtlSec * 1000
    })
    persistGrants()
    return {
      accessToken,
      refreshToken,
      expiresIn: accessTokenTtlSec,
      scope
    }
  }

  function tokenPayload(issued) {
    return {
      access_token: issued.accessToken,
      token_type: 'Bearer',
      expires_in: issued.expiresIn,
      refresh_token: issued.refreshToken,
      scope: issued.scope
    }
  }

  async function handleRegister(req, res) {
    const raw = await readRawBody(req)
    const body = parseBody(raw, req.headers['content-type'])
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.map(normalizeRedirectUri)
      : []
    if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS || redirectUris.some((uri) => !uri)) {
      return sendJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris 必须是 1-5 个不含片段标识的 http/https 绝对地址'
      })
    }
    const now = Date.now()
    const requestedMethod = String(body.token_endpoint_auth_method || 'none')
    const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(requestedMethod)
      ? requestedMethod
      : 'none'
    const clientSecret = authMethod === 'none' ? '' : randomId('mcp_cs_', 32)
    const client = {
      clientId: randomId('mcp_client_', 18),
      clientName: String(body.client_name || 'MCP 客户端').trim().slice(0, 120),
      redirectUris,
      tokenEndpointAuthMethod: authMethod,
      ...(clientSecret ? { clientSecretHash: digest(clientSecret) } : {}),
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      scope: scopes.join(' '),
      createdAt: now
    }
    clients.set(client.clientId, client)
    persistClients()
    return sendJson(res, 201, {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      grant_types: client.grantTypes,
      response_types: client.responseTypes,
      scope: client.scope
    })
  }

  function handleAuthorize(req, res, url) {
    const query = url.searchParams
    const clientId = String(query.get('client_id') || '')
    const client = clients.get(clientId)
    const redirectUri = String(query.get('redirect_uri') || '')
    if (!client || !client.redirectUris.includes(redirectUri)) {
      const page = errorPage('客户端标识或回调地址与已注册信息不一致，请重新发起连接。')
      return sendHtml(res, page.status, page.body)
    }

    const base = baseFor(req)
    const resource = normalizeResource(query.get('resource') || `${base}/mcp`)
    const state = String(query.get('state') || '')
    const respondError = (error, description) => redirectWith(res, redirectUri, {
      error,
      ...(description ? { error_description: description } : {}),
      state
    })

    if (String(query.get('response_type') || '') !== 'code') {
      return respondError('unsupported_response_type', '仅支持 authorization_code')
    }
    const challenge = String(query.get('code_challenge') || '')
    if (String(query.get('code_challenge_method') || '') !== 'S256' || !challenge) {
      return respondError('invalid_request', '必须使用 S256 PKCE')
    }
    if (!acceptedResources(base).has(resource)) {
      return respondError('invalid_target', 'resource 与当前 MCP 资源地址不一致')
    }
    const scope = normalizeScope(query.get('scope'), scopes)
    if (!scope) {
      return respondError('invalid_scope', `仅支持范围: ${scopes.join(' ')}`)
    }

    const requestId = randomId('mcp_auth_req_', 20)
    pending.set(requestId, {
      clientId,
      redirectUri,
      state,
      scope,
      resource,
      codeChallenge: challenge,
      expiresAt: Date.now() + PENDING_TTL_MS
    })
    const decisionPath = url.pathname.startsWith('/mcp/oauth/authorize')
      ? '/mcp/oauth/authorize/decision'
      : '/oauth/authorize/decision'
    return sendHtml(res, 200, consentPage({ client, redirectUri, scope, resource, requestId, base, decisionPath }))
  }

  async function handleDecision(req, res) {
    const raw = await readRawBody(req)
    const body = parseBody(raw, req.headers['content-type'])
    const requestId = String(body.requestId || '')
    const record = pending.get(requestId)
    pending.delete(requestId)
    if (!record || record.expiresAt <= Date.now()) {
      const page = errorPage('授权请求已失效，请回到客户端重新发起连接。')
      return sendHtml(res, page.status, page.body)
    }
    const base = baseFor(req)
    if (String(body.decision || '') !== 'approve') {
      return redirectWith(res, record.redirectUri, {
        error: 'access_denied',
        error_description: '用户拒绝了本次授权',
        state: record.state,
        iss: base
      })
    }
    const code = randomId('mcp_ac_', 28)
    codes.set(code, {
      clientId: record.clientId,
      redirectUri: record.redirectUri,
      scope: record.scope,
      resource: record.resource,
      codeChallenge: record.codeChallenge,
      expiresAt: Date.now() + CODE_TTL_MS
    })
    return redirectWith(res, record.redirectUri, {
      code,
      state: record.state,
      iss: base
    })
  }

  function authenticateClient(req, body) {
    const basic = parseBasicCredentials(req)
    const clientId = String(body.client_id || basic?.clientId || '').trim()
    if (!clientId) return null
    const client = clients.get(clientId)
    if (!client) return null
    if (client.clientSecretHash) {
      const secret = String(body.client_secret || basic?.clientSecret || '')
      if (!secret || !safeEqual(digest(secret), client.clientSecretHash)) return null
    }
    return client
  }

  async function handleToken(req, res) {
    const raw = await readRawBody(req)
    const body = parseBody(raw, req.headers['content-type'])
    const grantType = String(body.grant_type || '')
    load()
    prune()
    const client = authenticateClient(req, body)
    if (!client) {
      return tokenError(res, 401, 'invalid_client', '客户端未注册、缺少密钥或密钥不正确')
    }
    const clientId = client.clientId

    if (grantType === 'authorization_code') {
      const code = String(body.code || '')
      const record = codes.get(code)
      codes.delete(code)
      if (!record || record.expiresAt <= Date.now()) {
        return tokenError(res, 400, 'invalid_grant', '授权码无效或已过期')
      }
      if (record.clientId !== clientId) {
        return tokenError(res, 400, 'invalid_grant', '授权码不属于该客户端')
      }
      const redirectUri = String(body.redirect_uri || record.redirectUri)
      if (redirectUri !== record.redirectUri) {
        return tokenError(res, 400, 'invalid_grant', 'redirect_uri 与授权请求不一致')
      }
      if (!verifyPkce(String(body.code_verifier || ''), record.codeChallenge)) {
        return tokenError(res, 400, 'invalid_grant', 'PKCE 校验失败')
      }
      const resource = normalizeResource(body.resource || record.resource)
      if (resource !== normalizeResource(record.resource)) {
        return tokenError(res, 400, 'invalid_target', 'resource 与授权请求不一致')
      }
      const issued = issueTokens({ clientId, scope: record.scope, resource })
      return sendJson(res, 200, tokenPayload(issued))
    }

    if (grantType === 'refresh_token') {
      const refreshToken = String(body.refresh_token || '')
      if (!refreshToken) return tokenError(res, 400, 'invalid_grant', '缺少 refresh_token')
      const key = digest(refreshToken)
      const record = grants.get(key)
      if (!record || record.type !== 'refresh' || record.expiresAt <= Date.now()) {
        return tokenError(res, 400, 'invalid_grant', 'refresh_token 无效或已过期')
      }
      if (record.clientId !== clientId) {
        return tokenError(res, 400, 'invalid_grant', 'refresh_token 不属于该客户端')
      }
      const resource = normalizeResource(body.resource || record.resource)
      if (resource !== normalizeResource(record.resource)) {
        return tokenError(res, 400, 'invalid_target', 'resource 与授权请求不一致')
      }
      // 公开客户端按 OAuth 2.1 轮换 refresh token，旧令牌立即失效。
      grants.delete(key)
      const issued = issueTokens({ clientId, scope: record.scope, resource })
      return sendJson(res, 200, tokenPayload(issued))
    }

    return tokenError(res, 400, 'unsupported_grant_type', '仅支持 authorization_code 与 refresh_token')
  }

  async function handleRevoke(req, res) {
    const raw = await readRawBody(req)
    const body = parseBody(raw, req.headers['content-type'])
    const token = String(body.token || '')
    if (token) {
      const key = digest(token)
      if (grants.delete(key)) persistGrants()
    }
    return sendJson(res, 200, {})
  }

  async function handle(req, res, url) {
    const pathname = url?.pathname || ''
    // 客户端可能把 OAuth 端点拼在 MCP 地址路径之后（/mcp/oauth/...），统一剥掉前缀后再路由。
    const normalizedPath = pathname.startsWith('/mcp/oauth/') ? pathname.slice(4) : pathname
    const isResourceMetadata = METADATA_PATHS.has(pathname) ||
      pathname.endsWith('/.well-known/oauth-protected-resource')
    const isAuthorizationMetadata = AUTH_SERVER_METADATA_PATHS.has(pathname) ||
      pathname.endsWith('/.well-known/oauth-authorization-server') ||
      pathname.endsWith('/.well-known/openid-configuration')
    const isOAuthPath = isResourceMetadata ||
      isAuthorizationMetadata ||
      normalizedPath === '/oauth/register' ||
      normalizedPath === '/oauth/authorize' ||
      normalizedPath === '/oauth/authorize/decision' ||
      normalizedPath === '/oauth/token' ||
      normalizedPath === '/oauth/revoke'
    if (!isOAuthPath) return false

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders())
      res.end()
      return true
    }

    if (!enabled()) {
      sendJson(res, 404, {
        error: 'not_found',
        error_description: 'OAuth 认证已在 Agent MCP 插件设置中关闭'
      })
      return true
    }

    load()
    prune()
    const methodNotAllowed = () => {
      sendJson(res, 405, { error: 'invalid_request', error_description: '不支持的请求方法' })
      return true
    }

    try {
      if (isResourceMetadata) {
        if (req.method !== 'GET') return methodNotAllowed()
        sendJson(res, 200, metadataFor(baseFor(req)))
        return true
      }
      if (isAuthorizationMetadata) {
        if (req.method !== 'GET') return methodNotAllowed()
        sendJson(res, 200, authorizationMetadataFor(baseFor(req)))
        return true
      }
      if (normalizedPath === '/oauth/register') {
        if (req.method !== 'POST') return methodNotAllowed()
        await handleRegister(req, res)
        return true
      }
      if (normalizedPath === '/oauth/authorize') {
        if (req.method !== 'GET') return methodNotAllowed()
        handleAuthorize(req, res, url)
        return true
      }
      if (normalizedPath === '/oauth/authorize/decision') {
        if (req.method !== 'POST') return methodNotAllowed()
        await handleDecision(req, res)
        return true
      }
      if (normalizedPath === '/oauth/token') {
        if (req.method !== 'POST') return methodNotAllowed()
        await handleToken(req, res)
        return true
      }
      if (normalizedPath === '/oauth/revoke') {
        if (req.method !== 'POST') return methodNotAllowed()
        await handleRevoke(req, res)
        return true
      }
    } catch (error) {
      const status = error?.status || 400
      logger.error?.(`[agent-mcp] OAuth 请求失败 ${pathname}: ${error?.message || error}`)
      sendJson(res, status, { error: 'invalid_request', error_description: error?.message || '请求处理失败' })
      return true
    }
    return false
  }

  function verifyAccessToken(token) {
    if (!token) return false
    load()
    prune()
    const record = grants.get(digest(token))
    return Boolean(record && record.type === 'access' && record.expiresAt > Date.now())
  }

  function resourceMetadataUrl(req) {
    if (!enabled()) return ''
    return `${baseFor(req)}/.well-known/oauth-protected-resource`
  }

  function status(base) {
    load()
    prune()
    const normalized = String(base || 'http://127.0.0.1').replace(/\/+$/, '')
    const now = Date.now()
    return {
      enabled: enabled(),
      issuer: normalized,
      resource: `${normalized}/mcp`,
      metadataUrl: `${normalized}/.well-known/oauth-protected-resource`,
      authorizationEndpoint: `${normalized}/oauth/authorize`,
      tokenEndpoint: `${normalized}/oauth/token`,
      registrationEndpoint: `${normalized}/oauth/register`,
      clients: clients.size,
      activeTokens: [...grants.values()].filter((record) => record.type === 'access' && record.expiresAt > now).length,
      accessTokenTtlSec,
      refreshTokenTtlSec,
      publicUrlConfigured: Boolean(configuredBase())
    }
  }

  function createClient({ clientName, redirectUris, tokenEndpointAuthMethod = 'client_secret_post' } = {}) {
    load()
    const normalized = (Array.isArray(redirectUris) ? redirectUris : [redirectUris])
      .map((uri) => normalizeRedirectUri(uri))
    if (normalized.length === 0 || normalized.length > MAX_REDIRECT_URIS || normalized.some((uri) => !uri)) {
      throw new Error('redirect_uris 必须是 1-5 个不含片段标识的 http/https 绝对地址')
    }
    const method = ['none', 'client_secret_post', 'client_secret_basic'].includes(tokenEndpointAuthMethod)
      ? tokenEndpointAuthMethod
      : 'client_secret_post'
    const now = Date.now()
    const clientId = randomId('mcp_client_', 18)
    const clientSecret = method === 'none' ? '' : randomId('mcp_cs_', 32)
    const name = String(clientName || 'OAuth 客户端').trim().slice(0, 120) || 'OAuth 客户端'
    const client = {
      clientId,
      clientName: name,
      redirectUris: normalized,
      tokenEndpointAuthMethod: method,
      ...(clientSecret ? { clientSecretHash: digest(clientSecret) } : {}),
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      scope: scopes.join(' '),
      createdAt: now
    }
    clients.set(clientId, client)
    persistClients()
    return {
      clientId,
      clientName: name,
      redirectUris: normalized,
      tokenEndpointAuthMethod: method,
      createdAt: now,
      ...(clientSecret ? { clientSecret } : {})
    }
  }

  function listClients() {
    load()
    return [...clients.values()].map((client) => ({
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUris: client.redirectUris,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      hasSecret: Boolean(client.clientSecretHash),
      createdAt: client.createdAt
    }))
  }

  function deleteClient(clientId) {
    load()
    if (!clients.has(clientId)) return false
    clients.delete(clientId)
    persistClients()
    let grantsChanged = false
    for (const [key, record] of grants) {
      if (record.clientId === clientId) {
        grants.delete(key)
        grantsChanged = true
      }
    }
    if (grantsChanged) persistGrants()
    return true
  }

  function revokeAll() {
    load()
    const count = [...grants.values()].filter((record) => record.type === 'access').length
    grants.clear()
    codes.clear()
    pending.clear()
    persistGrants()
    return count
  }

  return {
    handle,
    verifyAccessToken,
    resourceMetadataUrl,
    status,
    createClient,
    listClients,
    deleteClient,
    revokeAll,
    issuerFor: baseFor,
    resourceFor
  }
}
