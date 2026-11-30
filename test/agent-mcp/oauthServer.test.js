import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createMcpHttpServer } from '../../plugins/agent-mcp/mcpServer.js'
import { createOAuthServer } from '../../plugins/agent-mcp/oauthServer.js'

const silentLogger = { info() {}, warn() {}, error() {} }

function memoryStore() {
  const map = new Map()
  return {
    get: (key) => map.get(key),
    set: (key, value) => map.set(key, value),
    delete: (key) => map.delete(key),
    list: () => [...map.keys()]
  }
}

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function startServer({ allowOAuth = true, token = 'static-token', publicUrl = '' } = {}) {
  const store = memoryStore()
  const oauth = createOAuthServer({
    store,
    logger: silentLogger,
    allowOAuth: () => allowOAuth,
    publicUrl: () => publicUrl
  })
  const server = createMcpHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: () => token,
    oauth,
    serverInfo: { name: 'artificer-agent', version: '0.1.8' },
    listTools: () => [{ name: 'demo_tool', description: '演示工具', inputSchema: { type: 'object' } }],
    callTool: async () => ({ ok: true }),
    logger: silentLogger
  })
  await server.listen()
  const base = `http://127.0.0.1:${server.status().port}`
  return { server, base, oauth, store }
}

async function rpc(base, token, body) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })
}

async function registerClient(base, redirectUri, name = '外部客户端') {
  const response = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none'
    })
  })
  expect(response.status).toBe(201)
  return response.json()
}

