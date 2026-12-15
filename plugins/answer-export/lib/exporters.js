const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g
const USER_SEMANTIC_TYPES = new Set(['user_intent', 'user', 'user_message', 'message'])

function pad(value) {
  return String(value).padStart(2, '0')
}

export function formatTimestamp(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date)
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`
}

export function formatFileStamp(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date)
  return `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}-${pad(value.getHours())}${pad(value.getMinutes())}`
}

export function sanitizeFileName(input, fallback = '对话导出') {
  let name = String(input ?? '').replace(INVALID_FILENAME_CHARS, ' ').replace(/\s+/g, ' ').trim()
  name = name.replace(/^\.+/, '').replace(/\.+$/, '').trim()
  if (!name) name = fallback
  return name.slice(0, 80)
}

export function buildFileName(base, type = 'markdown', date = new Date()) {
  const safe = sanitizeFileName(base)
  const stem = safe.replace(/\.(md|markdown|docx?)$/i, '').trim() || '对话导出'
  const stamp = formatFileStamp(date)
  if (type === 'word') return `${stem}-${stamp}.docx`
  if (type === 'prd') return `${stem}-PRD-${stamp}.md`
  return `${stem}-${stamp}.md`
}

export function normalizeMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  const result = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const role = raw.role
    const content = String(raw.content ?? '').replace(/\r\n/g, '\n').trim()
    if (!content) continue
    const semantic = raw.semantic_type ?? raw.semanticType ?? ''
    if (role === 'user') {
      if (semantic && !USER_SEMANTIC_TYPES.has(semantic)) continue
      result.push({ role: 'user', content, timestamp: Number(raw.timestamp) || 0 })
    } else if (role === 'assistant') {
      if (semantic) {
        if (semantic !== 'ai_response') continue
      } else if (/^(执行工具|工具执行结果|准备执行)/.test(content)) {
        continue
      }
      result.push({ role: 'assistant', content, timestamp: Number(raw.timestamp) || 0 })
    }
  }
  return result
}

export function pickMessages(messages, scope = 'last') {
  const normalized = normalizeMessages(messages)
  if (scope === 'all') return normalized
  for (let index = normalized.length - 1; index >= 0; index -= 1) {
    if (normalized[index].role === 'assistant') return [normalized[index]]
  }
  return []
}

export function deriveTitle(messages) {
  const normalized = normalizeMessages(messages)
  const firstUser = normalized.find(message => message.role === 'user')
  const source = firstUser?.content || normalized[0]?.content || ''
  const line = source
    .split('\n')
    .map(item => item.replace(/^\s*#{1,6}\s*/, '').replace(/[*_`>]/g, '').trim())
    .find(Boolean) || ''
  const title = line.replace(/\s+/g, ' ').slice(0, 40).trim()
  return title || '对话导出'
}

function buildMetaLines(sessionId, exportedAt) {
  const lines = [`> 导出时间：${formatTimestamp(exportedAt)}`]
  if (sessionId) lines.push(`> 来源会话：\`${sessionId}\``)
  return lines.join('  \n')
}

export function buildMarkdownDocument({ messages, title = '对话导出', sessionId = null, exportedAt = new Date(), scope = 'last' } = {}) {
  const normalized = normalizeMessages(messages)
  if (!normalized.length) throw new Error('没有可导出的对话内容')
  const safeTitle = String(title || '对话导出').replace(/\s+/g, ' ').trim() || '对话导出'
  const meta = buildMetaLines(sessionId, exportedAt)
  if (scope !== 'all' && normalized.length === 1) {
    return `# ${safeTitle}\n\n${meta}\n\n---\n\n${normalized[0].content}\n`
  }
  const parts = [`# ${safeTitle}\n\n${meta}\n`]
  for (const message of normalized) {
    const label = message.role === 'user' ? '用户' : '助手'
    parts.push(`\n---\n\n## ${label}\n\n${message.content}\n`)
  }
  return parts.join('')
}

function escapeTableCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

