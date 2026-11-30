/**
 * Agent MCP 插件入口。
 *
 * 在宿主进程内启动一个独立的 MCP 服务（默认 127.0.0.1:8092/mcp），把 Artificer
 * Agent 能力暴露给 Claude Code、Codex、Cursor 等外部 Agent。插件只通过本机
 * REST API 调用宿主，不导入宿主内部模块，也不改写宿主核心逻辑。
 */
import { join } from 'node:path'
import { createUpstream, normalizeOrigin } from './upstreamClient.js'
import { AgentTaskRunner } from './taskRunner.js'
import { buildAgentTools } from './tools.js'

// 宿主只对入口文件追加缓存参数，入口内部的静态导入在热重载后会命中旧模块。
// 这里显式带版本参数加载协议与 OAuth 实现，保证插件重载即生效，无需重启整个应用。
const cacheBustedImport = (relativePath) => {
  const url = new URL(relativePath, import.meta.url)
  url.searchParams.set('v', String(Date.now()))
  return import(/* @vite-ignore */ url.href)
}

const { createMcpHttpServer, generateAccessToken, MCP_PROTOCOL_VERSION } = await cacheBustedImport('./mcpServer.js')
const { createOAuthServer } = await cacheBustedImport('./oauthServer.js')

const SERVER_NAME = 'artificer-agent'
const SERVER_VERSION = '0.1.10'
const DEFAULT_PORT = 8092
const TOKEN_KEY = 'accessToken'
const LOCAL_ADDRESSES = ['127.0.0.1', '::1', '::ffff:127.0.0.1']

function numberSetting(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) return fallback
  return number
}

function normalizePublicBase(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol)) return ''
    return url.origin
  } catch {
    return ''
  }
}

function isLocalRequest(req) {
  const address = req?.socket?.remoteAddress
  if (!LOCAL_ADDRESSES.includes(address)) return false
  const origin = req?.headers?.origin
  if (!origin) return true
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)
  } catch {
    return false
  }
}

