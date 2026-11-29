/**
 * 对外暴露的 MCP 工具定义。
 *
 * 工具只做参数校验和宿主 API 调用，实际 Agent 行为由 Artificer 自身的
 * 智能体、技能与安全策略决定，插件不复制也不绕过这套机制。
 */
import { isAbsolute } from 'node:path'
import { stat } from 'node:fs/promises'

const MAX_MESSAGE_CHARS = 6000
const MAX_LIST_ITEMS = 100

function textPreview(value, max = 200) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function truncateMessageContent(message) {
  const content = typeof message?.content === 'string'
    ? message.content
    : JSON.stringify(message?.content ?? '')
  return {
    role: message?.role || 'unknown',
    content: content.length > MAX_MESSAGE_CHARS
      ? `${content.slice(0, MAX_MESSAGE_CHARS)}…[已截断]`
      : content,
    timestamp: message?.timestamp || null,
    semantic_type: message?.semantic_type || null
  }
}

/**
 * 校验工作区文件夹：必须是已存在的绝对目录。
 * 只检查调用方能观察到的文件系统状态，不创建目录；重复路径交给宿主判断。
 */
async function normalizeWorkspaceFolders(folders) {
  if (!Array.isArray(folders) || folders.length === 0) {
    throw new Error('folders 必须是非空数组，至少包含一个已存在的文件夹绝对路径')
  }
  const normalized = []
  for (const item of folders) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('文件夹路径必须是非空字符串')
    }
    const folderPath = item.trim()
    if (!isAbsolute(folderPath)) {
      throw new Error(`文件夹路径必须是绝对路径：${folderPath}`)
    }
    let info
    try {
      info = await stat(folderPath)
    } catch {
      throw new Error(`文件夹不存在或无法访问：${folderPath}`)
    }
    if (!info.isDirectory()) {
      throw new Error(`路径不是文件夹：${folderPath}`)
    }
    normalized.push(folderPath)
  }
  return normalized
}

