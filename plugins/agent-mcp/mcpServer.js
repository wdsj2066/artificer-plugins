/**
 * 零依赖 MCP 服务端（Streamable HTTP）。
 *
 * 只实现 MCP 客户端实际使用的最小协议面：initialize、ping、tools/list、
 * tools/call，以及 initialized / cancelled 通知。GET /mcp 按规范返回 405，
 * 表示服务端不主动推送消息；需要 stdio 的客户端走同目录 stdio.js 桥接。
 */
import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18'
])
const MAX_BODY_BYTES = 1024 * 1024

export class McpRpcError extends Error {
  constructor(code, message, data) {
    super(message)
    this.code = code
    this.data = data
  }
}

function negotiateVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : MCP_PROTOCOL_VERSION
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function extractToken(req, url) {
  const authorization = String(req.headers.authorization || '')
  if (authorization.startsWith('Bearer ')) return authorization.slice(7).trim()
  const header = req.headers['x-artificer-mcp-token']
  if (typeof header === 'string' && header.trim()) return header.trim()
  return String(url.searchParams.get('token') || '').trim()
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    let overflow = false
    const chunks = []
    req.on('data', (chunk) => {
      if (overflow) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // 继续把剩余数据读完再返回错误，直接 destroy 会让客户端收到连接重置而不是 4xx。
        overflow = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (overflow) return reject(new McpRpcError(-32600, '请求体过大'))
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve(undefined)
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new McpRpcError(-32700, '无法解析 JSON-RPC 消息'))
      }
    })
    req.on('error', reject)
  })
}

function isNotification(message) {
  return Boolean(message) && typeof message === 'object' && !('id' in message)
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) }
  }
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

/** MCP tools/call 返回内容：字符串直接输出，对象序列化为可读 JSON。 */
export function toToolContent(result) {
  const text = typeof result === 'string'
    ? result
    : JSON.stringify(result ?? null, null, 2)
  return [{ type: 'text', text }]
}

