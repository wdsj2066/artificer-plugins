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
      <span v-else-if="loading">
        <template v-if="indexing">正在建立索引… {{ indexDone }}/{{ indexTotal }}</template>
        <template v-else>正在搜索…</template>
      </span>
      <span v-else-if="query.trim()">找到 {{ results.length }} 条命中</span>
      <span v-else>输入关键词搜索全部历史会话</span>
    </div>

    <div ref="listRef" class="ss-list">
      <!-- 空查询展示最近会话 -->
      <template v-if="!query.trim()">
        <div v-if="recent.length" class="ss-section-title">最近会话</div>
        <button
          v-for="(item, index) in recent"
          :key="item.sessionId"
          type="button"
          class="ss-item"
          :class="{ active: index === activeIndex }"
          @mouseenter="activeIndex = index"
          @click="openSession(item.sessionId)"
        >
          <div class="ss-item-head">
            <span class="ss-item-title">{{ item.sessionTitle }}</span>
            <span v-if="item.lastTs" class="ss-item-time">{{ formatTime(item.lastTs) }}</span>
          </div>
          <div class="ss-item-sub">
            <span v-if="item.messageCount != null" class="ss-item-count">{{ item.messageCount }} 条消息</span>
          </div>
        </button>
        <div v-if="!recent.length && !loading && !recentError" class="ss-hint">
          <p>搜索范围为本机全部历史会话的消息正文与标题。</p>
          <p>↑ ↓ 选择 · Enter 打开会话 · Esc 关闭</p>
        </div>
      </template>

      <!-- 查询结果 -->
      <template v-else>
        <button
          v-for="(item, index) in results"
          :key="item.key"
          type="button"
          class="ss-item"
          :class="{ active: index === activeIndex }"
          @mouseenter="activeIndex = index"
          @click="openSession(item.sessionId)"
        >
          <div class="ss-item-head">
            <span class="ss-item-title">
              <span class="ss-role" :class="`ss-role-${item.role}`">{{ roleLabel(item.role) }}</span>
              {{ item.sessionTitle }}
            </span>
            <span v-if="item.timestamp" class="ss-item-time">{{ formatTime(item.timestamp) }}</span>
          </div>
          <div v-if="item.snippet" class="ss-item-snippet" v-html="item.snippet"></div>
        </button>
        <div v-if="!loading && !error && results.length === 0" class="ss-empty">没有找到匹配的会话</div>
      </template>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  autoFocus: { type: Boolean, default: false },
  closable: { type: Boolean, default: false }
})
const emit = defineEmits(['close'])

const API = '/api/plugins/session-search'
const DEBOUNCE_MS = 220

const query = ref('')
const results = ref([])
const recent = ref([])
const recentError = ref('')
const activeIndex = ref(0)
const loading = ref(false)
const error = ref('')
const status = ref(null)
const inputRef = ref(null)
const listRef = ref(null)

let searchTimer = null
let statusTimer = null
let searchToken = 0

const indexing = computed(() => Boolean(status.value?.indexing))
const indexDone = computed(() => Number(status.value?.progress?.done || 0))
const indexTotal = computed(() => Number(status.value?.progress?.total || 0))

const items = computed(() => (query.value.trim() ? results.value : recent.value))

function focus() {
  inputRef.value?.focus()
}

defineExpose({ focus })

async function fetchJson(url, options) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, ...options })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json || json.success === false) {
    throw new Error(json?.error || `请求失败 (${res.status})`)
  }
  return json
}

function stopStatusPolling() {
  if (statusTimer) {
    clearInterval(statusTimer)
    statusTimer = null
  }
}

function startStatusPolling() {
  stopStatusPolling()
  const tick = async () => {
    try {
      const json = await fetchJson(`${API}/status`)
      status.value = json.data || null
    } catch {
      // 忽略状态轮询失败
    }
  }
  tick()
  statusTimer = setInterval(tick, 500)
}

