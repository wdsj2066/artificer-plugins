<template>
  <div class="ss-panel">
    <div class="ss-search-row">
      <svg
        class="ss-search-icon"
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input
        ref="inputRef"
        v-model="query"
        class="ss-input"
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="搜索会话标题或消息内容…"
        @keydown="onKeydown"
      />
      <button v-if="closable" class="ss-esc" type="button" title="关闭 (Esc)" @click="emit('close')">Esc</button>
    </div>

    <div class="ss-meta">
      <span v-if="error" class="ss-error">{{ error }}</span>
      <span v-else-if="loading">正在扫描会话… {{ scanned }}/{{ total }}</span>
      <span v-else-if="query.trim()">找到 {{ results.length }} 个会话</span>
      <span v-else>输入关键词搜索全部会话的标题与消息正文</span>
    </div>

    <div ref="listRef" class="ss-list">
      <button
        v-for="(item, index) in results"
        :key="item.id"
        type="button"
        class="ss-item"
        :class="{ active: index === activeIndex }"
        @mouseenter="activeIndex = index"
        @click="openSession(item)"
      >
        <div class="ss-item-head">
          <span class="ss-item-title">{{ item.title }}</span>
          <span v-if="item.timeText" class="ss-item-time">{{ item.timeText }}</span>
        </div>
        <div v-if="item.snippetHtml" class="ss-item-snippet" v-html="item.snippetHtml"></div>
        <div class="ss-item-sub">
          <span v-if="item.titleMatched" class="ss-tag">标题匹配</span>
          <span v-if="item.countText" class="ss-item-count">{{ item.countText }}</span>
        </div>
      </button>

      <div v-if="error && results.length === 0" class="ss-empty">读取会话失败，请稍后重试</div>
      <div v-else-if="!loading && query.trim() && results.length === 0" class="ss-empty">没有找到匹配的会话</div>
      <div v-if="!query.trim()" class="ss-hint">
        <p>搜索范围为本机全部会话的标题与消息正文。</p>
        <p>↑ ↓ 选择 · Enter 打开会话 · Esc 关闭</p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  autoFocus: { type: Boolean, default: false },
  closable: { type: Boolean, default: false }
})
const emit = defineEmits(['close'])

const query = ref('')
const results = ref([])
const activeIndex = ref(0)
const loading = ref(false)
const scanned = ref(0)
const total = ref(0)
const error = ref('')
const inputRef = ref(null)
const listRef = ref(null)

const SESSION_CACHE_TTL = 15000
const CONCURRENCY = 4
const SNIPPET_BEFORE = 36
const SNIPPET_AFTER = 84

let searchTimer = null
let searchToken = 0
let sessionsCache = { at: 0, list: null }
const messageCache = new Map()

function focus() {
  inputRef.value?.focus()
}

defineExpose({ focus })

watch(query, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    runSearch()
  }, 220)
})

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`请求失败 (${res.status})`)
  return res.json()
}

function pickArray(json, keys) {
  if (Array.isArray(json)) return json
  if (!json || typeof json !== 'object') return []
  for (const key of keys) {
    if (Array.isArray(json[key])) return json[key]
  }
  if (json.data && typeof json.data === 'object') return pickArray(json.data, keys)
  return []
}

function toTimestamp(value) {
  if (value == null) return 0
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : 0
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = raw.id ?? raw.sessionId ?? raw.session_id
  if (!id) return null
  const countRaw = raw.messageCount ?? raw.message_count
  const count = countRaw == null ? null : Number(countRaw)
  return {
    id: String(id),
    title: String(raw.title || raw.name || '未命名会话'),
    updatedAt: toTimestamp(
      raw.updatedAt ?? raw.updated_at ?? raw.lastMessageAt ?? raw.createdAt ?? raw.created_at
    ),
    messageCount: Number.isFinite(count) ? count : null,
    messages: Array.isArray(raw.messages) ? raw.messages : null
  }
}

