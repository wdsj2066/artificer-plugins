import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { register } from '../../plugins/agent-mcp/server.js'

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'agent-mcp')
const silentLogger = { info() {}, warn() {}, error() {} }

async function freePort() {
  const server = http.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function occupiedPortWithFreeNext() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const blocker = http.createServer()
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = blocker.address().port
    const nextFree = await new Promise((resolve) => {
      const probe = http.createServer()
      probe.once('error', () => resolve(false))
      probe.listen(port + 1, '127.0.0.1', () => probe.close(() => resolve(true)))
    })
    if (nextFree) return { blocker, port }
    await new Promise((resolve) => blocker.close(resolve))
  }
  throw new Error('找不到连续可用的端口对')
}

function createContext({ port, settings = {} }) {
  const store = new Map()
  const routes = []
  const disposers = []
  return {
    store,
    routes,
    disposers,
    ctx: {
      pluginDir,
      logger: silentLogger,
      getSettings: () => ({
        host: '127.0.0.1',
        port,
        upstream: 'http://127.0.0.1:1',
        autoApprove: false,
        ...settings
      }),
      getStore: () => ({
        get: (key) => store.get(key),
        set: (key, value) => store.set(key, value),
        delete: (key) => store.delete(key)
      }),
      registerRoute: (route) => routes.push(route),
      disposeWithPlugin: (disposer) => disposers.push(disposer)
    }
  }
}

function localInput({ ip = '127.0.0.1', origin, body } = {}) {
  return {
    req: { socket: { remoteAddress: ip }, headers: { origin, host: '127.0.0.1:45873' }, body },
    res: {
      status(value) { this.statusCode = value },
      statusCode: 200
    },
    body
  }
}

async function closeContext(disposers) {
  for (const dispose of disposers.reverse()) {
    try { await dispose() } catch {}
  }
}

describe('Agent MCP 插件入口', () => {
  const contexts = []
  afterEach(async () => {
    while (contexts.length) await closeContext(contexts.pop().disposers)
  })

  it('启动独立 MCP 监听并暴露状态、令牌与工具清单', async () => {
    const port = await freePort()
    const { ctx, routes, disposers, store } = createContext({ port })
    await register(ctx)
    contexts.push({ disposers })

    const statusRoute = routes.find((route) => route.path.endsWith('/status'))
    const result = await statusRoute.handler(localInput())
    expect(result.success).toBe(true)
    expect(result.data.running).toBe(true)
    expect(result.data.endpoint).toBe(`http://127.0.0.1:${port}/mcp`)
    expect(result.data.server.protocolVersion).toBe('2025-06-18')
    expect(result.data.token).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    expect(result.data.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'artificer_run_task',
      'artificer_get_task',
      'artificer_reply',
      'artificer_cancel_task',
      'artificer_list_agents'
    ]))
    expect(result.data.stdio.args[0]).toBe(join(pluginDir, 'stdio.js'))
    expect(result.data.upstream.origin).toBe('http://127.0.0.1:1')
    expect(store.get('accessToken')).toBe(result.data.token)

    const mcpResult = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${result.data.token}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    const payload = await mcpResult.json()
    expect(payload.result.tools).toHaveLength(result.data.tools.length)
  })

  it('管理接口只接受本机来源，拒绝外部 Origin', async () => {
    const port = await freePort()
    const { ctx, routes, disposers } = createContext({ port })
    await register(ctx)
    contexts.push({ disposers })

    const statusRoute = routes.find((route) => route.path.endsWith('/status'))
    const remote = await statusRoute.handler(localInput({ ip: '192.168.1.8' }))
    expect(remote.success).toBe(false)
    expect(remote.error).toContain('本机')

    const foreignOrigin = await statusRoute.handler(localInput({ origin: 'https://evil.example' }))
    expect(foreignOrigin.success).toBe(false)

    const trusted = await statusRoute.handler(localInput({ origin: 'http://localhost:5500' }))
    expect(trusted.success).toBe(true)
  })

  it('轮换令牌后旧令牌立即失效，新令牌可继续访问', async () => {
    const port = await freePort()
    const { ctx, routes, disposers } = createContext({ port })
    await register(ctx)
    contexts.push({ disposers })

    const statusRoute = routes.find((route) => route.path.endsWith('/status'))
    const rotateRoute = routes.find((route) => route.path.endsWith('/token/rotate'))

    const before = await statusRoute.handler(localInput())
    const rotated = await rotateRoute.handler(localInput())
    expect(rotated.data.token).not.toBe(before.data.token)

    const call = (token) => fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })

    expect((await call(before.data.token)).status).toBe(401)
    expect((await call(rotated.data.token)).status).toBe(200)
  })

  it('重启接口按当前设置重建监听', async () => {
    const port = await freePort()
    const { ctx, routes, disposers } = createContext({ port })
    await register(ctx)
    contexts.push({ disposers })

    const restartRoute = routes.find((route) => route.path.endsWith('/restart'))
    const result = await restartRoute.handler(localInput())
    expect(result.success).toBe(true)
    expect(result.data.port).toBe(port)

    const health = await fetch(`http://127.0.0.1:${port}/health`)
    expect((await health.json()).ok).toBe(true)
  })

  it('端口被占用时自动顺延到下一个可用端口，并在状态中说明', async () => {
    const { blocker, port } = await occupiedPortWithFreeNext()
    try {
      const { ctx, routes, disposers } = createContext({ port })
      await register(ctx)
      contexts.push({ disposers })

      const statusRoute = routes.find((route) => route.path.endsWith('/status'))
      const result = await statusRoute.handler(localInput())
      expect(result.success).toBe(true)
      expect(result.data.running).toBe(true)
      expect(result.data.server.port).toBe(port + 1)
      expect(result.data.endpoint).toBe(`http://127.0.0.1:${port + 1}/mcp`)
      expect(result.data.portFallback).toEqual({ requested: port, actual: port + 1 })
    } finally {
      await new Promise((resolve) => blocker.close(resolve))
    }
  })
})