async function loadRecent() {
  recentError.value = ''
  try {
    const json = await fetchJson(`${API}/recent?limit=10`)
    const list = Array.isArray(json.data) ? json.data : []
    recent.value = list.map((item) => ({
      sessionId: String(item.sessionId),
      sessionTitle: item.sessionTitle || String(item.sessionId).slice(0, 24),
      messageCount: item.messageCount,
      lastTs: Number(item.lastTs) || 0
    }))
    activeIndex.value = 0
  } catch (e) {
    recentError.value = '最近会话读取失败'
  }
}

function normalizeResults(payload) {
  const list = Array.isArray(payload?.results) ? payload.results : []
  return list.map((item, index) => ({
    key: `${item.sessionId}:${item.msgId ?? index}:${index}`,
    sessionId: String(item.sessionId),
    sessionTitle: item.sessionTitle || String(item.sessionId).slice(0, 24),
    role: item.role || 'assistant',
    semanticType: item.semanticType || '',
    timestamp: Number(item.timestamp) || 0,
    snippet: typeof item.snippet === 'string' ? item.snippet : ''
  }))
}

async function runSearch() {
  const rawQuery = query.value.trim()
  const token = ++searchToken
  error.value = ''

  if (!rawQuery) {
    results.value = []
    loading.value = false
    status.value = null
    stopStatusPolling()
    return
  }

  loading.value = true
  results.value = []
  activeIndex.value = 0
  startStatusPolling()

  try {
    const json = await fetchJson(`${API}/search?q=${encodeURIComponent(rawQuery)}&limit=50`)
    if (token !== searchToken) return
    const data = json.data || {}
    results.value = normalizeResults(data)
    if (data.status) status.value = data.status
    activeIndex.value = 0
  } catch (e) {
    if (token !== searchToken) return
    error.value = e?.message || '搜索失败，请稍后重试'
  } finally {
    if (token === searchToken) {
      loading.value = false
      stopStatusPolling()
    }
  }
}

watch(query, () => {
  activeIndex.value = 0
  if (searchTimer) clearTimeout(searchTimer)
  if (!query.value.trim()) {
    searchToken++
    results.value = []
    loading.value = false
    error.value = ''
    status.value = null
    stopStatusPolling()
    return
  }
  searchTimer = setTimeout(() => {
    searchTimer = null
    runSearch()
  }, DEBOUNCE_MS)
})

function roleLabel(role) {
  if (role === 'user') return '用户'
  if (role === 'assistant') return '助手'
  return '消息'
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

function scrollActiveIntoView() {
  const list = listRef.value
  if (!list) return
  const el = list.children[activeIndex.value]
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'nearest' })
  }
}

function onKeydown(event) {
  const total = items.value.length
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    if (total) {
      activeIndex.value = (activeIndex.value + 1) % total
      scrollActiveIntoView()
    }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    if (total) {
      activeIndex.value = (activeIndex.value - 1 + total) % total
      scrollActiveIntoView()
    }
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const item = items.value[activeIndex.value]
    if (item) openSession(item.sessionId)
  } else if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}

function openSession(sessionId) {
  try {
    const api = typeof window !== 'undefined' ? window.artificer : null
    if (api && typeof api.openSession === 'function') {
      api.openSession(String(sessionId))
    }
  } catch (e) {
    // 忽略宿主接口异常
  }
  emit('close')
}

onMounted(() => {
  if (props.autoFocus) inputRef.value?.focus()
  loadRecent()
})

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer)
  stopStatusPolling()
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

.ss-section-title {
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary, #6b7280);
  letter-spacing: 0.3px;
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

.ss-role {
  display: inline-block;
  margin-right: 6px;
  padding: 1px 6px;
  border-radius: var(--radius-sm, 6px);
  font-size: 11px;
  font-weight: 500;
  vertical-align: 1px;
}

.ss-role-user {
  background: rgba(37, 99, 235, 0.12);
  color: var(--primary-color, #2563eb);
}

.ss-role-assistant {
  background: rgba(16, 185, 129, 0.14);
  color: var(--success-color, #059669);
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