export async function register(ctx) {
  const settings = () => ctx.getSettings() || {}
  const store = ctx.getStore()
  const logger = ctx.logger || console

  const ensureToken = () => {
    const existing = String(store.get(TOKEN_KEY) || '').trim()
    if (existing) return existing
    const token = generateAccessToken()
    store.set(TOKEN_KEY, token)
    return token
  }

  const upstream = createUpstream({ settings, store, logger })
  const runner = new AgentTaskRunner({ upstream, settings, logger })
  const { listTools, callTool } = buildAgentTools({ upstream, runner })
  const oauth = createOAuthServer({
    store,
    logger,
    allowOAuth: () => settings().allowOAuth !== false,
    publicUrl: () => settings().publicUrl || ''
  })

  let token = ensureToken()
  let mcp = null
  let startError = ''

  const host = () => String(settings().host || '127.0.0.1').trim() || '127.0.0.1'
  const port = () => numberSetting(settings().port, DEFAULT_PORT, 1024, 65535)

  async function startServer() {
    const requested = port()
    const instance = createMcpHttpServer({
      host: host(),
      port: requested,
      token: () => token,
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions:
        '本服务把本机 Artificer Agent 暴露为 MCP 工具。artificer_run_task 可让该 Agent 在工作区读写文件、执行命令并完成多步任务；返回 running 时用 artificer_get_task 轮询；返回 needs_input 时用 artificer_reply 回答。',
      listTools,
      callTool,
      oauth,
      logger
    })
    // 同一台机器可能同时运行安装版与开发版，两个实例都会加载本插件。
    // 端口被占用时顺延到下一个可用端口，避免后启动的实例直接不可用。
    let lastError = null
    for (let offset = 0; offset <= 20; offset += 1) {
      const candidate = requested + offset
      if (candidate > 65535) break
      try {
        const bound = await instance.listen(candidate)
        if (bound !== requested) {
          logger.warn?.(`[agent-mcp] 端口 ${requested} 已被占用，自动改用 ${bound}`)
        }
        return instance
      } catch (error) {
        lastError = error
        if (error?.code !== 'EADDRINUSE') throw error
      }
    }
    throw new Error(
      `监听端口 ${requested}-${Math.min(65535, requested + 20)} 都被占用${lastError ? `：${lastError.message}` : ''}，请修改插件设置中的监听端口`
    )
  }

  try {
    mcp = await startServer()
    logger.info?.(`[agent-mcp] MCP 服务已启动: http://${host()}:${mcp.status().port}/mcp`)
  } catch (error) {
    startError = error?.message || String(error)
    logger.error?.(`[agent-mcp] MCP 服务启动失败: ${startError}`)
  }

  ctx.disposeWithPlugin(() => {
    try { runner.dispose() } catch {}
    const closing = mcp?.close?.()
    mcp = null
    return closing
  })

  const guard = (handler) => async (input) => {
    if (!isLocalRequest(input?.req)) {
      try { input?.res?.status?.(403) } catch {}
      return { success: false, error: '请在本机 Artificer 中管理 MCP 服务' }
    }
    upstream.rememberHost(input?.req?.headers?.host)
    return handler(input)
  }

  ctx.registerRoute({
    method: 'GET',
    path: '/api/plugins/agent-mcp/status',
    handler: guard(async () => {
      const resolved = await upstream.status().catch((error) => ({
        origin: '',
        source: 'default',
        error: error?.message || String(error)
      }))
      const manual = normalizeOrigin(settings().upstream)
      const status = mcp?.status?.() || {
        listening: false,
        host: host(),
        port: port(),
        endpoint: `http://${host()}:${port()}/mcp`,
        startedAt: null
      }
      const endpointHost = status.host === '0.0.0.0' ? '127.0.0.1' : status.host
      const endpoint = `http://${endpointHost}:${status.port}/mcp`
      const publicBase = normalizePublicBase(settings().publicUrl)
      const oauthBase = publicBase || endpoint.replace(/\/mcp$/, '')
      const requestedPort = port()
      const portFallback = status.listening && status.port !== requestedPort
        ? { requested: requestedPort, actual: status.port }
        : null
      return {
        success: true,
        data: {
          running: Boolean(status.listening) && !startError,
          error: startError || null,
          endpoint,
          portFallback,
          server: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
            protocolVersion: MCP_PROTOCOL_VERSION,
            host: status.host,
            port: status.port,
            listening: Boolean(status.listening),
            startedAt: status.startedAt
          },
          token,
          oauth: {
            ...oauth.status(oauthBase),
            publicUrl: publicBase,
            clientList: oauth.listClients()
          },
          stdio: {
            command: 'node',
            args: [join(ctx.pluginDir || '.', 'stdio.js')],
            env: {
              ARTIFICER_MCP_URL: endpoint,
              ARTIFICER_MCP_TOKEN: token
            }
          },
          tools: listTools().map((tool) => ({
            name: tool.name,
            description: tool.description
          })),
          jobs: await runner.list(20),
          upstream: {
            origin: resolved.origin,
            source: manual ? 'manual' : (resolved.source || 'auto'),
            ...(resolved.error ? { error: resolved.error } : {})
          },
          approval: {
            autoApprove: settings().autoApprove === true
          },
          taskTimeoutSec: numberSetting(settings().taskTimeoutSec, 1800, 30, 86400)
        }
      }
    })
  })

  ctx.registerRoute({
    method: 'GET',
    path: '/api/plugins/agent-mcp/jobs',
    handler: guard(async () => ({
      success: true,
      data: await runner.list(20)
    }))
  })

  ctx.registerRoute({
    method: 'POST',
    path: '/api/plugins/agent-mcp/token/rotate',
    handler: guard(async () => {
      token = generateAccessToken()
      store.set(TOKEN_KEY, token)
      return {
        success: true,
        message: '新令牌已生成，已连接的 MCP 客户端需要更新配置',
        data: { token }
      }
    })
  })

  ctx.registerRoute({
    method: 'GET',
    path: '/api/plugins/agent-mcp/oauth/clients',
    handler: guard(async () => ({
      success: true,
      data: oauth.listClients()
    }))
  })

  ctx.registerRoute({
    method: 'POST',
    path: '/api/plugins/agent-mcp/oauth/clients',
    handler: guard(async ({ body }) => {
      try {
        const created = oauth.createClient({
          clientName: body?.clientName,
          redirectUris: body?.redirectUris,
          tokenEndpointAuthMethod: body?.tokenEndpointAuthMethod
        })
        return { success: true, data: created }
      } catch (error) {
        return { success: false, error: error?.message || '创建 OAuth 客户端失败' }
      }
    })
  })

  ctx.registerRoute({
    method: 'POST',
    path: '/api/plugins/agent-mcp/oauth/clients/delete',
    handler: guard(async ({ body }) => {
      const clientId = String(body?.clientId || '').trim()
      if (!clientId) return { success: false, error: '缺少 clientId' }
      if (!oauth.deleteClient(clientId)) return { success: false, error: '客户端不存在' }
      return { success: true, message: 'OAuth 客户端已删除' }
    })
  })

  ctx.registerRoute({
    method: 'POST',
    path: '/api/plugins/agent-mcp/oauth/reset',
    handler: guard(async () => {
      const revoked = oauth.revokeAll()
      return {
        success: true,
        message: revoked > 0 ? `已断开 ${revoked} 个 OAuth 令牌` : '当前没有有效的 OAuth 令牌',
        data: oauth.status(normalizePublicBase(settings().publicUrl) || `http://${host()}:${port()}`)
      }
    })
  })

  ctx.registerRoute({
    method: 'POST',
    path: '/api/plugins/agent-mcp/restart',
    handler: guard(async () => {
      try {
        await mcp?.close?.()
        mcp = null
        mcp = await startServer()
        startError = ''
        return { success: true, data: mcp.status() }
      } catch (error) {
        startError = error?.message || String(error)
        return { success: false, error: startError }
      }
    })
  })

}