async function authorizeAndDecide(base, { clientId, redirectUri, challenge, resource, state = 'state-1' }) {
  const url = new URL(`${base}/oauth/authorize`)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', 'mcp')
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('resource', resource)
  const page = await fetch(url)
  expect(page.status).toBe(200)
  const html = await page.text()
  const requestId = html.match(/name="requestId" value="([^"]+)"/)?.[1]
  expect(requestId).toBeTruthy()

  const decision = await fetch(`${base}/oauth/authorize/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ requestId, decision: 'approve' }),
    redirect: 'manual'
  })
  expect(decision.status).toBe(302)
  const location = new URL(decision.headers.get('location'))
  expect(location.searchParams.get('state')).toBe(state)
  return {
    code: location.searchParams.get('code'),
    issuer: location.searchParams.get('iss')
  }
}

async function exchangeCode(base, { code, verifier, clientId, redirectUri, resource, clientSecret }) {
  return fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource,
      ...(clientSecret ? { client_secret: clientSecret } : {})
    })
  })
}

describe('Agent MCP OAuth', () => {
  const cleanup = []
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()()
  })

  it('401 响应带 resource_metadata，资源与授权服务器元数据可发现', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const unauthorized = await rpc(context.base, '', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(unauthorized.status).toBe(401)
    const header = unauthorized.headers.get('www-authenticate')
    expect(header).toContain('resource_metadata=')
    expect(header).toContain('/.well-known/oauth-protected-resource')

    const resourceMeta = await fetch(`${context.base}/.well-known/oauth-protected-resource`)
    expect(resourceMeta.status).toBe(200)
    const resource = await resourceMeta.json()
    expect(resource.resource).toBe(`${context.base}/mcp`)
    expect(resource.authorization_servers).toEqual([context.base])
    expect(resource.bearer_methods_supported).toEqual(['header'])

    const asMeta = await fetch(`${context.base}/.well-known/oauth-authorization-server`)
    expect(asMeta.status).toBe(200)
    const server = await asMeta.json()
    expect(server.issuer).toBe(context.base)
    expect(server.authorization_endpoint).toBe(`${context.base}/oauth/authorize`)
    expect(server.token_endpoint).toBe(`${context.base}/oauth/token`)
    expect(server.registration_endpoint).toBe(`${context.base}/oauth/register`)
    expect(server.code_challenge_methods_supported).toEqual(['S256'])
    expect(server.token_endpoint_auth_methods_supported).toEqual(['none', 'client_secret_post', 'client_secret_basic'])
  })

  it('完成动态注册、PKCE 授权码流程后可用 OAuth 令牌调用 MCP，静态令牌同时有效', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const redirectUri = `${context.base}/callback`
    const client = await registerClient(context.base, redirectUri)
    expect(client.client_id).toMatch(/^mcp_client_/)
    expect(client.token_endpoint_auth_method).toBe('none')

    const { verifier, challenge } = pkcePair()
    const issued = await authorizeAndDecide(context.base, {
      clientId: client.client_id,
      redirectUri,
      challenge,
      resource: `${context.base}/mcp`
    })
    expect(issued.code).toBeTruthy()

    const tokenResponse = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: client.client_id,
      redirectUri,
      resource: `${context.base}/mcp`
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = await tokenResponse.json()
    expect(tokens.token_type).toBe('Bearer')
    expect(tokens.expires_in).toBe(3600)
    expect(tokens.refresh_token).toMatch(/^mcp_rt_/)

    const oauthCall = await rpc(context.base, tokens.access_token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'external-client', version: '1' } }
    })
    expect(oauthCall.status).toBe(200)
    const payload = await oauthCall.json()
    expect(payload.result.serverInfo.name).toBe('artificer-agent')

    const staticCall = await rpc(context.base, 'static-token', {
      jsonrpc: '2.0',
      id: 3,
      method: 'ping',
      params: {}
    })
    expect(staticCall.status).toBe(200)
  })

  it('错误的 code_verifier 会被拒绝，授权码只能使用一次', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const redirectUri = `${context.base}/callback`
    const client = await registerClient(context.base, redirectUri)
    const { challenge } = pkcePair()
    const issued = await authorizeAndDecide(context.base, {
      clientId: client.client_id,
      redirectUri,
      challenge,
      resource: `${context.base}/mcp`
    })

    const wrong = await exchangeCode(context.base, {
      code: issued.code,
      verifier: randomBytes(32).toString('base64url'),
      clientId: client.client_id,
      redirectUri,
      resource: `${context.base}/mcp`
    })
    expect(wrong.status).toBe(400)
    expect((await wrong.json()).error).toBe('invalid_grant')

    const reused = await exchangeCode(context.base, {
      code: issued.code,
      verifier: 'unused',
      clientId: client.client_id,
      redirectUri,
      resource: `${context.base}/mcp`
    })
    expect(reused.status).toBe(400)
  })

  it('refresh_token 轮换：旧 refresh 失效，新 access token 可用', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const redirectUri = `${context.base}/callback`
    const client = await registerClient(context.base, redirectUri)
    const { verifier, challenge } = pkcePair()
    const issued = await authorizeAndDecide(context.base, {
      clientId: client.client_id,
      redirectUri,
      challenge,
      resource: `${context.base}/mcp`
    })
    const tokenResponse = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: client.client_id,
      redirectUri,
      resource: `${context.base}/mcp`
    })
    const tokens = await tokenResponse.json()

    const refresh = async (refreshToken) => fetch(`${context.base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: client.client_id,
        resource: `${context.base}/mcp`
      })
    })

    const refreshed = await refresh(tokens.refresh_token)
    expect(refreshed.status).toBe(200)
    const next = await refreshed.json()
    expect(next.refresh_token).not.toBe(tokens.refresh_token)

    const reused = await refresh(tokens.refresh_token)
    expect(reused.status).toBe(400)
    expect((await reused.json()).error).toBe('invalid_grant')

    const call = await rpc(context.base, next.access_token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'ping',
      params: {}
    })
    expect(call.status).toBe(200)
  })

  it('预注册客户端使用密钥换取令牌，错误或缺失密钥返回 invalid_client', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const redirectUri = `${context.base}/callback`
    const created = context.oauth.createClient({
      clientName: '预注册客户端',
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: 'client_secret_post'
    })
    expect(created.clientId).toMatch(/^mcp_client_/)
    expect(created.clientSecret).toMatch(/^mcp_cs_/)
    expect(context.oauth.listClients()[0].hasSecret).toBe(true)
    expect(context.oauth.listClients()[0].clientSecret).toBeUndefined()

    const { verifier, challenge } = pkcePair()
    const issued = await authorizeAndDecide(context.base, {
      clientId: created.clientId,
      redirectUri,
      challenge,
      resource: `${context.base}/mcp`
    })

    const wrong = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: created.clientId,
      redirectUri,
      resource: `${context.base}/mcp`,
      clientSecret: 'wrong-secret'
    })
    expect(wrong.status).toBe(401)
    expect((await wrong.json()).error).toBe('invalid_client')

    const missing = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: created.clientId,
      redirectUri,
      resource: `${context.base}/mcp`
    })
    expect(missing.status).toBe(401)

    const success = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: created.clientId,
      redirectUri,
      resource: `${context.base}/mcp`,
      clientSecret: created.clientSecret
    })
    expect(success.status).toBe(200)
    const tokens = await success.json()
    expect(tokens.refresh_token).toMatch(/^mcp_rt_/)

    const second = await authorizeAndDecide(context.base, {
      clientId: created.clientId,
      redirectUri,
      challenge,
      resource: `${context.base}/mcp`
    })
    const basic = await fetch(`${context.base}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${created.clientId}:${created.clientSecret}`).toString('base64')}`
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: second.code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: `${context.base}/mcp`
      })
    })
    expect(basic.status).toBe(200)

    expect(context.oauth.deleteClient(created.clientId)).toBe(true)
    expect(context.oauth.listClients()).toHaveLength(0)
  })

  it('配置 publicUrl 后元数据使用公网地址，云端客户端可按公网 resource 完成授权', async () => {
    const context = await startServer({ publicUrl: 'https://mcp.example.com' })
    cleanup.push(() => context.server.close())

    const resourceMeta = await fetch(`${context.base}/.well-known/oauth-protected-resource`)
    const resource = await resourceMeta.json()
    expect(resource.resource).toBe('https://mcp.example.com/mcp')
    expect(resource.authorization_servers).toEqual(['https://mcp.example.com'])

    const asMeta = await fetch(`${context.base}/.well-known/oauth-authorization-server`)
    const server = await asMeta.json()
    expect(server.issuer).toBe('https://mcp.example.com')
    expect(server.token_endpoint).toBe('https://mcp.example.com/oauth/token')

    const redirectUri = `${context.base}/callback`
    const client = await registerClient(context.base, redirectUri)
    const { verifier, challenge } = pkcePair()
    const issued = await authorizeAndDecide(context.base, {
      clientId: client.client_id,
      redirectUri,
      challenge,
      resource: 'https://mcp.example.com/mcp'
    })
    expect(issued.issuer).toBe('https://mcp.example.com')

    const tokenResponse = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: client.client_id,
      redirectUri,
      resource: 'https://mcp.example.com/mcp'
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = await tokenResponse.json()

    const call = await rpc(context.base, tokens.access_token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'external-client', version: '1' } }
    })
    expect(call.status).toBe(200)

    const second = await authorizeAndDecide(context.base, {
      clientId: client.client_id,
      redirectUri,
      challenge,
      resource: 'https://mcp.example.com/mcp'
    })
    const wrongResource = await exchangeCode(context.base, {
      code: second.code,
      verifier,
      clientId: client.client_id,
      redirectUri,
      resource: 'https://evil.example.com/mcp'
    })
    expect(wrongResource.status).toBe(400)
    expect((await wrongResource.json()).error).toBe('invalid_target')
  })

  it('兼容 /mcp/oauth/* 端点与重复 /mcp 的 resource', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const redirectUri = `${context.base}/callback`
    const client = await registerClient(context.base, redirectUri)
    const { verifier, challenge } = pkcePair()

    const url = new URL(`${context.base}/mcp/oauth/authorize`)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', client.client_id)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('scope', 'mcp')
    url.searchParams.set('state', 'state-prefixed')
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('resource', `${context.base}/mcp/mcp`)
    const page = await fetch(url)
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('/mcp/oauth/authorize/decision')
    const requestId = html.match(/name="requestId" value="([^"]+)"/)?.[1]
    expect(requestId).toBeTruthy()

    const decision = await fetch(`${context.base}/mcp/oauth/authorize/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ requestId, decision: 'approve' }),
      redirect: 'manual'
    })
    expect(decision.status).toBe(302)
    const location = new URL(decision.headers.get('location'))
    const code = location.searchParams.get('code')
    expect(code).toBeTruthy()

    const tokenResponse = await fetch(`${context.base}/mcp/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: `${context.base}/mcp/mcp`
      })
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = await tokenResponse.json()

    const call = await rpc(context.base, tokens.access_token, {
      jsonrpc: '2.0',
      id: 8,
      method: 'ping',
      params: {}
    })
    expect(call.status).toBe(200)

    const prefixedMeta = await fetch(`${context.base}/mcp/.well-known/oauth-protected-resource`)
    expect(prefixedMeta.status).toBe(200)
    expect((await prefixedMeta.json()).resource).toBe(`${context.base}/mcp`)
  })

  it('关闭 OAuth 后元数据返回 404，401 不再下发 resource_metadata', async () => {
    const context = await startServer({ allowOAuth: false })
    cleanup.push(() => context.server.close())

    const meta = await fetch(`${context.base}/.well-known/oauth-protected-resource`)
    expect(meta.status).toBe(404)

    const unauthorized = await rpc(context.base, '', { jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('www-authenticate')).toBeNull()
  })

  it('撤销全部令牌后 OAuth access token 立即失效', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const redirectUri = `${context.base}/callback`
    const client = await registerClient(context.base, redirectUri)
    const { verifier, challenge } = pkcePair()
    const issued = await authorizeAndDecide(context.base, {
      clientId: client.client_id,
      redirectUri,
      challenge,
      resource: `${context.base}/mcp`
    })
    const tokenResponse = await exchangeCode(context.base, {
      code: issued.code,
      verifier,
      clientId: client.client_id,
      redirectUri,
      resource: `${context.base}/mcp`
    })
    const tokens = await tokenResponse.json()

    const before = await rpc(context.base, tokens.access_token, { jsonrpc: '2.0', id: 5, method: 'ping', params: {} })
    expect(before.status).toBe(200)

    expect(context.oauth.revokeAll()).toBeGreaterThan(0)
    const after = await rpc(context.base, tokens.access_token, { jsonrpc: '2.0', id: 6, method: 'ping', params: {} })
    expect(after.status).toBe(401)
  })
})