export function buildAgentTools({ upstream, runner }) {
  const tools = [
    {
      name: 'artificer_run_task',
      description:
        '把任务交给本机 Artificer Agent 执行。Agent 拥有该实例已授权的工具（读写文件、执行命令、联网等），并会按配置写入指定工作区。默认等待一段时间：任务完成则直接返回结果；仍在运行则返回 status=running 与 session_id，可继续用 artificer_get_task 轮询。如果返回 needs_input，用 artificer_reply 回答。',
      inputSchema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: '完整的任务描述，包含目标、约束和验收标准'
          },
          session_id: {
            type: 'string',
            description: '继续已有会话；省略时新建会话。传入后可保持多轮上下文'
          },
          agent_id: {
            type: 'string',
            description: '使用指定智能体；省略时使用默认智能体。可先调用 artificer_list_agents'
          },
          model: {
            type: 'string',
            description: '覆盖本次会话使用的模型；省略时使用智能体默认模型'
          },
          workspace_path: {
            type: 'string',
            description: '新建会话时绑定的工作目录绝对路径；省略时使用默认工作区'
          },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: 300,
            description: '本次调用最多等待多少秒（默认 60）。超时不会中断任务，只返回运行中状态'
          }
        },
        required: ['task'],
        additionalProperties: false
      },
      async handler(args) {
        return runner.run(args)
      }
    },
    {
      name: 'artificer_get_task',
      description:
        '查询某个 Artificer 任务的当前状态与输出。返回 status、text（已生成的最终回复）、tool_calls、pending（待回答的问题/确认/计划）等。插件重载后仍可通过宿主会话状态与最近消息给出兜底结果。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '任务对应的会话 ID' }
        },
        required: ['session_id'],
        additionalProperties: false
      },
      async handler(args) {
        return runner.get(args.session_id)
      }
    },
    {
      name: 'artificer_reply',
      description:
        '回答 Artificer 任务中挂起的交互：问题回答用 answer；操作确认或计划审批用 approved=true/false。提交后会继续等待任务推进。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '等待交互的会话 ID' },
          answer: { type: 'string', description: '对 ask_user 问题的回答' },
          approved: { type: 'boolean', description: '对操作确认或计划审批的批准结果' },
          remember: { type: 'boolean', description: '是否记住本次操作授权（仅操作确认有效）' },
          scope: { type: 'string', description: '授权范围，例如 once / session / workspace（按宿主返回的 grant_scopes 选择）' },
          wait_seconds: { type: 'integer', minimum: 0, maximum: 300, description: '提交后继续等待多少秒（默认 60）' }
        },
        required: ['session_id'],
        additionalProperties: false
      },
      async handler(args) {
        return runner.reply(args)
      }
    },
    {
      name: 'artificer_cancel_task',
      description: '取消某个会话正在执行的 Artificer 任务。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '要取消的会话 ID' }
        },
        required: ['session_id'],
        additionalProperties: false
      },
      async handler(args) {
        return runner.cancel(args.session_id)
      }
    },
    {
      name: 'artificer_list_tasks',
      description: '列出本插件当前跟踪的最近任务及其状态。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回数量，默认 10' }
        },
        additionalProperties: false
      },
      async handler(args) {
        return runner.list(args.limit)
      }
    },
    {
      name: 'artificer_list_agents',
      description: '列出本机 Artificer 可用的智能体，返回 id、名称、简介与默认模型；把 id 传给 artificer_run_task 的 agent_id 可选择智能体。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选的关键词过滤' }
        },
        additionalProperties: false
      },
      async handler(args) {
        const query = String(args.query || '').trim()
        const data = await upstream.request(
          `/api/agents${query ? `?query=${encodeURIComponent(query)}` : ''}`,
          { timeoutMs: 15000 }
        )
        const agents = (data?.agents || []).slice(0, MAX_LIST_ITEMS).map((agent) => ({
          id: agent.id,
          name: agent.name,
          description: agent.description || '',
          model: agent.defaults?.model || agent.model || null,
          source: agent.source || null
        }))
        return { total: data?.total ?? agents.length, agents }
      }
    },
    {
      name: 'artificer_list_sessions',
      description: '列出本机 Artificer 最近的会话，便于找到可继续的 session_id。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回数量，默认 10' }
        },
        additionalProperties: false
      },
      async handler(args) {
        const limit = Math.min(50, Math.max(1, Number(args.limit) || 10))
        const data = await upstream.request(`/api/sessions?limit=${limit}&status=active`, {
          timeoutMs: 15000
        })
        const sessions = (data?.sessions || []).slice(0, limit).map((session) => ({
          session_id: session.id,
          title: session.title,
          message_count: session.messageCount,
          workspace_id: session.workspaceId || null,
          modified_at: session.modifiedAt || null
        }))
        return { total: data?.total ?? sessions.length, sessions }
      }
    },
    {
      name: 'artificer_get_session',
      description: '读取某个 Artificer 会话最近的消息记录，用于查看完整输出或恢复上下文。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '会话 ID' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回最近多少条消息，默认 20' }
        },
        required: ['session_id'],
        additionalProperties: false
      },
      async handler(args) {
        const sessionId = String(args.session_id || '').trim()
        if (!sessionId) throw new Error('缺少 session_id')
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 20))
        const data = await upstream.request(
          `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`,
          { timeoutMs: 20000 }
        )
        return {
          session_id: sessionId,
          total: data?.total ?? null,
          has_more: data?.hasMore === true,
          messages: (data?.messages || []).map(truncateMessageContent)
        }
      }
    },
    {
      name: 'artificer_capabilities',
      description: '查看本机 Artificer 当前启用的工具与知识库（技能）清单，帮助决定是否值得把任务外包给本机 Agent。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 200, description: '每类最多返回多少条，默认 80' }
        },
        additionalProperties: false
      },
      async handler(args) {
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 80))
        const [toolData, skillData] = await Promise.all([
          upstream.request('/api/tools', { timeoutMs: 15000 }),
          upstream.request('/api/skills', { timeoutMs: 15000 })
        ])
        const tools = (toolData?.tools || []).slice(0, limit).map((tool) => ({
          id: tool.id,
          name: tool.name || tool.id,
          description: textPreview(tool.description)
        }))
        const skills = (skillData?.skills || [])
          .filter((skill) => skill.enabled !== false)
          .slice(0, limit)
          .map((skill) => ({
            id: skill.id,
            name: skill.name || skill.id,
            description: textPreview(skill.description)
          }))
        return {
          tools_total: toolData?.total ?? tools.length,
          skills_total: skillData?.total ?? skills.length,
          tools,
          skills
        }
      }
    },
    {
      name: 'artificer_create_workspace',
      description:
        '在本机 Artificer 中创建一个持久化工作区，创建后可在工作区列表中看到。需要非空名称、一个或多个已存在的绝对文件夹路径，可选描述。只登记文件夹，不会创建或修改任何物理目录；重复路径等业务校验由宿主完成，失败时返回宿主错误。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '工作区名称，不能为空' },
          folders: {
            type: 'array',
            minItems: 1,
            items: { type: 'string' },
            description: '一个或多个已存在的绝对文件夹路径'
          },
          description: { type: 'string', description: '可选的工作区描述' }
        },
        required: ['name', 'folders'],
        additionalProperties: false
      },
      async handler(args) {
        const name = typeof args.name === 'string' ? args.name.trim() : ''
        if (!name) throw new Error('工作区名称不能为空')
        const folders = await normalizeWorkspaceFolders(args.folders)
        let description = null
        if (args.description !== undefined && args.description !== null) {
          if (typeof args.description !== 'string') throw new Error('description 必须是字符串')
          description = args.description
        }
        return upstream.request('/api/workspaces', {
          method: 'POST',
          body: { name, folders, description },
          timeoutMs: 15000
        })
      }
    }
  ]

  const byName = new Map(tools.map((tool) => [tool.name, tool]))

  return {
    tools,
    listTools() {
      return tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
      }))
    },
    async callTool(name, args) {
      const tool = byName.get(name)
      if (!tool) throw new Error(`未知工具: ${name}`)
      return tool.handler(args || {})
    }
  }
}
