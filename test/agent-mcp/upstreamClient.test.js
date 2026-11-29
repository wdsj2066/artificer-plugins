import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { createUpstream, normalizeOrigin, reachable } from '../../plugins/agent-mcp/upstreamClient.js'

const silentLogger = { info() {}, warn() {}, error() {} }

async function startHost(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    server,
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

function createStore() {
  const data = new Map()
  return {
    get: (key) => data.get(key),
    set: (key, value) => data.set(key, value),
    data
  }
}

describe('宿主 API 客户端', () => {
  const cleanup = []
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()()
  })

  it('规范化上游地址，拒绝非 HTTP 或带凭据的地址', () => {
    expect(normalizeOrigin('http://127.0.0.1:45873')).toBe('http://127.0.0.1:45873')
    expect(normalizeOrigin('https://example.com/base')).toBe('https://example.com')
    expect(normalizeOrigin('ftp://example.com')).toBe('')
    expect(normalizeOrigin('http://user:pass@example.com')).toBe('')
    expect(normalizeOrigin('not-a-url')).toBe('')
  })

  it('reachable 能区分监听与未监听端口', async () => {
    const host = await startHost((req, res) => res.end('ok'))
    cleanup.push(host.close)
    expect(await reachable('127.0.0.1', host.port)).toBe(true)
    await host.close()
    cleanup.pop()
    expect(await reachable('127.0.0.1', host.port)).toBe(false)
  })

  it('手动配置优先，请求会携带网关令牌并解析统一响应', async () => {
    const requests = []
    const host = await startHost((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization })
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ success: true, data: { ok: true, path: req.url } }))
    })
    cleanup.push(host.close)

    const upstream = createUpstream({
      settings: () => ({ upstream: host.origin, gatewayToken: 'gateway-secret' }),
      store: createStore(),
      logger: silentLogger
    })

    const data = await upstream.request('/api/sessions')
    expect(data).toEqual({ ok: true, path: '/api/sessions' })
    expect(requests[0].authorization).toBe('Bearer gateway-secret')

    const status = await upstream.status()
    expect(status).toEqual({ origin: host.origin, source: 'manual' })
  })

  it('宿主返回 success=false 或非 2xx 时抛出可读错误', async () => {
    const host = await startHost((req, res) => {
      if (req.url === '/api/fail') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ success: false, error: '会话不存在' }))
        return
      }
      res.statusCode = 500
      res.end(JSON.stringify({ error: '服务器错误' }))
    })
    cleanup.push(host.close)

    const upstream = createUpstream({
      settings: () => ({ upstream: host.origin }),
      store: createStore(),
      logger: silentLogger
    })
    await expect(upstream.request('/api/fail')).rejects.toThrow('会话不存在')
    await expect(upstream.request('/api/broken')).rejects.toThrow('服务器错误')
  })

  it('自动探测宿主端口，并缓存探测结果', async () => {
    const host = await startHost((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ success: true, data: { ok: true } }))
    })
    cleanup.push(host.close)

    const store = createStore()
    const probes = []
    const upstream = createUpstream({
      settings: () => ({ upstream: '' }),
      store,
      logger: silentLogger,
      env: { API_PORT: String(host.port) },
      probe: async (hostname, port) => {
        probes.push(port)
        return port === host.port
      }
    })

    const status = await upstream.status()
    expect(status).toEqual({ origin: host.origin, source: 'env' })
    expect(store.get('upstreamPort')).toBe(host.port)

    // 第二次解析直接使用缓存，不重复探测。
    const before = probes.length
    await upstream.status()
    expect(probes.length).toBe(before)
  })

  it('宿主只监听 IPv6 回环时使用 [::1] 地址', async () => {
    const upstream = createUpstream({
      settings: () => ({ upstream: '' }),
      store: createStore(),
      logger: silentLogger,
      env: { API_PORT: '45999' },
      probe: async (host, port) => host === '::1' && port === 45999
    })

    const status = await upstream.status()
    expect(status).toEqual({ origin: 'http://[::1]:45999', source: 'env' })
  })

  it('流式对话按换行解析事件，并把授权模式传给宿主', async () => {
    let body = null
    const host = await startHost((req, res) => {
      if (req.url !== '/api/chat/stream') {
        res.statusCode = 404
        res.end('{}')
        return
      }
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        body = JSON.parse(raw)
        res.setHeader('Content-Type', 'application/x-ndjson')
        res.write(`${JSON.stringify({ type: 'start', model: 'm' })}\n`)
        res.write(`${JSON.stringify({ type: 'chunk', content: '你好' })}\n`)
        res.end(`${JSON.stringify({ type: 'done', status: 'completed' })}\n`)
      })
    })
    cleanup.push(host.close)

    const upstream = createUpstream({
      settings: () => ({ upstream: host.origin }),
      store: createStore(),
      logger: silentLogger
    })

    const events = []
    await upstream.streamChat({
      sessionId: 's-1',
      message: '任务',
      approvalMode: 'always',
      onEvent: (event) => events.push(event)
    })

    expect(body).toEqual({ message: '任务', sessionId: 's-1', approvalMode: 'always' })
    expect(events.map((event) => event.type)).toEqual(['start', 'chunk', 'done'])
    expect(events[1].content).toBe('你好')
  })

  it('流式对话启动失败时抛出错因', async () => {
    const host = await startHost((req, res) => {
      res.statusCode = 400
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ success: false, error: '会话忙' }))
    })
    cleanup.push(host.close)

    const upstream = createUpstream({
      settings: () => ({ upstream: host.origin }),
      store: createStore(),
      logger: silentLogger
    })
    await expect(upstream.streamChat({
      sessionId: 's-1',
      message: '任务',
      onEvent: () => {}
    })).rejects.toThrow('会话忙')
  })

  it('从本机 Host 头记住上游端口，忽略外部地址', async () => {
    const store = createStore()
    const upstream = createUpstream({
      settings: () => ({ upstream: '' }),
      store,
      logger: silentLogger,
      probe: async () => false
    })

    upstream.rememberHost('127.0.0.1:45999')
    expect(store.get('upstreamPort')).toBe(45999)

    store.set('upstreamPort', 1234)
    upstream.rememberHost('evil.example:9999')
    expect(store.get('upstreamPort')).toBe(1234)
  })
})
