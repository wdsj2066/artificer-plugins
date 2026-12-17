import { execFileSync } from 'node:child_process'

const ADAPTER_ID = 'fastsh'

function findFromPath() {
  try {
    const output = execFileSync('where.exe', ['fastsh'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return output
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => /fastsh(\.exe|\.cmd)?$/i.test(line)) || ''
  } catch {
    return ''
  }
}

function detectFastsh({ platform, env, exists, configuredPath }) {
  const candidates = []
  if (configuredPath) candidates.push(configuredPath)
  if (platform === 'win32') {
    if (env.FASTSH_PATH) candidates.push(env.FASTSH_PATH)
    if (env.LOCALAPPDATA) candidates.push(`${env.LOCALAPPDATA}\\fastsh\\fastsh.exe`)
    if (env.ProgramFiles) candidates.push(`${env.ProgramFiles}\\fastsh\\fastsh.exe`)
  }
  for (const target of candidates) {
    if (target && exists(target)) return { path: target }
  }
  if (platform === 'win32') {
    const fromPath = findFromPath()
    if (fromPath && exists(fromPath)) return { path: fromPath }
  }
  return null
}

export function register(ctx) {
  if (typeof ctx.registerShellAdapter !== 'function') {
    ctx.logger?.warn?.('当前 Artificer 版本未提供 ctx.registerShellAdapter，请升级到 1.4.0-beta.3 或更高版本')
    return
  }

  const settings = ctx.getSettings?.() || {}
  const configuredPath = typeof settings.fastshPath === 'string' ? settings.fastshPath.trim() : ''

  const ok = ctx.registerShellAdapter({
    id: ADAPTER_ID,
    label: 'fastsh',
    encoding: 'utf-8',
    rank: 4,
    hints: [
      'fastsh 终端',
      '使用 POSIX 风格命令与管道（rg/fd/awk/sed/jq/diff 等内建命令）',
      '不要使用 PowerShell cmdlet 语法'
    ],
    detect({ platform, env, exists }) {
      return detectFastsh({ platform, env, exists, configuredPath })
    },
    buildInvocation(command, { candidate, env }) {
      const exe = candidate?.path
        || configuredPath
        || (env?.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\fastsh\\fastsh.exe` : 'fastsh.exe')
      return { file: exe, args: ['run', command], shell: false }
    }
  })

  if (ok) {
    ctx.logger?.info?.(`fastsh shell adapter registered${configuredPath ? `: ${configuredPath}` : ''}`)
  } else {
    ctx.logger?.warn?.('fastsh shell adapter registration failed (built-in or duplicate id)')
  }
}