async function getSessions(force = false) {
  if (!force && sessionsCache.list && Date.now() - sessionsCache.at < SESSION_CACHE_TTL) {
    return sessionsCache.list
  }
  const json = await fetchJson('/api/sessions')
  const list = pickArray(json, ['sessions', 'items', 'list'])
    .map(normalizeSession)
    .filter(Boolean)
  sessionsCache = { at: Date.now(), list }
  return list
}

function contentToText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (!part || typeof part !== 'object') return ''
        if (typeof part.text === 'string') return part.text
        if (typeof part.content === 'string') return part.content
        if (Array.isArray(part.content)) return contentToText(part.content)
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (typeof content.content === 'string') return content.content
  }
  return ''
}

function messagesToText(messages) {
  const parts = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.role === 'system') continue
    const text = contentToText(msg.content) || (typeof msg.text === 'string' ? msg.text : '')
    if (text) parts.push(text)
  }
  return parts.join('\n')
}

async function getSessionText(session) {
  if (messageCache.has(session.id)) return messageCache.get(session.id)
  let messages = session.messages
  if (!messages) {
    const json = await fetchJson(`/api/sessions/${encodeURIComponent(session.id)}/messages`)
    messages = pickArray(json, ['messages', 'items'])
  }
  const text = messagesToText(messages)
  messageCache.set(session.id, text)
  return text
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '"': return '&quot;'
      default: return '&#39;'
    }
  })
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildSnippet(text, q, pos) {
  const start = Math.max(0, pos - SNIPPET_BEFORE)
  const end = Math.min(text.length, pos + q.length + SNIPPET_AFTER)
  const slice = text.slice(start, end).replace(/\s+/g, ' ').trim()
  const re = new RegExp(escapeRegExp(q), 'gi')
  let html = ''
  let last = 0
  let match
  while ((match = re.exec(slice))) {
    if (match[0].length === 0) {
      re.lastIndex++
      continue
    }
    html += escapeHtml(slice.slice(last, match.index))
    html += `<mark>${escapeHtml(match[0])}</mark>`
    last = match.index + match[0].length
  }
  html += escapeHtml(slice.slice(last))
  return (start > 0 ? '…' : '') + html + (end < text.length ? '…' : '')
}

function formatTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const now = new Date()
  const yearPrefix = d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}-`
  return `${yearPrefix}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function sortResults(items) {
  return items.sort((a, b) => {
    const sa = (a.titleMatched ? 2 : 0) + (a.contentMatched ? 1 : 0)
    const sb = (b.titleMatched ? 2 : 0) + (b.contentMatched ? 1 : 0)
    if (sb !== sa) return sb - sa
    return (b.updatedAt || 0) - (a.updatedAt || 0)
  })
}

async function runSearch() {
  const rawQuery = query.value.trim()
  const q = rawQuery.toLowerCase()
  const token = ++searchToken
  error.value = ''

  if (!q) {
    results.value = []
    loading.value = false
    scanned.value = 0
    total.value = 0
    return
  }

  loading.value = true
  scanned.value = 0
  total.value = 0
  results.value = []
  activeIndex.value = 0

  let sessions
  try {
    sessions = await getSessions()
  } catch (e) {
    if (token === searchToken) {
      loading.value = false
      error.value = '读取会话列表失败，请稍后重试'
    }
    return
  }
  if (token !== searchToken) return
  total.value = sessions.length

  const itemMap = new Map()

  function upsert(session, text) {
    const titleMatched = session.title.toLowerCase().includes(q)
    const contentPos = text ? text.toLowerCase().indexOf(q) : -1
    if (!titleMatched && contentPos === -1) return
    let item = itemMap.get(session.id)
    if (!item) {
      item = {
        id: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        messageCount: session.messageCount,
        titleMatched,
        contentMatched: contentPos !== -1,
        snippetHtml: contentPos !== -1 ? buildSnippet(text, q, contentPos) : '',
        timeText: formatTime(session.updatedAt),
        countText: session.messageCount != null ? `${session.messageCount} 条消息` : ''
      }
      itemMap.set(session.id, item)
    } else {
      if (titleMatched) item.titleMatched = true
      if (contentPos !== -1 && !item.snippetHtml) {
        item.contentMatched = true
        item.snippetHtml = buildSnippet(text, q, contentPos)
      }
    }
    results.value = sortResults([...itemMap.values()])
  }

  for (const session of sessions) upsert(session, '')

  let cursor = 0
  const workerCount = Math.min(CONCURRENCY, sessions.length)
  const workers = []
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (true) {
          if (token !== searchToken) return
          const index = cursor++
          if (index >= sessions.length) return
          const session = sessions[index]
          try {
            const text = await getSessionText(session)
            if (token !== searchToken) return
            upsert(session, text)
          } catch (e) {
            // 单个会话读取失败不影响整体搜索
          }
          scanned.value++
        }
      })()
    )
  }
  await Promise.all(workers)
  if (token !== searchToken) return
  loading.value = false
}

