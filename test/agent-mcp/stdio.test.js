import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createMcpHttpServer } from '../../plugins/agent-mcp/mcpServer.js'

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'agent-mcp')
const stdioPath = join(pluginDir, 'stdio.js')
const silentLogger = { info() {}, warn() {}, error() {} }

function waitForLine(stream, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('等待 stdio 响应超时'))
    }, timeoutMs)
    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      const index = buffer.indexOf('\n')
      if (index < 0) return
      const line = buffer.slice(0, index)
      cleanup()
      resolve(line)
    }
    const cleanup = () => {
      clearTimeout(timer)
      stream.removeListener('data', onData)
    }
    stream.on('data', onData)
  })
}

describe('Agent MCP stdio 桥接', () => {
  const cleanup = []
  afterEach(async () => {
    while (cleanup.length) {
      const fn = cleanup.pop()
      await fn()
    }
  })

  it('把 stdin 的 JSON-RPC 消息转发到 HTTP 服务并回写响应', async () => {
    const server = createMcpHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'stdio-token',
      serverInfo: { name: 'artificer-agent', version: '0.1.0' },
      listTools: () => [],
      callTool: async () => ({ ok: true }),
      logger: silentLogger
    })
    await server.listen()
    cleanup.push(() => server.close())

    const child = spawn(process.execPath, [stdioPath], {
      env: {
        ...process.env,
        ARTIFICER_MCP_URL: `http://127.0.0.1:${server.status().port}/mcp`,
        ARTIFICER_MCP_TOKEN: 'stdio-token'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    cleanup.push(() => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve()
      child.once('exit', resolve)
      child.kill()
    }))

    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    })}\n`)

    const response = JSON.parse(await waitForLine(child.stdout))
    expect(response.id).toBe(7)
    expect(response.result.serverInfo.name).toBe('artificer-agent')
    expect(response.result.protocolVersion).toBe('2025-06-18')
  })

  it('缺少令牌时直接报错退出，不污染 stdout', async () => {
    const child = spawn(process.execPath, [stdioPath], {
      env: { ...process.env, ARTIFICER_MCP_TOKEN: '' },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    const code = await new Promise((resolve) => child.once('exit', resolve))
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('ARTIFICER_MCP_TOKEN')
  })
})
