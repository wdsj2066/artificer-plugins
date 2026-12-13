import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentTaskRunner } from '../../plugins/agent-mcp/taskRunner.js'

const silentLogger = { info() {}, warn() {}, error() {} }

function createUpstreamStub({ mode = 'complete' } = {}) {
  const state = {
    created: [],
    answers: [],
    aborted: [],
    streamArgs: null,
    sessions: new Set()
  }
  let releaseInput = null

  const upstream = {
    async request(path, options = {}) {
      if (path === '/api/sessions' && options.method === 'POST') {
        state.created.push(options.body)
        const sessionId = `session-${state.created.length}`
        state.sessions.add(sessionId)
        return { sessionId }
      }
      if (path === '/api/chat/answer') {
        state.answers.push(options.body)
        releaseInput?.()
        releaseInput = null
        return { success: true, message: '已提交' }
      }
      if (path === '/api/chat/abort') {
        state.aborted.push(options.body)
        state.abortedSignal?.()
        return { aborted: true }
      }
      if (path.includes('/stream/status')) return { active: true, busy: true }
      if (path.endsWith('/messages') || path.includes('/messages?')) {
        return {
          total: 1,
          messages: [{ role: 'assistant', content: '持久化的历史结果' }]
        }
      }
      if (path.startsWith('/api/sessions/')) {
        const id = decodeURIComponent(path.split('/')[3])
        if (!state.sessions.has(id)) throw new Error(`Session not found: ${id}`)
        return { id }
      }
      throw new Error(`unexpected request: ${path}`)
    },
    async streamChat({ sessionId, message, approvalMode, signal, onEvent }) {
      state.streamArgs = { sessionId, message, approvalMode }
      onEvent({ type: 'start', model: 'test-model' })
      onEvent({ type: 'chunk', content: '正在处理' })
      onEvent({ type: 'tool_call', name: 'readFile', args: { path: 'a.txt' }, callId: 'call-1' })
      onEvent({ type: 'tool_result', name: 'readFile', callId: 'call-1', success: true, result: { ok: true } })

      if (mode === 'slow') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 50)
          state.abortedSignal = () => {
            clearTimeout(timer)
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }
          signal?.addEventListener?.('abort', state.abortedSignal, { once: true })
        })
      }

      if (mode === 'hang') {
        await new Promise((resolve, reject) => {
          state.abortedSignal = () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }
          signal?.addEventListener?.('abort', state.abortedSignal, { once: true })
        })
      }

      if (mode === 'needs-input') {
        onEvent({
          type: 'confirmation_needed',
          toolName: 'writeFile',
          args: { path: 'a.txt' },
          callId: 'call-2',
          grantScopes: ['once', 'session']
        })
        await new Promise((resolve) => { releaseInput = resolve })
        onEvent({ type: 'chunk', content: '，已继续完成' })
      }

      onEvent({ type: 'done', status: 'completed' })
    }
  }

  return { upstream, state }
}

