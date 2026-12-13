/**
 * 后台任务运行器：把一次 Agent 对话包装成可轮询的任务。
 *
 * MCP 工具调用随时可能超时或被客户端取消，但宿主里的 Agent 回合不应跟着
 * 断掉。因此任务在插件进程内持续消费对话流，工具调用只负责“发起 + 等待
 * 一段时间”，超时后返回 running，由调用方继续轮询。
 */
const TERMINAL = new Set(['completed', 'error', 'aborted'])
const MAX_JOBS = 100
const JOB_RETENTION_MS = 2 * 60 * 60 * 1000
const MAX_TEXT_CHARS = 120000
const MAX_RESULT_CHARS = 20000
const MAX_TOOL_CALLS = 60

function clamp(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function preview(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export class AgentTaskRunner {
  constructor({ upstream, settings = () => ({}), logger = console, now = Date.now }) {
    this.upstream = upstream
    this.settings = settings
    this.logger = logger
    this.now = now
    this.jobs = new Map()
  }

  _prune() {
    const now = this.now()
    for (const [sessionId, job] of this.jobs) {
      if (TERMINAL.has(job.status) && now - (job.finishedAt || job.startedAt) > JOB_RETENTION_MS) {
        this.jobs.delete(sessionId)
      }
    }
    if (this.jobs.size <= MAX_JOBS) return
    const finished = [...this.jobs.entries()]
      .filter(([, job]) => TERMINAL.has(job.status))
      .sort((a, b) => (a[1].finishedAt || 0) - (b[1].finishedAt || 0))
    for (const [sessionId] of finished) {
      if (this.jobs.size <= MAX_JOBS) break
      this.jobs.delete(sessionId)
    }
  }

  _notify(job) {
    const waiters = job.waiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  _wait(job, milliseconds) {
    if (milliseconds <= 0) return Promise.resolve()
    if (TERMINAL.has(job.status) || job.status === 'needs_input') return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(finish, milliseconds)
      timer.unref?.()
      function finish() {
        clearTimeout(timer)
        job.waiters = job.waiters.filter((item) => item !== finish)
        resolve()
      }
      job.waiters.push(finish)
    })
  }

  _finish(job, status, error) {
    if (TERMINAL.has(job.status)) return
    job.status = status
    job.error = error || job.error || null
    job.finishedAt = this.now()
    job.pending = null
    this._notify(job)
  }

  _onEvent(job, event) {
    if (!event || typeof event !== 'object') return
    job.lastEventAt = this.now()
    switch (event.type) {
      case 'chunk':
        if (typeof event.content === 'string') {
          job.text = (job.text + event.content).slice(0, MAX_TEXT_CHARS)
        }
        break
      case 'start':
        job.model = event.model || job.model
        job.startedAt = job.startedAt || this.now()
        break
      case 'tool_call':
        if (job.toolCalls.length < MAX_TOOL_CALLS) {
          job.toolCalls.push({
            name: event.name,
            call_id: event.callId || null,
            args_preview: preview(event.args)
          })
        }
        break
      case 'tool_result': {
        const target = [...job.toolCalls].reverse().find((item) =>
          (event.callId && item.call_id === event.callId) || (!item.success && !item.done)
        )
        if (target) {
          target.success = event.success !== false
          target.done = true
          target.result_preview = preview(event.result)
        }
        break
      }
      case 'usage':
        job.usage = {
          input_tokens: event.input || 0,
          cached_tokens: event.cached || 0,
          output_tokens: event.output || 0,
          total_tokens: event.total || 0
        }
        break
      case 'plan_created':
        job.plan = event.plan || null
        job.status = 'needs_input'
        job.pending = {
          kind: 'plan',
          plan_id: event.planId || null,
          plan: event.plan || null
        }
        this._notify(job)
        break
      case 'confirmation_needed':
        job.status = 'needs_input'
        job.pending = {
          kind: 'confirmation',
          tool_name: event.toolName,
          args_preview: preview(event.args),
          grant_scopes: event.grantScopes || [],
          default_scope: event.defaultScope || null
        }
        this._notify(job)
        break
      case 'ask_user':
        job.status = 'needs_input'
        job.pending = {
          kind: 'ask_user',
          question: event.question || '',
          options: event.options || [],
          questions: event.questions || null
        }
        this._notify(job)
        break
      case 'done':
        this._finish(job, 'completed')
        break
      case 'error':
        this._finish(job, 'error', event.error || 'Agent 执行失败')
        break
      case 'plan_rejected':
        this._finish(job, 'error', event.error || '计划已被拒绝')
        break
      case 'aborted':
        this._finish(job, 'aborted', event.error || '任务已取消')
        break
      default:
        break
    }
  }

  async _consume(job, { approvalMode, mode }) {
    // 0 表示不限制：长任务默认不再被固定时限中止，只有显式配置正整数时才启用。
    const taskTimeoutSec = clamp(this.settings()?.taskTimeoutSec, 0, 86400, 0)
    const controller = new AbortController()
    job.abortController = controller
    let timer = null
    if (taskTimeoutSec > 0) {
      timer = setTimeout(() => {
        job.timedOut = true
        this.upstream.request('/api/chat/abort', {
          method: 'POST',
          body: { sessionId: job.sessionId },
          timeoutMs: 5000
        }).catch(() => {})
        controller.abort()
      }, taskTimeoutSec * 1000)
      timer.unref?.()
    }

    try {
      await this.upstream.streamChat({
        sessionId: job.sessionId,
        message: job.task,
        mode,
        approvalMode,
        signal: controller.signal,
        onEvent: (event) => this._onEvent(job, event)
      })
    } catch (error) {
      if (job.status === 'running' || job.status === 'needs_input') {
        if (job.timedOut) {
          this._finish(job, 'error', `任务超过 ${taskTimeoutSec} 秒未完成，已中止`)
        } else if (error?.name === 'AbortError') {
          this._finish(job, 'aborted', '任务已取消')
        } else {
          this._finish(job, 'error', error?.message || String(error))
        }
      }
    } finally {
      if (timer) clearTimeout(timer)
      job.abortController = null
    }

    if (job.status === 'running') {
      this._finish(job, 'error', '对话流已结束，但没有收到完成事件')
    } else if (job.status === 'needs_input') {
      this._finish(job, 'error', '等待用户输入时对话流已关闭，请到 Artificer 界面继续')
    }
  }

  _summary(job) {
    const elapsed = (job.finishedAt || this.now()) - job.startedAt
    const text = job.text || ''
    return {
      session_id: job.sessionId,
      status: job.status,
      model: job.model || null,
      text: text.length > MAX_RESULT_CHARS
        ? `${text.slice(0, MAX_RESULT_CHARS)}\n\n[输出过长已截断，共 ${text.length} 字符，可调用 artificer_get_session 查看完整历史]`
        : text,
      tool_calls: job.toolCalls.map((item) => ({
        name: item.name,
        success: item.success,
        args_preview: item.args_preview,
        ...(item.result_preview ? { result_preview: item.result_preview } : {})
      })),
      pending: job.pending,
      error: job.error,
      usage: job.usage || null,
      started_at: new Date(job.startedAt).toISOString(),
      elapsed_ms: elapsed,
      ...(job.status === 'running' ? { hint: '任务仍在运行，可调用 artificer_get_task 轮询' } : {})
    }
  }

  async run(args = {}) {
    this._prune()
    const task = String(args.task || '').trim()
    if (!task) throw new Error('缺少任务描述 task')

    let sessionId = String(args.session_id || '').trim()
    if (sessionId) {
      const existing = this.jobs.get(sessionId)
      if (existing && !TERMINAL.has(existing.status)) {
        throw new Error(`会话 ${sessionId} 仍在执行（${existing.status}），请先轮询或取消`)
      }
      await this.upstream.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        timeoutMs: 15000
      })
    } else {
      const created = await this.upstream.request('/api/sessions', {
        method: 'POST',
        timeoutMs: 30000,
        body: {
          ...(args.agent_id ? { agentId: String(args.agent_id) } : {}),
          ...(args.model ? { model: String(args.model) } : {}),
          ...(args.workspace_path ? { workspacePathOverride: String(args.workspace_path) } : {})
        }
      })
      sessionId = created?.sessionId
      if (!sessionId) throw new Error('创建会话失败：未返回 sessionId')
    }

    const now = this.now()
    const job = {
      sessionId,
      task,
      status: 'running',
      text: '',
      toolCalls: [],
      pending: null,
      error: null,
      model: null,
      usage: null,
      plan: null,
      startedAt: now,
      lastEventAt: now,
      finishedAt: null,
      waiters: [],
      abortController: null,
      timedOut: false
    }
    this.jobs.set(sessionId, job)

    const approvalMode = args.approval_mode === 'auto' || args.approval_mode === 'readonly'
      ? 'auto'
      : (this.settings()?.autoApprove === true ? 'always' : 'auto')
    const mode = ['direct', 'plan'].includes(args.mode) ? args.mode : undefined
    this._consume(job, { approvalMode, mode }).catch((error) => {
      this.logger.error?.(`[agent-mcp] 任务异常: ${error?.message || error}`)
      this._finish(job, 'error', error?.message || String(error))
    })

    const waitSeconds = clamp(args.wait_seconds, 0, 300, 60)
    await this._wait(job, waitSeconds * 1000)
    return this._summary(job)
  }

  async get(sessionId) {
    const id = String(sessionId || '').trim()
    if (!id) throw new Error('缺少 session_id')
    const job = this.jobs.get(id)
    if (job) return this._summary(job)

    // 插件重载后内存任务丢失，用宿主状态和最近消息给出一个可用的兜底视图。
    const [status, history] = await Promise.all([
      this.upstream.request(`/api/chat/stream/status?sessionId=${encodeURIComponent(id)}`, { timeoutMs: 10000 }),
      this.upstream.request(`/api/sessions/${encodeURIComponent(id)}/messages?limit=50`, { timeoutMs: 15000 })
    ])
    const messages = Array.isArray(history?.messages) ? history.messages : []
    const lastAssistant = [...messages].reverse().find((item) => item.role === 'assistant')
    return {
      session_id: id,
      status: status?.busy || status?.active ? 'running' : 'idle',
      text: lastAssistant?.content || '',
      tool_calls: [],
      pending: null,
      error: null,
      usage: null,
      elapsed_ms: null,
      note: '这是插件重载后的兜底视图；完整历史请调用 artificer_get_session'
    }
  }

  async list(limit = 10) {
    this._prune()
    const jobs = [...this.jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, clamp(limit, 1, 50, 10))
      .map((job) => ({
        session_id: job.sessionId,
        status: job.status,
        task_preview: preview(job.task, 120),
        started_at: new Date(job.startedAt).toISOString(),
        elapsed_ms: (job.finishedAt || this.now()) - job.startedAt
      }))
    return { jobs }
  }

  async reply(args = {}) {
    const sessionId = String(args.session_id || '').trim()
    if (!sessionId) throw new Error('缺少 session_id')
    const job = this.jobs.get(sessionId)
    if (!job) throw new Error('没有该会话的运行任务；请先用 artificer_run_task 发起任务')
    if (job.status !== 'needs_input' || !job.pending) {
      throw new Error(`会话当前不等待输入（status=${job.status}）`)
    }

    const pending = job.pending
    const body = { sessionId }
    if (pending.kind === 'plan') {
      if (typeof args.approved !== 'boolean') {
        throw new Error('该请求是计划审批，必须提供 approved: true/false')
      }
      if (!pending.plan_id) throw new Error('计划审批缺少 plan_id，请到 Artificer 界面处理')
      const result = await this.upstream.request(
        args.approved ? '/api/chat/approve-plan' : '/api/chat/reject-plan',
        { method: 'POST', body: { planId: pending.plan_id }, timeoutMs: 15000 }
      )
      if (result?.success === false) throw new Error(result.message || '计划审批失败')
      job.pending = null
      if (!TERMINAL.has(job.status)) job.status = 'running'
      const waitSeconds = clamp(args.wait_seconds, 0, 300, 60)
      await this._wait(job, waitSeconds * 1000)
      return this._summary(job)
    }
    if (pending.kind === 'confirmation') {
      if (typeof args.approved !== 'boolean') {
        throw new Error('该请求是操作确认，必须提供 approved: true/false')
      }
      body.approved = args.approved
      body.remember = args.remember === true
      if (args.scope) body.scope = String(args.scope)
    } else {
      if (args.answer === undefined || args.answer === null) {
        throw new Error('该请求是提问，必须提供 answer')
      }
      body.answer = typeof args.answer === 'string' ? args.answer : JSON.stringify(args.answer)
    }

    const result = await this.upstream.request('/api/chat/answer', {
      method: 'POST',
      body,
      timeoutMs: 15000
    })
    if (result?.success === false) throw new Error(result.message || '提交回答失败')

    job.pending = null
    if (!TERMINAL.has(job.status)) job.status = 'running'
    const waitSeconds = clamp(args.wait_seconds, 0, 300, 60)
    await this._wait(job, waitSeconds * 1000)
    return this._summary(job)
  }

  async cancel(sessionId) {
    const id = String(sessionId || '').trim()
    if (!id) throw new Error('缺少 session_id')
    const job = this.jobs.get(id)
    let aborted = false
    try {
      const result = await this.upstream.request('/api/chat/abort', {
        method: 'POST',
        body: { sessionId: id },
        timeoutMs: 10000
      })
      aborted = result?.aborted === true
    } catch (error) {
      if (!job) throw error
    }
    if (job && !TERMINAL.has(job.status)) {
      try { job.abortController?.abort() } catch {}
      this._finish(job, 'aborted', '任务已被调用方取消')
      aborted = true
    }
    return { session_id: id, aborted }
  }

  dispose() {
    for (const job of this.jobs.values()) {
      try { job.abortController?.abort() } catch {}
    }
    this.jobs.clear()
  }
}