export function createMcpHttpServer({
  host = '127.0.0.1',
  port = 8092,
  token,
  serverInfo,
  instructions = '',
  listTools,
  callTool,
  onCancel,
  oauth = null,
  logger = console
}) {
  const startedAt = Date.now()
  let listening = false
  let boundPort = null
  const expectedToken = () => (typeof token === 'function' ? token() : token)

  async function dispatch(message, context = {}) {
    const { method, params, id } = message || {}
    if (typeof method !== 'string') {
      throw new McpRpcError(-32600, '缺少 method 字段')
    }

    switch (method) {
      case 'initialize':
        return {
          protocolVersion: negotiateVersion(params?.protocolVersion),
          capabilities: {
            tools: { listChanged: false },
            logging: {}
          },
          serverInfo,
          ...(instructions ? { instructions } : {})
        }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: await listTools() }
      case 'tools/call': {
        const name = params?.name
        if (typeof name !== 'string' || !name) {
          throw new McpRpcError(-32602, '缺少工具名称 name')
        }
        const args = params?.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}
        try {
          const result = await callTool(name, args, context)
          return { content: toToolContent(result), isError: false }
        } catch (error) {
          // 工具级失败通过 isError 返回，让调用方模型能读到失败原因并自行补救，
          // 不把它升级成 JSON-RPC 协议错误。
          return {
            content: toToolContent({
              success: false,
              error: error?.message || String(error)
            }),
            isError: true
          }
        }
      }
      case 'logging/setLevel':
        return {}
      case 'resources/list':
        return { resources: [] }
      case 'resources/templates/list':
        return { resourceTemplates: [] }
      case 'prompts/list':
        return { prompts: [] }
      default:
        throw new McpRpcError(-32601, `不支持的方法: ${method}`)
    }
  }

  async function handleNotification(message, context) {
    if (message.method === 'notifications/cancelled') {
      try {
        await onCancel?.(message.params?.requestId, context)
      } catch (error) {
        logger.warn?.(`[agent-mcp] 取消通知处理失败: ${error?.message || error}`)
      }
    }
    return undefined
  }

  async function handleMessage(message, context) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(message?.id, -32600, '无效的 JSON-RPC 消息')
    }
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return jsonRpcError(message.id, -32600, '无效的 JSON-RPC 请求')
    }
    if (isNotification(message)) {
      await handleNotification(message, context)
      return undefined
    }
    try {
      const result = await dispatch(message, context)
      return jsonRpcResult(message.id, result)
    } catch (error) {
      if (error instanceof McpRpcError) {
        return jsonRpcError(message.id, error.code, error.message, error.data)
      }
      logger.error?.(`[agent-mcp] 处理 ${message.method} 失败: ${error?.message || error}`)
      return jsonRpcError(message.id, -32603, error?.message || '内部错误')
    }
  }

  const server = http.createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(jsonRpcError(null, -32600, '无效的请求地址')))
      return
    }

    // OAuth 元数据、注册、授权与令牌端点由独立模块处理，未命中时返回 false 继续走 MCP 路由。
    if (oauth?.handle && await oauth.handle(req, res, url)) return

    // 健康检查不暴露任何业务信息，便于本机页面与反向代理探测。
    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        ok: true,
        name: serverInfo?.name,
        version: serverInfo?.version,
        listening,
        port: boundPort,
        uptimeMs: Date.now() - startedAt
      }))
      return
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(jsonRpcError(null, -32601, 'Not Found')))
      return
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Artificer-MCP-Token, Mcp-Session-Id'
      })
      res.end()
      return
    }

    const secret = expectedToken()
    const presented = extractToken(req, url)
    const staticAccepted = Boolean(secret) && constantTimeEqual(presented, secret)
    const oauthAccepted = !staticAccepted && Boolean(presented) && Boolean(oauth?.verifyAccessToken?.(presented))
    if (!staticAccepted && !oauthAccepted) {
      const metadataUrl = oauth?.resourceMetadataUrl?.(req) || ''
      const headers = { 'Content-Type': 'application/json; charset=utf-8' }
      if (metadataUrl) {
        headers['WWW-Authenticate'] = presented
          ? `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`
          : `Bearer resource_metadata="${metadataUrl}"`
      }
      res.writeHead(401, headers)
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: metadataUrl
            ? '缺少或无效令牌。支持标准 OAuth：按 WWW-Authenticate 的 resource_metadata 指引完成授权；也可在 Agent MCP 页面获取静态令牌'
            : '令牌无效，请在 Artificer 的 Agent MCP 页面获取访问令牌'
        }
      }))
      return
    }

    if (req.method === 'GET') {
      // 本服务不主动推送消息，按规范以 405 明确拒绝，避免客户端误等 SSE。
      res.writeHead(405, {
        Allow: 'POST, DELETE, OPTIONS',
        'Content-Type': 'application/json; charset=utf-8'
      })
      res.end(JSON.stringify(jsonRpcError(null, -32000, '请使用 POST 发送 JSON-RPC 消息')))
      return
    }

    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, {
        Allow: 'POST, DELETE, OPTIONS',
        'Content-Type': 'application/json; charset=utf-8'
      })
      res.end(JSON.stringify(jsonRpcError(null, -32000, '不支持的请求方法')))
      return
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(jsonRpcError(null, error.code || -32700, error.message)))
      return
    }

    const context = {
      remoteAddress: req.socket.remoteAddress,
      sessionId: req.headers['mcp-session-id'] || null
    }

    if (body === undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(jsonRpcError(null, -32700, '请求体为空')))
      return
    }

    if (Array.isArray(body)) {
      const responses = []
      for (const message of body) {
        const response = await handleMessage(message, context)
        if (response) responses.push(response)
      }
      if (responses.length === 0) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(responses))
      return
    }

    const response = await handleMessage(body, context)
    if (!response) {
      res.writeHead(202)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(response))
  })

  server.on('clientError', (error, socket) => {
    logger.warn?.(`[agent-mcp] 客户端连接错误: ${error?.message || error}`)
    try { socket.destroy() } catch {}
  })

  return {
    server,
    async listen(targetPort = port) {
      if (listening) return boundPort
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(targetPort, host)
      })
      listening = true
      boundPort = server.address()?.port || port
      return boundPort
    },
    async close() {
      if (!listening) return
      listening = false
      await new Promise((resolve) => server.close(() => resolve()))
    },
    status() {
      return {
        listening,
        host,
        port: boundPort || port,
        endpoint: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${boundPort || port}/mcp`,
        startedAt,
        oauth: oauth?.status?.() || null
      }
    }
  }
}

export function generateAccessToken() {
  return randomBytes(24).toString('base64url')
}