describe('Agent MCP 任务运行器', () => {
  const runners = []
  afterEach(() => {
    while (runners.length) runners.pop().dispose()
  })

  function createRunner(settings = {}, stub = createUpstreamStub()) {
    const runner = new AgentTaskRunner({
      upstream: stub.upstream,
      settings: () => ({ taskTimeoutSec: 30, autoApprove: false, ...settings }),
      logger: silentLogger
    })
    runners.push(runner)
    return { runner, state: stub.state }
  }

  it('新任务自动创建会话，聚合文本与工具调用，完成时返回结果', async () => {
    const { runner, state } = createRunner()

    const result = await runner.run({
      task: '读取 a.txt 并总结',
      agent_id: 'general-assistant',
      model: 'custom-model',
      workspace_path: 'C:/work/demo',
      wait_seconds: 2
    })

    expect(state.created).toEqual([{
      agentId: 'general-assistant',
      model: 'custom-model',
      workspacePathOverride: 'C:/work/demo'
    }])
    expect(result.status).toBe('completed')
    expect(result.session_id).toBe('session-1')
    expect(result.text).toBe('正在处理')
    expect(result.tool_calls).toEqual([{
      name: 'readFile',
      success: true,
      args_preview: '{"path":"a.txt"}',
      result_preview: '{"ok":true}'
    }])
    expect(result.model).toBe('test-model')
    expect(state.streamArgs.approvalMode).toBe('auto')
  })

  it('传入 session_id 时复用会话而不新建，autoApprove 打开后使用 always 授权', async () => {
    const { runner, state } = createRunner({ autoApprove: true })
    state.sessions.add('existing-session')

    const result = await runner.run({
      task: '继续完成任务',
      session_id: 'existing-session',
      wait_seconds: 2
    })

    expect(state.created).toHaveLength(0)
    expect(result.session_id).toBe('existing-session')
    expect(state.streamArgs.approvalMode).toBe('always')
    expect(result.status).toBe('completed')
  })

  it('遇到确认级操作返回 needs_input，批准后继续直至完成', async () => {
    const { runner, state } = createRunner({}, createUpstreamStub({ mode: 'needs-input' }))

    const pending = await runner.run({ task: '写文件', wait_seconds: 2 })
    expect(pending.status).toBe('needs_input')
    expect(pending.pending).toMatchObject({ kind: 'confirmation', tool_name: 'writeFile' })

    const approvalMissing = await runner.reply({ session_id: pending.session_id }).catch((error) => error)
    expect(approvalMissing).toBeInstanceOf(Error)
    expect(approvalMissing.message).toContain('approved')

    const finished = await runner.reply({
      session_id: pending.session_id,
      approved: true,
      remember: true,
      wait_seconds: 2
    })
    expect(state.answers).toEqual([{
      sessionId: pending.session_id,
      approved: true,
      remember: true
    }])
    expect(finished.status).toBe('completed')
    expect(finished.text).toBe('正在处理，已继续完成')
  })

  it('wait_seconds 到期后返回 running，任务仍在后台继续', async () => {
    const { runner } = createRunner({}, createUpstreamStub({ mode: 'slow' }))

    const result = await runner.run({ task: '慢任务', wait_seconds: 0 })
    expect(result.status).toBe('running')
    expect(result.hint).toContain('artificer_get_task')

    await new Promise((resolve) => setTimeout(resolve, 80))
    const finished = await runner.get(result.session_id)
    expect(finished.status).toBe('completed')
  })

  it('未配置或配置为 0 时不会中止长任务', async () => {
    vi.useFakeTimers()
    try {
      const { runner, state } = createRunner(
        { taskTimeoutSec: 0 },
        createUpstreamStub({ mode: 'hang' })
      )

      const result = await runner.run({ task: '超长任务', wait_seconds: 0 })
      expect(result.status).toBe('running')

      await vi.advanceTimersByTimeAsync(31 * 60 * 1000)

      expect(state.aborted).toEqual([])
      const status = await runner.get(result.session_id)
      expect(status.status).toBe('running')
    } finally {
      vi.useRealTimers()
    }
  })

  it('显式配置 taskTimeoutSec 时超时会中止任务并给出原因', async () => {
    vi.useFakeTimers()
    try {
      const { runner, state } = createRunner(
        { taskTimeoutSec: 30 },
        createUpstreamStub({ mode: 'hang' })
      )

      const result = await runner.run({ task: '超长任务', wait_seconds: 0 })
      expect(result.status).toBe('running')

      await vi.advanceTimersByTimeAsync(30 * 1000 + 1)

      expect(state.aborted).toEqual([{ sessionId: result.session_id }])
      const status = await runner.get(result.session_id)
      expect(status.status).toBe('error')
      expect(status.error).toContain('任务超过 30 秒未完成')
    } finally {
      vi.useRealTimers()
    }
  })

  it('取消运行中的任务会调用宿主动作并返回 aborted', async () => {
    const { runner, state } = createRunner({}, createUpstreamStub({ mode: 'slow' }))

    const running = await runner.run({ task: '慢任务', wait_seconds: 0 })
    const cancelled = await runner.cancel(running.session_id)
    expect(cancelled.aborted).toBe(true)
    expect(state.aborted).toEqual([{ sessionId: running.session_id }])

    const status = await runner.get(running.session_id)
    expect(status.status).toBe('aborted')
  })

  it('任务失败与空任务分别给出明确错误', async () => {
    const { runner } = createRunner()
    const empty = await runner.run({ task: '   ' }).catch((error) => error)
    expect(empty).toBeInstanceOf(Error)
    expect(empty.message).toContain('缺少任务描述')

    const upstream = {
      async request(path) {
        if (path === '/api/sessions') return { sessionId: 'session-x' }
        throw new Error('unexpected')
      },
      async streamChat({ onEvent }) {
        onEvent({ type: 'start', model: 'm' })
        onEvent({ type: 'error', error: '模型调用失败' })
      }
    }
    const failing = new AgentTaskRunner({
      upstream,
      settings: () => ({ taskTimeoutSec: 30 }),
      logger: silentLogger
    })
    runners.push(failing)
    const result = await failing.run({ task: '失败任务', wait_seconds: 1 })
    expect(result.status).toBe('error')
    expect(result.error).toBe('模型调用失败')
  })

  it('插件重载后 get 使用宿主状态与最近消息给出兜底视图', async () => {
    const { runner, state } = createRunner()
    state.sessions.add('persisted-session')

    const result = await runner.get('persisted-session')
    expect(result.status).toBe('running')
    expect(result.text).toBe('持久化的历史结果')
    expect(result.note).toContain('兜底视图')
  })
})