function scrollActiveIntoView() {
  const list = listRef.value
  if (!list) return
  const el = list.children[activeIndex.value]
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'nearest' })
  }
}

function onKeydown(event) {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    if (results.value.length) {
      activeIndex.value = (activeIndex.value + 1) % results.value.length
      scrollActiveIntoView()
    }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    if (results.value.length) {
      activeIndex.value = (activeIndex.value - 1 + results.value.length) % results.value.length
      scrollActiveIntoView()
    }
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const item = results.value[activeIndex.value]
    if (item) openSession(item)
  } else if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}

function openSession(item) {
  try {
    const api = typeof window !== 'undefined' ? window.artificer : null
    if (api && typeof api.openSession === 'function') {
      api.openSession(item.id)
    }
  } catch (e) {
    // 忽略宿主接口异常
  }
  emit('close')
}

onMounted(() => {
  if (props.autoFocus) inputRef.value?.focus()
})

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer)
  searchToken++
})
</script>

<style scoped>
.ss-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  color: var(--text-primary, #1f2328);
}

.ss-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-color, rgba(128, 128, 128, 0.2));
}

.ss-search-icon {
  flex: none;
  color: var(--text-secondary, #6b7280);
}

.ss-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  border: none;
  outline: none;
  background: transparent;
  color: inherit;
  font-size: 14px;
}

.ss-input::placeholder {
  color: var(--text-secondary, #6b7280);
}

.ss-esc {
  flex: none;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--border-color, rgba(128, 128, 128, 0.3));
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--text-secondary, #6b7280);
  font-size: 11px;
  cursor: pointer;
}

.ss-esc:hover {
  background: rgba(128, 128, 128, 0.14);
  color: var(--text-primary, #1f2328);
}

.ss-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  font-size: 12px;
  color: var(--text-secondary, #6b7280);
}

.ss-error {
  color: var(--error-color, #d03050);
}

.ss-list {
  flex: 1;
  min-height: 120px;
  overflow-y: auto;
  padding: 4px 8px 10px;
}

.ss-item {
  display: block;
  width: 100%;
  text-align: left;
  padding: 9px 10px;
  margin: 2px 0;
  border: none;
  border-radius: var(--radius-md, 8px);
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.ss-item:hover,
.ss-item.active {
  background: rgba(128, 128, 128, 0.14);
}

.ss-item-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.ss-item-title {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ss-item-time {
  flex: none;
  font-size: 11px;
  color: var(--text-secondary, #6b7280);
}

.ss-item-snippet {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary, #6b7280);
  word-break: break-word;
}

.ss-item-snippet :deep(mark) {
  background: rgba(255, 196, 0, 0.35);
  color: inherit;
  border-radius: 2px;
  padding: 0 1px;
}

.ss-item-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-secondary, #6b7280);
}

.ss-tag {
  padding: 1px 6px;
  border-radius: var(--radius-sm, 6px);
  background: rgba(37, 99, 235, 0.12);
  color: var(--primary-color, #2563eb);
}

.ss-empty,
.ss-hint {
  padding: 18px 12px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-secondary, #6b7280);
  text-align: center;
}

.ss-hint p {
  margin: 2px 0;
}
</style>