const PRD_SECTIONS = [
  { key: 'background', title: '背景与目标', keywords: ['背景', '目标', '概述', '问题', '现状', '目的', '动机', 'background', 'goal', 'overview'] },
  { key: 'users', title: '用户与场景', keywords: ['用户', '场景', '角色', '画像', '故事', 'persona', 'user', 'scenario'] },
  { key: 'scope', title: '需求范围', keywords: ['范围', '边界', '非目标', '不包含', 'scope'] },
  { key: 'functional', title: '功能需求', keywords: ['功能', '需求', '特性', '流程', '方案', '设计', '接口', '交互', 'feature', 'requirement'] },
  { key: 'nonfunctional', title: '非功能需求', keywords: ['非功能', '性能', '安全', '兼容', '可用性', '可靠性', 'non-functional', 'performance'] },
  { key: 'acceptance', title: '验收标准', keywords: ['验收', '测试', '标准', '完成定义', 'acceptance'] },
  { key: 'risks', title: '风险与依赖', keywords: ['风险', '依赖', '约束', '假设', 'risk', 'dependency'] },
  { key: 'milestones', title: '里程碑与排期', keywords: ['里程碑', '排期', '计划', '进度', '时间线', 'milestone', 'timeline'] },
  { key: 'other', title: '其他内容', keywords: [] }
]

function splitMarkdownSections(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n')
  const intro = []
  const sections = []
  let current = null
  let inFence = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) inFence = !inFence
    const heading = !inFence ? trimmed.match(/^(#{1,6})\s+(.*)$/) : null
    if (heading && heading[1].length <= 2) {
      if (heading[1].length === 1) {
        current = null
        continue
      }
      current = { title: heading[2].trim(), lines: [] }
      sections.push(current)
    } else if (current) {
      current.lines.push(line)
    } else {
      intro.push(line)
    }
  }
  return {
    intro: intro.join('\n').trim(),
    sections: sections
      .map(section => ({ title: section.title, content: section.lines.join('\n').trim() }))
      .filter(section => section.content)
  }
}

function findSectionKey(title) {
  const lower = String(title || '').toLowerCase()
  for (const section of PRD_SECTIONS) {
    if (!section.keywords.length) continue
    if (section.keywords.some(keyword => lower.includes(keyword.toLowerCase()))) return section.key
  }
  return 'other'
}

export function buildPrdDocument({ messages, allMessages, title = '对话导出', sessionId = null, exportedAt = new Date(), scope = 'last' } = {}) {
  const normalized = normalizeMessages(messages)
  if (!normalized.length) throw new Error('没有可导出的对话内容')
  const safeTitle = String(title || '对话导出').replace(/\s+/g, ' ').trim() || '对话导出'
  const conversation = normalizeMessages(Array.isArray(allMessages) && allMessages.length ? allMessages : messages)
  const lastAnswer = [...normalized].reverse().find(message => message.role === 'assistant')
  const source = scope === 'all' ? (lastAnswer?.content || normalized.map(message => message.content).join('\n\n')) : normalized[0].content
  const { intro, sections } = splitMarkdownSections(source)
  const buckets = new Map()
  const push = (key, item) => {
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(item)
  }
  if (!sections.length) {
    push('functional', { title: '需求说明', content: source })
  } else {
    if (intro) push('background', { title: '概述', content: intro })
    for (const section of sections) push(findSectionKey(section.title), section)
  }
  const infoRows = [
    ['文档名称', safeTitle],
    ['来源会话', sessionId ? `\`${sessionId}\`` : '未记录'],
    ['导出时间', formatTimestamp(exportedAt)],
    ['导出范围', scope === 'all' ? '整个对话' : '最后一条回答']
  ]
  const infoTable = [
    '| 项目 | 内容 |',
    '| --- | --- |',
    ...infoRows.map(([key, value]) => `| ${key} | ${escapeTableCell(value)} |`)
  ].join('\n')
  const parts = [`# ${safeTitle}\n\n> 产品需求文档（PRD）\n\n${infoTable}\n`]
  let index = 1
  for (const section of PRD_SECTIONS) {
    const items = buckets.get(section.key)
    if (!items?.length) continue
    parts.push(`\n## ${index}. ${section.title}\n`)
    index += 1
    for (const item of items) {
      const needSubheading = item.title && item.title !== section.title && item.title !== '需求说明'
      if (needSubheading) parts.push(`\n### ${item.title}\n\n${item.content}\n`)
      else parts.push(`\n${item.content}\n`)
    }
  }
  if (scope === 'all' && conversation.length > 1) {
    parts.push('\n## 附录：完整对话记录\n')
    for (const message of conversation) {
      const label = message.role === 'user' ? '用户' : '助手'
      parts.push(`\n### ${label}\n\n${message.content}\n`)
    }
  }
  return `${parts.join('')}\n`
}
