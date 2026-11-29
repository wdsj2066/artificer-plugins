import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgentTools } from '../../plugins/agent-mcp/tools.js'

function createTools(response) {
  const request = vi.fn(async () => response)
  const { listTools, callTool } = buildAgentTools({
    upstream: { request },
    runner: {}
  })
  return { request, listTools, callTool }
}

describe('artificer_create_workspace', () => {
  const cleanup = []
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()()
  })

  async function makeDir() {
    const dir = await mkdtemp(join(tmpdir(), 'artificer-workspace-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  it('注册工具并声明名称与文件夹为必填参数', () => {
    const { listTools } = createTools(null)
    const tool = listTools().find((item) => item.name === 'artificer_create_workspace')

    expect(tool).toBeTruthy()
    expect(tool.inputSchema.required).toEqual(['name', 'folders'])
    expect(tool.inputSchema.properties.folders.minItems).toBe(1)
    expect(tool.inputSchema.properties.description.type).toBe('string')
  })

  it('转发 POST /api/workspaces 并返回宿主工作区记录', async () => {
    const dir = await makeDir()
    const record = {
      id: 'ws_test_1',
      name: '支付服务',
      type: 'workspace',
      description: '支付团队主仓库',
      createdAt: 1,
      updatedAt: 1,
      folders: [{ path: dir, name: 'payments' }]
    }
    const { request, callTool } = createTools(record)

    const result = await callTool('artificer_create_workspace', {
      name: '  支付服务  ',
      folders: [dir],
      description: '支付团队主仓库'
    })

    expect(result).toBe(record)
    expect(result.id).toBe('ws_test_1')
    expect(request).toHaveBeenCalledTimes(1)
    const [requestPath, options] = request.mock.calls[0]
    expect(requestPath).toBe('/api/workspaces')
    expect(options).toEqual({
      method: 'POST',
      body: { name: '支付服务', folders: [dir], description: '支付团队主仓库' },
      timeoutMs: 15000
    })
  })

  it('省略 description 时按宿主约定传 null', async () => {
    const dir = await makeDir()
    const { request, callTool } = createTools({ id: 'ws_test_2', folders: [] })

    const result = await callTool('artificer_create_workspace', {
      name: '临时工作区',
      folders: [dir]
    })

    expect(result).toEqual({ id: 'ws_test_2', folders: [] })
    expect(request.mock.calls[0][1].body).toEqual({
      name: '临时工作区',
      folders: [dir],
      description: null
    })
  })

  it('拒绝空名称、空文件夹与非字符串路径，且不调用宿主', async () => {
    const dir = await makeDir()
    const cases = [
      [{ name: '   ', folders: [dir] }, '工作区名称不能为空'],
      [{ name: 123, folders: [dir] }, '工作区名称不能为空'],
      [{ name: '项目', folders: [] }, 'folders 必须是非空数组'],
      [{ name: '项目' }, 'folders 必须是非空数组'],
      [{ name: '项目', folders: [123] }, '文件夹路径必须是非空字符串'],
      [{ name: '项目', folders: ['   '] }, '文件夹路径必须是非空字符串']
    ]

    for (const [args, message] of cases) {
      const { request, callTool } = createTools({ id: 'unused' })
      await expect(callTool('artificer_create_workspace', args)).rejects.toThrow(message)
      expect(request).not.toHaveBeenCalled()
    }
  })

  it('拒绝相对路径、不存在的路径和非目录路径，且不调用宿主', async () => {
    const dir = await makeDir()
    const filePath = join(dir, 'note.txt')
    await writeFile(filePath, 'x')
    const cases = [
      [{ name: '项目', folders: ['relative/folder'] }, '文件夹路径必须是绝对路径'],
      [{ name: '项目', folders: [join(dir, 'missing')] }, '文件夹不存在或无法访问'],
      [{ name: '项目', folders: [filePath] }, '路径不是文件夹']
    ]

    for (const [args, message] of cases) {
      const { request, callTool } = createTools({ id: 'unused' })
      await expect(callTool('artificer_create_workspace', args)).rejects.toThrow(message)
      expect(request).not.toHaveBeenCalled()
    }
  })

  it('拒绝非字符串 description，且不调用宿主', async () => {
    const dir = await makeDir()
    const { request, callTool } = createTools({ id: 'unused' })

    await expect(callTool('artificer_create_workspace', {
      name: '项目',
      folders: [dir],
      description: 123
    })).rejects.toThrow('description 必须是字符串')
    expect(request).not.toHaveBeenCalled()
  })

  it('重复文件夹交由宿主判断，并原样抛出宿主错误', async () => {
    const dir = await makeDir()
    const { request, callTool } = createTools(null)
    request.mockRejectedValueOnce(new Error('工作区内存在重复的文件夹路径'))

    await expect(callTool('artificer_create_workspace', {
      name: '重复路径',
      folders: [dir, dir]
    })).rejects.toThrow('工作区内存在重复的文件夹路径')

    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1].body.folders).toEqual([dir, dir])
  })

  it('宿主连接失败时原样抛出错误', async () => {
    const dir = await makeDir()
    const { request, callTool } = createTools(null)
    request.mockRejectedValueOnce(new Error('无法连接本机 Artificer API（http://127.0.0.1:45873）'))

    await expect(callTool('artificer_create_workspace', {
      name: '项目',
      folders: [dir]
    })).rejects.toThrow('无法连接本机 Artificer API')
    expect(request).toHaveBeenCalledTimes(1)
  })
})
