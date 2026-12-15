import { describe, expect, it } from 'vitest'
import {
  buildFileName,
  buildMarkdownDocument,
  buildPrdDocument,
  deriveTitle,
  normalizeMessages,
  pickMessages,
  sanitizeFileName
} from '../plugins/answer-export/lib/exporters.js'
import { buildDocx, createZip, markdownToWordXml } from '../plugins/answer-export/lib/docx.js'

const sampleMessages = [
  { role: 'user', semantic_type: 'user_intent', content: '帮我设计一个导出功能' },
  { role: 'assistant', semantic_type: 'ai_response', content: '我先看一下项目结构' },
  { role: 'assistant', semantic_type: 'execution_result', content: '执行工具 `readFile` 成功' },
  { role: 'system', semantic_type: 'stage', content: '准备执行 1 个工具...' },
  { role: 'assistant', semantic_type: 'ai_response', content: '## 背景与目标\n\n提升导出体验。\n\n## 功能需求\n\n- 支持 Markdown\n- 支持 Word\n\n## 验收标准\n\n1. 能导出文件' }
]

function parseZipNames(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const names = []
  let offset = 0
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true)
    const size = view.getUint32(offset + 18, true)
    const nameLength = view.getUint16(offset + 26, true)
    const extraLength = view.getUint16(offset + 28, true)
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength))
    names.push({ name, method, size })
    offset += 30 + nameLength + extraLength + size
  }
  return names
}

describe('答案导出：消息筛选', () => {
  it('只保留用户提问和 AI 回答，跳过工具执行与系统阶段', () => {
    const normalized = normalizeMessages(sampleMessages)
    expect(normalized).toHaveLength(3)
    expect(normalized.map(item => item.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(normalized[1].content).toBe('我先看一下项目结构')
  })

  it('最后一条回答范围返回最后一个非空 AI 回答', () => {
    const picked = pickMessages(sampleMessages, 'last')
    expect(picked).toHaveLength(1)
    expect(picked[0].content).toContain('## 背景与目标')
    expect(pickMessages(sampleMessages, 'all')).toHaveLength(3)
  })

  it('从首条用户消息提取标题', () => {
    expect(deriveTitle(sampleMessages)).toBe('帮我设计一个导出功能')
    expect(deriveTitle([])).toBe('对话导出')
  })
})

describe('答案导出：Markdown 与 PRD', () => {
  it('生成带元信息的单条回答 Markdown', () => {
    const content = buildMarkdownDocument({
      messages: pickMessages(sampleMessages, 'last'),
      title: '导出功能',
      sessionId: 'session-1',
      exportedAt: new Date(2026, 11, 15, 10, 30, 0),
      scope: 'last'
    })
    expect(content).toContain('# 导出功能')
    expect(content).toContain('2026-12-15 10:30:00')
    expect(content).toContain('`session-1`')
    expect(content).toContain('## 背景与目标')
  })

  it('生成包含完整对话的 Markdown', () => {
    const content = buildMarkdownDocument({
      messages: pickMessages(sampleMessages, 'all'),
      title: '导出功能',
      sessionId: 'session-1',
      exportedAt: new Date(2026, 11, 15, 10, 30, 0),
      scope: 'all'
    })
    expect(content).toContain('## 用户')
    expect(content).toContain('## 助手')
    expect(content).toContain('帮我设计一个导出功能')
  })

  it('按 PRD 章节归并回答内容，并附加完整对话记录', () => {
    const content = buildPrdDocument({
      messages: pickMessages(sampleMessages, 'all'),
      allMessages: sampleMessages,
      title: '导出功能',
      sessionId: 'session-1',
      exportedAt: new Date(2026, 11, 15, 10, 30, 0),
      scope: 'all'
    })
    expect(content).toContain('产品需求文档（PRD）')
    expect(content).toContain('| 文档名称 | 导出功能 |')
    expect(content).toContain('## 1. 背景与目标')
    expect(content).toContain('## 2. 功能需求')
    expect(content).toContain('## 3. 验收标准')
    expect(content).toContain('## 附录：完整对话记录')
    expect(content).toContain('### 用户')
  })

  it('清理非法文件名并追加扩展名', () => {
    expect(sanitizeFileName('a/b:c*?')).toBe('a b c')
    expect(buildFileName('需求 文档', 'markdown', new Date(2026, 11, 15, 10, 30, 0))).toBe('需求 文档-20261215-1030.md')
    expect(buildFileName('需求.docx', 'word', new Date(2026, 11, 15, 10, 30, 0))).toBe('需求-20261215-1030.docx')
    expect(buildFileName('需求', 'prd', new Date(2026, 11, 15, 10, 30, 0))).toBe('需求-PRD-20261215-1030.md')
  })
})

describe('答案导出：Word 文档', () => {
  it('把 Markdown 转换为 Word XML 段落，保留标题、列表、表格和代码块', () => {
    const xml = markdownToWordXml('# 标题\n\n正文 **加粗** 和 `code`\n\n- 列表项\n\n| 列一 | 列二 |\n| --- | --- |\n| A | B |\n\n```js\nconst a = 1\n```')
    expect(xml).toContain('w:val="Heading1"')
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('<w:tbl>')
    expect(xml).toContain('w:val="Code"')
    expect(xml).toContain('列表项')
  })

  it('生成可解析的 docx 压缩包并包含必要部件', () => {
    const bytes = buildDocx('# 标题\n\n正文内容', { title: '测试文档', createdAt: new Date(2026, 11, 15, 10, 30, 0) })
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(bytes[0]).toBe(0x50)
    expect(bytes[1]).toBe(0x4b)
    const entries = parseZipNames(bytes)
    expect(entries.map(entry => entry.name)).toEqual(expect.arrayContaining([
      '[Content_Types].xml',
      '_rels/.rels',
      'word/document.xml',
      'word/styles.xml',
      'word/_rels/document.xml.rels',
      'docProps/core.xml',
      'docProps/app.xml'
    ]))
    expect(entries.every(entry => entry.method === 0)).toBe(true)
  })

  it('ZIP 中央目录记录正确条目数量', () => {
    const bytes = createZip([{ name: 'a.txt', content: 'hello' }, { name: 'b.txt', content: 'world' }])
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const eocdOffset = bytes.length - 22
    expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50)
    expect(view.getUint16(eocdOffset + 10, true)).toBe(2)
  })
})
