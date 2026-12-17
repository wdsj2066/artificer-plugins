import { describe, expect, it, vi } from 'vitest'
import { register } from '../../plugins/fastsh-shell/server.js'

const mocks = vi.hoisted(() => ({ execFileSync: vi.fn() }))

vi.mock('node:child_process', () => ({ execFileSync: mocks.execFileSync }))

function createContext(settings = {}) {
  const adapters = []
  const warnings = []
  const infos = []
  return {
    adapters,
    warnings,
    infos,
    ctx: {
      registerShellAdapter: adapter => {
        adapters.push(adapter)
        return true
      },
      getSettings: () => settings,
      logger: { warn: msg => warnings.push(msg), info: msg => infos.push(msg) }
    }
  }
}

describe('fastsh-shell 插件', () => {
  it('注册 fastsh shell 适配器并生成 run 调用', () => {
    mocks.execFileSync.mockReset()
    const { ctx, adapters } = createContext()
    register(ctx)
    expect(adapters).toHaveLength(1)
    const adapter = adapters[0]
    expect(adapter).toMatchObject({ id: 'fastsh', label: 'fastsh', encoding: 'utf-8', rank: 4 })
    expect(adapter.hints.join(' ')).toContain('POSIX')

    const local = 'C:\\Users\\demo\\AppData\\Local'
    const exists = target => target === `${local}\\fastsh\\fastsh.exe`
    expect(adapter.detect({ platform: 'win32', env: { LOCALAPPDATA: local }, exists })).toEqual({
      path: `${local}\\fastsh\\fastsh.exe`
    })
    expect(adapter.buildInvocation('echo ok', {
      candidate: { path: `${local}\\fastsh\\fastsh.exe` },
      env: { LOCALAPPDATA: local }
    })).toEqual({
      file: `${local}\\fastsh\\fastsh.exe`,
      args: ['run', 'echo ok'],
      shell: false
    })
  })

  it('优先使用设置中的自定义路径，并按 PATH 回退检测', () => {
    mocks.execFileSync.mockReset().mockReturnValue('C:\\tools\\fastsh.exe\r\n')
    const custom = 'D:\\dev tools\\fastsh\\fastsh.exe'
    const { ctx, adapters } = createContext({ fastshPath: ` ${custom} ` })
    register(ctx)
    const adapter = adapters[0]
    expect(adapter.detect({ platform: 'win32', env: {}, exists: target => target === custom })).toEqual({ path: custom })
    expect(adapter.buildInvocation('echo ok', { env: {} })).toEqual({ file: custom, args: ['run', 'echo ok'], shell: false })

    const fallback = createContext()
    register(fallback.ctx)
    expect(fallback.adapters[0].detect({
      platform: 'win32',
      env: {},
      exists: target => target === 'C:\\tools\\fastsh.exe'
    })).toEqual({ path: 'C:\\tools\\fastsh.exe' })
    expect(mocks.execFileSync).toHaveBeenCalledWith('where.exe', ['fastsh'], expect.any(Object))
  })

  it('非 Windows 或未安装时不返回终端，旧宿主缺少注册 API 时给出警告', () => {
    mocks.execFileSync.mockReset().mockReturnValue('')
    const { ctx, adapters, warnings } = createContext()
    register(ctx)
    expect(adapters[0].detect({ platform: 'darwin', env: {}, exists: () => true })).toBeNull()
    expect(adapters[0].detect({ platform: 'win32', env: {}, exists: () => false })).toBeNull()

    const legacyWarnings = []
    expect(() => register({
      logger: { warn: msg => legacyWarnings.push(msg) }
    })).not.toThrow()
    expect(legacyWarnings[0]).toContain('registerShellAdapter')

    const rejected = createContext()
    rejected.ctx.registerShellAdapter = () => false
    register(rejected.ctx)
    expect(rejected.warnings[0]).toContain('failed')
  })
})
