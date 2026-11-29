#!/usr/bin/env node
/**
 * stdio → Streamable HTTP 桥接。
 *
 * 供 Claude Desktop、Claude Code、Codex 等只支持 stdio 的客户端接入：
 *   ARTIFICER_MCP_URL=http://127.0.0.1:8092/mcp
 *   ARTIFICER_MCP_TOKEN=<插件页面显示的令牌>
 *   node <插件目录>/stdio.js
 *
 * stdout 只写 JSON-RPC 响应，日志全部走 stderr，避免污染协议流。
 */
import process from 'node:process'

const endpoint = String(
  process.env.ARTIFICER_MCP_URL ||
  `http://127.0.0.1:${process.env.ARTIFICER_MCP_PORT || 8092}/mcp`
).trim()
const token = String(process.env.ARTIFICER_MCP_TOKEN || '').trim()

if (!token) {
  process.stderr.write('[agent-mcp-stdio] 缺少 ARTIFICER_MCP_TOKEN，请在 Artificer 的 Agent MCP 页面复制令牌\n')
  process.exit(1)
}

let buffer = ''
let pending = 0
let stdinClosed = false

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function rpcError(id, code, message) {
  writeMessage({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
}

async function forward(message) {
  pending += 1
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(message)
    })
    if (response.status === 202 || response.status === 204) return
    const text = await response.text()
    if (!text) {
      if (response.ok) return
      const id = Array.isArray(message) ? null : message?.id
      rpcError(id, -32603, `HTTP ${response.status}`)
      return
    }
    // 宿主返回的已经是完整 JSON-RPC 响应，原样转发给 stdio 客户端。
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
  } catch (error) {
    const id = Array.isArray(message) ? null : message?.id
    if ('id' in (message || {})) {
      rpcError(id, -32000, `无法连接 Artificer MCP 服务（${endpoint}）：${error?.message || error}`)
    } else {
      process.stderr.write(`[agent-mcp-stdio] 通知转发失败: ${error?.message || error}\n`)
    }
  } finally {
    pending -= 1
    if (stdinClosed && pending === 0) process.exit(0)
  }
}

function consumeLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    rpcError(null, -32700, '无法解析 JSON-RPC 消息')
    return
  }
  void forward(message)
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    consumeLine(line)
  }
})
process.stdin.on('end', () => {
  if (buffer.trim()) consumeLine(buffer)
  buffer = ''
  stdinClosed = true
  if (pending === 0) process.exit(0)
})
process.stdin.on('error', (error) => {
  process.stderr.write(`[agent-mcp-stdio] 读取 stdin 失败: ${error?.message || error}\n`)
  process.exit(1)
})
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
