/**
 * 宿主 Artificer API 客户端。
 *
 * 插件不与宿主共享内部模块，只通过本机 HTTP API 使用 Agent 能力。上游地址
 * 优先取插件设置，其次宿主注入的 API_PORT，最后探测默认端口，避免开发版
 * （45874）与安装版（45873）混用。
 */
import { connect } from 'node:net'

const DEFAULT_PORTS = [45873, 45874]
const PROBE_TIMEOUT_MS = 600

export function normalizeOrigin(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  if (!['http:', 'https:'].includes(url.protocol)) return ''
  if (url.username || url.password) return ''
  return url.origin
}

export function reachable(host, port, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const finish = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export function createUpstream({
  settings = () => ({}),
  store,
  logger = console,
  probe = reachable,
  env = process.env
} = {}) {
  let detected = null
  let detecting = null

  const manualOrigin = () => normalizeOrigin(settings()?.upstream)

  async function detect() {
    const cachedPort = Number(store?.get?.('upstreamPort'))
    const envPort = Number(env.API_PORT)
    const ports = []
    if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) ports.push(envPort)
    if (Number.isInteger(cachedPort) && cachedPort > 0 && cachedPort <= 65535) ports.push(cachedPort)
    for (const port of DEFAULT_PORTS) if (!ports.includes(port)) ports.push(port)

    for (const port of ports) {
      for (const host of ['127.0.0.1', '::1']) {
        if (!(await probe(host, port))) continue
        store?.set?.('upstreamPort', port)
        return {
          // 宿主可能只监听 IPv6 回环（localhost 解析为 ::1），两种回环都要探测。
          origin: host === '::1' ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`,
          source: port === envPort ? 'env' : 'auto'
        }
      }
    }
    return { origin: `http://127.0.0.1:${DEFAULT_PORTS[0]}`, source: 'default' }
  }

  async function resolveOrigin({ force = false } = {}) {
    const manual = manualOrigin()
    if (manual) return { origin: manual, source: 'manual' }
    if (detected && !force) return detected
    if (!detecting) {
      detecting = detect()
        .then((result) => {
          detected = result
          return result
        })
        .finally(() => { detecting = null })
    }
    return detecting
  }

  function rememberHost(hostHeader) {
    if (!hostHeader) return
    try {
      const url = new URL(`http://${hostHeader}`)
      const hostname = url.hostname.replace(/^\[|\]$/g, '')
      if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) return
      const port = Number(url.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return
      if (detected?.source === 'manual') return
      const origin = `http://${hostname === '::1' ? '[::1]' : hostname}:${port}`
      if (detected?.origin !== origin) detected = { origin, source: 'auto' }
      store?.set?.('upstreamPort', port)
    } catch {}
  }

  function headers(extra) {
    const result = { 'Content-Type': 'application/json', ...extra }
    const gatewayToken = String(settings()?.gatewayToken || '').trim()
    if (gatewayToken) result.Authorization = `Bearer ${gatewayToken}`
    return result
  }

  async function send(origin, path, { method = 'GET', body, signal, timeoutMs = 30000 } = {}) {
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal || timeout)
    let response
    try {
      response = await fetch(`${origin}${path}`, {
        method,
        headers: headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined
      })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      throw new Error(`无法连接本机 Artificer API（${origin}）：${error?.message || error}`)
    }

    const text = await response.text()
    let payload = null
    if (text) {
      try { payload = JSON.parse(text) } catch {}
    }
    if (!response.ok) {
      throw new Error(payload?.error || `Artificer API 返回 HTTP ${response.status}`)
    }
    if (payload && payload.success === false) {
      throw new Error(payload.error || 'Artificer API 调用失败')
    }
    return payload?.data !== undefined ? payload.data : payload
  }

  async function request(path, options = {}) {
    const { origin } = await resolveOrigin()
    try {
      return await send(origin, path, options)
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      if (manualOrigin()) throw error
      // 宿主切换端口或重启后，缓存的探测结果可能过期；强制重新探测再试一次。
      const retried = await resolveOrigin({ force: true })
      if (retried.origin === origin) throw error
      return send(retried.origin, path, options)
    }
  }

  /**
   * 调用流式对话接口并逐条解析换行分隔的 JSON 事件。
   * 不依赖 SSE `data:` 前缀：宿主当前直接写入 JSON 行。
   */
  async function streamChat({
    sessionId,
    message,
    mode,
    approvalMode = 'auto',
    signal,
    onEvent,
    timeoutMs = 0
  }) {
    const { origin } = await resolveOrigin()
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal || timeout)
    let response
    try {
      response = await fetch(`${origin}/api/chat/stream`, {
        method: 'POST',
        headers: headers({ Accept: 'application/x-ndjson, application/json' }),
        body: JSON.stringify({
          message,
          sessionId,
          approvalMode,
          ...(mode ? { mode } : {})
        }),
        signal: combined
      })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      throw new Error(`无法连接本机 Artificer API（${origin}）：${error?.message || error}`)
    }

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      let detail = text
      try { detail = JSON.parse(text)?.error || text } catch {}
      throw new Error(detail || `对话流启动失败（HTTP ${response.status}）`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (!line) continue
          try {
            onEvent(JSON.parse(line))
          } catch {
            logger.warn?.('[agent-mcp] 忽略无法解析的流事件')
          }
        }
      }
      const tail = buffer.trim()
      if (tail) {
        try { onEvent(JSON.parse(tail)) } catch {}
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
  }

  return {
    request,
    streamChat,
    resolveOrigin,
    rememberHost,
    async status() {
      const info = await resolveOrigin()
      return info
    }
  }
}
