import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMcpHttpServer } from '../../plugins/agent-mcp/mcpServer.js'

const silentLogger = { info() {}, warn() {}, error() {} }

async function startServer(overrides = {}) {
  let token = overrides.token || 'test-token'
  const calls = []
  const server = createMcpHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: () => token,
    serverInfo: { name: 'artificer-agent', version: '0.1.0' },
    listTools: () => [{
      name: 'demo_tool',
      description: '演示工具',
      inputSchema: { type: 'object', properties: {} }
    }],
    callTool: async (name, args) => {
      calls.push({ name, args })
      if (name !== 'demo_tool') throw new Error(`未知工具: ${name}`)
      if (args.fail) throw new Error('工具执行失败')
      return { ok: true, echo: args }
    },
    logger: silentLogger,
    ...overrides
  })
  await server.listen()
  const base = `http://127.0.0.1:${server.status().port}`
  return {
    server,
    base,
    calls,
    setToken(next) { token = next },
    getToken() { return token }
  }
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

describe('Agent MCP 协议层', () => {
  const cleanup = []
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()()
  })

  it('缺少或错误令牌时返回 401，正确令牌可完成初始化握手', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const unauthorized = await rpc(context.base, '', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(unauthorized.status).toBe(401)

    const wrong = await rpc(context.base, 'wrong', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(wrong.status).toBe(401)

    const response = await rpc(context.base, 'test-token', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } }
    })
    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.id).toBe(1)
    expect(payload.result.protocolVersion).toBe('2025-03-26')
    expect(payload.result.serverInfo.name).toBe('artificer-agent')
    expect(payload.result.capabilities.tools).toBeTruthy()
  })

  it('未知协议版本回退到当前版本，通知返回 202，未知方法返回 -32601', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const init = await (await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      id: 'a',
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' }
    })).json()
    expect(init.result.protocolVersion).toBe('2025-06-18')

    const notified = await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    })
    expect(notified.status).toBe(202)

    const unknown = await (await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      id: 2,
      method: 'unknown/method'
    })).json()
    expect(unknown.error.code).toBe(-32601)
  })

  it('tools/list 与 tools/call 正常工作，工具异常以 isError 返回', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const list = await (await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list'
    })).json()
    expect(list.result.tools).toHaveLength(1)
    expect(list.result.tools[0].name).toBe('demo_tool')

    const success = await (await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'demo_tool', arguments: { hello: 'world' } }
    })).json()
    expect(success.result.isError).toBe(false)
    expect(JSON.parse(success.result.content[0].text)).toEqual({ ok: true, echo: { hello: 'world' } })
    expect(context.calls[0]).toEqual({ name: 'demo_tool', args: { hello: 'world' } })

    const failure = await (await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'demo_tool', arguments: { fail: true } }
    })).json()
    expect(failure.result.isError).toBe(true)
    expect(failure.result.content[0].text).toContain('工具执行失败')

    const missing = await (await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'missing_tool' }
    })).json()
    expect(missing.result.isError).toBe(true)
    expect(missing.result.content[0].text).toContain('未知工具')
  })

  it('支持批量请求，并按请求顺序返回非通知响应', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const batch = await (await rpc(context.base, context.getToken(), [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' }
    ])).json()
    expect(Array.isArray(batch)).toBe(true)
    expect(batch.map((item) => item.id)).toEqual([1, 2])
  })

  it('GET 明确返回 405，DELETE 返回成功，健康检查无需令牌', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const getResponse = await fetch(`${context.base}/mcp?token=${context.getToken()}`)
    expect(getResponse.status).toBe(405)

    const deleted = await fetch(`${context.base}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${context.getToken()}` }
    })
    expect(deleted.status).toBe(200)

    const health = await (await fetch(`${context.base}/health`)).json()
    expect(health.ok).toBe(true)
    expect(health.port).toBeGreaterThan(0)
  })

  it('令牌轮换后旧令牌立即失效', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const before = await rpc(context.base, 'test-token', { jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(before.status).toBe(200)

    context.setToken('rotated-token')
    const oldToken = await rpc(context.base, 'test-token', { jsonrpc: '2.0', id: 2, method: 'ping' })
    expect(oldToken.status).toBe(401)
    const newToken = await rpc(context.base, 'rotated-token', { jsonrpc: '2.0', id: 3, method: 'ping' })
    expect(newToken.status).toBe(200)
  })

  it('取消通知会回调 onCancel，且不产生响应体', async () => {
    const onCancel = vi.fn()
    const context = await startServer({ onCancel })
    cleanup.push(() => context.server.close())

    const response = await rpc(context.base, context.getToken(), {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 42 }
    })
    expect(response.status).toBe(202)
    expect(onCancel).toHaveBeenCalledWith(42, expect.objectContaining({ remoteAddress: expect.any(String) }))
  })

  it('超过请求体上限时返回错误而不是挂起', async () => {
    const context = await startServer()
    cleanup.push(() => context.server.close())

    const response = await fetch(`${context.base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${context.getToken()}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(1024 * 1024 + 10) })
    })
    expect([400, 413]).toContain(response.status)
  })
})
