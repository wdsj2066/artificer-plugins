<template>
  <n-config-provider abstract :theme="isDark ? darkTheme : lightTheme" :theme-overrides="themeOverrides">
    <div class="agent-mcp-view">
    <div class="view-inner">
      <header class="view-header">
        <div class="header-text">
          <h2>Agent MCP</h2>
          <p>把本机 Artificer Agent 暴露为标准 MCP 服务，让 Claude Code、Codex、Cursor 等外部 Agent 直接调用它的工具、技能与工作区能力。</p>
        </div>
        <div class="header-actions">
          <span class="status-pill" :class="running ? 'is-online' : 'is-offline'">
            <span class="status-dot" />
            {{ running ? '服务运行中' : '服务未运行' }}
          </span>
          <n-tooltip trigger="hover">
            <template #trigger>
              <n-button quaternary circle size="small" :loading="refreshing" aria-label="刷新状态" @click="loadStatus(true)">
                <template #icon><RefreshCw :size="15" /></template>
              </n-button>
            </template>
            刷新状态
          </n-tooltip>
          <n-popconfirm positive-text="重启" negative-text="取消" @positive-click="restart">
            <template #trigger>
              <n-button size="small" :loading="restarting">
                <template #icon><RotateCw :size="14" /></template>
                重启服务
              </n-button>
            </template>
            重新读取监听地址与端口配置，已连接的客户端需要重连
          </n-popconfirm>
        </div>
      </header>

      <div v-if="loading" class="state-block">
        <n-spin size="small" />
        <span>正在读取服务状态…</span>
      </div>

      <template v-else>
        <div v-if="error || status?.error" class="error-bar" role="alert">
          <ShieldAlert :size="15" class="error-icon" />
          <span class="error-text">{{ error || status?.error }}</span>
          <n-button size="tiny" quaternary @click="loadStatus(true)">重试</n-button>
        </div>

        <div v-if="portFallback" class="notice-bar">
          <Info :size="15" class="notice-icon" />
          <span>
            配置端口 {{ portFallback.requested }} 已被其他程序占用，已自动改用
            <strong>{{ portFallback.actual }}</strong>；请使用上方实际地址配置客户端。
          </span>
        </div>

        <div class="stat-strip">
          <div class="stat">
            <span class="stat-label">监听端口</span>
            <span class="stat-value">{{ status?.server?.port ?? '—' }}</span>
          </div>
          <div class="stat">
            <span class="stat-label">暴露工具</span>
            <span class="stat-value">{{ tools.length }}</span>
          </div>
          <div class="stat">
            <span class="stat-label">运行中任务</span>
            <span class="stat-value">{{ activeJobs.length }}</span>
          </div>
          <div class="stat">
            <span class="stat-label">工具授权</span>
            <span class="stat-value stat-text">{{ status?.approval?.autoApprove ? '自动执行' : '需确认' }}</span>
          </div>
        </div>

        <section class="panel">
          <div class="panel-head">
            <div class="panel-title">
              <Plug :size="15" />
              <h3>接入信息</h3>
            </div>
            <span class="panel-hint">仅本机可访问，令牌等同 Agent 控制权，请勿外传</span>
          </div>

          <div class="kv-row">
            <span class="kv-label">MCP 地址</span>
            <code class="kv-value">{{ endpoint || '—' }}</code>
            <n-button size="tiny" quaternary :disabled="!endpoint" @click="copy(endpoint, '地址已复制')">
              <template #icon><Copy :size="13" /></template>
            </n-button>
          </div>

          <div class="kv-row">
            <span class="kv-label">访问令牌</span>
            <code class="kv-value">{{ showToken ? token : maskToken(token) }}</code>
            <n-button size="tiny" quaternary @click="showToken = !showToken">
              {{ showToken ? '隐藏' : '显示' }}
            </n-button>
            <n-button size="tiny" quaternary :disabled="!token" @click="copy(token, '令牌已复制')">
              <template #icon><Copy :size="13" /></template>
            </n-button>
            <n-popconfirm positive-text="轮换" negative-text="取消" @positive-click="rotateToken">
              <template #trigger>
                <n-button size="tiny" quaternary>
                  <template #icon><KeyRound :size="13" /></template>
                  轮换
                </n-button>
              </template>
              轮换后所有已配置的 MCP 客户端都需要更新令牌
            </n-popconfirm>
          </div>

          <div class="kv-row">
            <span class="kv-label">本机 API</span>
            <code class="kv-value">{{ status?.upstream?.origin || '未获取' }}</code>
            <span class="source-tag" :class="`is-${upstreamSource}`">{{ sourceLabel }}</span>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div class="panel-title">
              <ShieldCheck :size="15" />
              <h3>标准 OAuth 认证</h3>
            </div>
            <span class="panel-hint">{{ oauth.enabled ? '已启用 · 静态令牌仍可用' : '已关闭' }}</span>
          </div>

          <div class="kv-row">
            <span class="kv-label">授权服务器</span>
            <code class="kv-value">{{ oauth.issuer || '—' }}</code>
            <n-button size="tiny" quaternary :disabled="!oauth.issuer" @click="copy(oauth.issuer, '授权服务器地址已复制')">
              <template #icon><Copy :size="13" /></template>
            </n-button>
          </div>

          <div class="kv-row">
            <span class="kv-label">资源元数据</span>
            <code class="kv-value">{{ oauth.metadataUrl || '—' }}</code>
            <n-button size="tiny" quaternary :disabled="!oauth.metadataUrl" @click="copy(oauth.metadataUrl, '元数据地址已复制')">
              <template #icon><Copy :size="13" /></template>
            </n-button>
          </div>

          <div class="kv-row">
            <span class="kv-label">已授权</span>
            <code class="kv-value">{{ oauth.clients ?? 0 }} 个客户端 · {{ oauth.activeTokens ?? 0 }} 个有效令牌</code>
            <n-popconfirm positive-text="断开" negative-text="取消" @positive-click="resetOAuth">
              <template #trigger>
                <n-button size="tiny" quaternary>
                  <template #icon><ShieldOff :size="13" /></template>
                  全部断开
                </n-button>
              </template>
              所有 OAuth 客户端需重新授权，静态令牌不受影响
            </n-popconfirm>
          </div>

          <div class="oauth-client-form">
            <div class="oauth-form-row">
              <n-input v-model:value="clientForm.clientName" class="oauth-input" size="small" placeholder="客户端名称" />
              <n-input v-model:value="clientForm.redirectUri" class="oauth-input" size="small" placeholder="重定向 URI（从客户端复制）" />
              <n-button size="small" type="primary" :loading="creatingClient" :disabled="!oauth.enabled" @click="createOAuthClient">创建</n-button>
            </div>
            <p class="oauth-hint">不支持动态注册的客户端：先粘贴其弹窗里的重定向 URI，创建后把客户端 ID 与密钥填回该客户端。</p>
          </div>

          <div v-if="createdClient" class="oauth-created">
            <div class="kv-row">
              <span class="kv-label">客户端 ID</span>
              <code class="kv-value">{{ createdClient.clientId }}</code>
              <n-button size="tiny" quaternary @click="copy(createdClient.clientId, '客户端 ID 已复制')">
                <template #icon><Copy :size="13" /></template>
              </n-button>
            </div>
            <div class="kv-row">
              <span class="kv-label">客户端密钥</span>
              <code class="kv-value">{{ createdClient.clientSecret }}</code>
              <n-button size="tiny" quaternary @click="copy(createdClient.clientSecret, '客户端密钥已复制')">
                <template #icon><Copy :size="13" /></template>
              </n-button>
            </div>
            <p class="oauth-hint">密钥只显示一次，请立即复制；丢失后删除客户端重建。</p>
          </div>

          <div v-if="(oauth.clientList || []).length" class="oauth-client-list">
            <div v-for="client in oauth.clientList" :key="client.clientId" class="oauth-client-item">
              <div class="oauth-client-main">
                <span class="oauth-client-name">{{ client.clientName }}</span>
                <code class="oauth-client-id">{{ client.clientId }}</code>
                <span class="oauth-client-redirect">{{ client.redirectUris.join(' · ') }}</span>
              </div>
              <n-popconfirm positive-text="删除" negative-text="取消" @positive-click="deleteOAuthClient(client.clientId)">
                <template #trigger>
                  <n-button size="tiny" quaternary>删除</n-button>
                </template>
                删除后该客户端的令牌立即失效
              </n-popconfirm>
            </div>
          </div>

          <p v-if="oauth.enabled" class="oauth-hint">
            OAuth 默认按请求的 Host 推导地址；通过反向代理或 HTTPS 隧道访问时，请在插件设置里填写 publicUrl，确保客户端访问的地址与之一致。
          </p>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div class="panel-title">
              <Terminal :size="15" />
              <h3>客户端配置</h3>
            </div>
            <span class="panel-hint">任选一种复制到对应客户端</span>
          </div>

          <div class="tab-row">
            <button
              v-for="tab in tabs"
              :key="tab.id"
              type="button"
              class="tab-button"
              :class="{ 'is-active': activeTab === tab.id }"
              @click="activeTab = tab.id"
            >
              {{ tab.label }}
            </button>
          </div>

          <div class="code-wrap">
            <pre class="code-block">{{ snippet }}</pre>
            <n-tooltip trigger="hover">
              <template #trigger>
                <n-button
                  class="code-copy-btn"
                  size="tiny"
                  quaternary
                  circle
                  :disabled="!snippet"
                  aria-label="复制命令"
                  @click="copy(snippet, '配置已复制')"
                >
                  <template #icon><Copy :size="13" /></template>
                </n-button>
              </template>
              复制命令
            </n-tooltip>
          </div>
          <div class="code-actions">
            <span class="code-note">{{ snippetNote }}</span>
            <n-button size="tiny" @click="copy(snippet, '配置已复制')">
              <template #icon><Copy :size="13" /></template>
              复制配置
            </n-button>
          </div>
        </section>

        <div class="two-column">
          <section class="panel">
            <div class="panel-head">
              <div class="panel-title">
                <Play :size="15" />
                <h3>已暴露工具</h3>
              </div>
            </div>
            <ul class="tool-list">
              <li v-for="tool in tools" :key="tool.name" class="tool-item">
                <code class="tool-name">{{ tool.name }}</code>
                <span class="tool-desc">{{ tool.description }}</span>
              </li>
            </ul>
          </section>

          <section class="panel">
            <div class="panel-head">
              <div class="panel-title">
                <Activity :size="15" />
                <h3>最近任务</h3>
              </div>
              <span class="panel-hint">每 5 秒刷新</span>
            </div>
            <ul v-if="jobs.length" class="job-list">
              <li v-for="job in jobs" :key="job.session_id" class="job-item">
                <div class="job-main">
                  <span class="job-status" :class="`is-${job.status}`">{{ statusLabel(job.status) }}</span>
                  <span class="job-task" :title="job.task_preview">{{ job.task_preview }}</span>
                </div>
                <div class="job-meta">
                  <code>{{ job.session_id }}</code>
                  <span>{{ formatElapsed(job.elapsed_ms) }}</span>
                </div>
              </li>
            </ul>
            <div v-else class="mini-empty">还没有通过 MCP 发起的任务</div>
          </section>
        </div>

        <p class="footnote">
          <ShieldAlert :size="13" />
          令牌拥有完整的 Agent 调用能力：外部 Agent 可在当前工作区读写文件、执行命令。默认仅监听 127.0.0.1，请勿把端口直接暴露到公网；需要远程访问时使用可信隧道并先轮换令牌。
        </p>
      </template>
    </div>

      <div class="toast-stack" aria-live="polite">
        <div v-for="item in toasts" :key="item.id" class="toast" :class="`is-${item.tone}`">
          <Check v-if="item.tone !== 'error'" :size="13" />
          <X v-else :size="13" />
          <span>{{ item.text }}</span>
        </div>
      </div>
    </div>
  </n-config-provider>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { NButton, NInput, NTooltip, NSpin, NPopconfirm, NConfigProvider, darkTheme, lightTheme } from 'naive-ui'
import {
  Plug,
  RefreshCw,
  Copy,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Play,
  Terminal,
  RotateCw,
  Check,
  X,
  Activity,
  Info
} from 'lucide-vue-next'

const API_BASE = '/api/plugins/agent-mcp'

const status = ref(null)
const loading = ref(true)
const refreshing = ref(false)
const restarting = ref(false)
const error = ref('')
const showToken = ref(false)
const activeTab = ref('claude-code')
const clientForm = ref({ clientName: '', redirectUri: '' })
const creatingClient = ref(false)
const createdClient = ref(null)
const toasts = ref([])
let toastSeed = 0
let toastTimer = null
let pollTimer = null
let disposed = false

const isDark = ref(document.documentElement.getAttribute('data-theme') === 'dark')
let themeObserver = null

// 插件自带的 naive-ui 与宿主 provider 不是同一实例，必须自己接管深色主题，
// 否则弹层、按钮、加载圈会在深色界面里仍然是浅色。
const themeOverrides = computed(() => ({
  common: {
    primaryColor: isDark.value ? '#79a7ff' : '#155bea',
    primaryColorHover: isDark.value ? '#a3c2ff' : '#3475f5',
    primaryColorPressed: isDark.value ? '#5b90f5' : '#104ac4',
    primaryColorSuppl: isDark.value ? '#79a7ff' : '#155bea',
    borderRadius: '8px',
    borderRadiusSmall: '8px',
    fontSize: '13px'
  },
  Button: { borderRadiusTiny: '6px', borderRadiusSmall: '8px' },
  Popconfirm: { fontSize: '12px' }
}))

const tabs = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'universal', label: '通用 stdio' }
]

const endpoint = computed(() => status.value?.endpoint || '')
const token = computed(() => status.value?.token || '')
const oauth = computed(() => status.value?.oauth || {})
const running = computed(() => Boolean(status.value?.running))
const tools = computed(() => status.value?.tools || [])
const jobs = computed(() => status.value?.jobs?.jobs || [])
const activeJobs = computed(() => jobs.value.filter((job) => job.status === 'running' || job.status === 'needs_input'))
const upstreamSource = computed(() => status.value?.upstream?.source || 'default')
const sourceLabel = computed(() => ({ auto: '自动获取', manual: '手动指定', env: '环境变量', default: '默认值' })[upstreamSource.value] || '自动获取')
const portFallback = computed(() => status.value?.portFallback || null)

const stdioCommand = computed(() => status.value?.stdio?.command || 'node')
const stdioArgs = computed(() => status.value?.stdio?.args || [])
const stdioEnv = computed(() => status.value?.stdio?.env || {})

const snippet = computed(() => {
  if (!endpoint.value || !token.value) return '正在读取服务配置…'
  if (activeTab.value === 'claude-code') {
    return `claude mcp add --transport http artificer ${endpoint.value} \\\n  --header "Authorization: Bearer ${token.value}"`
  }
  if (activeTab.value === 'codex') {
    return [
      '[mcp_servers.artificer]',
      `command = ${JSON.stringify(stdioCommand.value)}`,
      `args = ${JSON.stringify(stdioArgs.value)}`,
      `env = { ARTIFICER_MCP_URL = ${JSON.stringify(endpoint.value)}, ARTIFICER_MCP_TOKEN = ${JSON.stringify(token.value)} }`
    ].join('\n')
  }
  return JSON.stringify({
    mcpServers: {
      artificer: {
        command: stdioCommand.value,
        args: stdioArgs.value,
        env: stdioEnv.value
      }
    }
  }, null, 2)
})

const snippetNote = computed(() => {
  if (activeTab.value === 'claude-code') return '在终端执行；也可把同样的地址与请求头填到支持 Streamable HTTP 的客户端'
  if (activeTab.value === 'codex') return '写入 ~/.codex/config.toml（Windows: %USERPROFILE%\\.codex\\config.toml）'
  return '适用于 Claude Desktop、Cursor 等使用 mcpServers JSON 的客户端'
})

function notify(text, tone = 'success') {
  const id = ++toastSeed
  toasts.value = [...toasts.value.slice(-2), { id, text, tone }]
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toasts.value = toasts.value.filter((item) => item.id !== id)
  }, 2600)
}

function notifyError(text) {
  notify(text, 'error')
}

function maskToken(value) {
  if (!value) return '—'
  if (value.length <= 10) return '••••••••'
  return `${value.slice(0, 4)}••••••••${value.slice(-4)}`
}

function statusLabel(value) {
  return ({
    running: '运行中',
    needs_input: '待回复',
    completed: '已完成',
    error: '失败',
    aborted: '已取消',
    idle: '空闲'
  })[value] || value
}

function formatElapsed(milliseconds) {
  const value = Number(milliseconds)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1000) return '<1 秒'
  if (value < 60000) return `${Math.round(value / 1000)} 秒`
  const minutes = Math.floor(value / 60000)
  const seconds = Math.round((value % 60000) / 1000)
  return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
}

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new Error(payload?.error || `请求失败（HTTP ${response.status}）`)
  if (payload && payload.success === false) throw new Error(payload.error || '请求失败')
  return payload?.data ?? payload
}

async function loadStatus(manual = false) {
  if (disposed) return
  if (manual) refreshing.value = true
  try {
    status.value = await request('/status')
    error.value = ''
  } catch (loadError) {
    error.value = loadError?.message || '读取服务状态失败'
  } finally {
    loading.value = false
    refreshing.value = false
  }
}

async function rotateToken() {
  try {
    const data = await request('/token/rotate', { method: 'POST' })
    if (status.value) status.value = { ...status.value, token: data.token }
    notify('新令牌已生成，请更新客户端配置')
  } catch (rotateError) {
    notifyError(rotateError?.message || '轮换令牌失败')
  }
}

async function createOAuthClient() {
  const clientName = String(clientForm.value.clientName || '').trim()
  const redirectUri = String(clientForm.value.redirectUri || '').trim()
  if (!clientName || !redirectUri) {
    notifyError('请填写客户端名称与重定向 URI')
    return
  }
  creatingClient.value = true
  try {
    const data = await request('/oauth/clients', {
      method: 'POST',
      body: JSON.stringify({ clientName, redirectUris: [redirectUri] })
    })
    createdClient.value = data
    clientForm.value = { clientName: '', redirectUri: '' }
    await loadStatus(true)
    notify('客户端已创建，请复制 ID 与密钥')
  } catch (createError) {
    notifyError(createError?.message || '创建 OAuth 客户端失败')
  } finally {
    creatingClient.value = false
  }
}

async function deleteOAuthClient(clientId) {
  try {
    await request('/oauth/clients/delete', {
      method: 'POST',
      body: JSON.stringify({ clientId })
    })
    if (createdClient.value?.clientId === clientId) createdClient.value = null
    await loadStatus(true)
    notify('OAuth 客户端已删除')
  } catch (deleteError) {
    notifyError(deleteError?.message || '删除 OAuth 客户端失败')
  }
}

async function resetOAuth() {
  try {
    const data = await request('/oauth/reset', { method: 'POST' })
    notify(data?.message || '已断开全部 OAuth 客户端')
    await loadStatus(true)
  } catch (resetError) {
    notifyError(resetError?.message || '断开 OAuth 客户端失败')
  }
}

async function restart() {
  restarting.value = true
  try {
    await request('/restart', { method: 'POST' })
    await loadStatus(true)
    notify('服务已重启')
  } catch (restartError) {
    notifyError(restartError?.message || '重启服务失败')
  } finally {
    restarting.value = false
  }
}

async function copy(text, tip) {
  if (!text || text === '—') return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      document.execCommand('copy')
      document.body.removeChild(area)
    }
    notify(tip)
  } catch {
    notifyError('复制失败，请手动选择文本')
  }
}

onMounted(() => {
  loadStatus()
  themeObserver = new MutationObserver(() => {
    isDark.value = document.documentElement.getAttribute('data-theme') === 'dark'
  })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  pollTimer = setInterval(() => loadStatus(), 5000)
})

onUnmounted(() => {
  disposed = true
  themeObserver?.disconnect()
  themeObserver = null
  clearInterval(pollTimer)
  clearTimeout(toastTimer)
})
</script>

<style scoped>
.agent-mcp-view {
  height: 100%;
  overflow-y: auto;
  color: var(--text-primary);
  background: var(--bg-primary);
}

.view-inner {
  max-width: 940px;
  margin: 0 auto;
  padding: 20px 32px 40px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.view-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.header-text h2 {
  margin: 0 0 4px;
  font-size: 18px;
  font-weight: 600;
}

.header-text p {
  margin: 0;
  max-width: 680px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  border: 1px solid transparent;
}

.status-pill.is-online {
  color: var(--diff-add-color);
  background: color-mix(in srgb, var(--diff-add-color) 10%, transparent);
  border-color: color-mix(in srgb, var(--diff-add-color) 24%, transparent);
}

.status-pill.is-offline {
  color: var(--text-muted);
  background: var(--hover-color, rgba(128, 128, 128, 0.08));
  border-color: var(--border-color, rgba(128, 128, 128, 0.2));
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.state-block {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 32px;
  font-size: 13px;
  color: var(--text-muted);
}

.error-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--diff-del-color);
  background: color-mix(in srgb, var(--diff-del-color) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--diff-del-color) 22%, transparent);
}

.error-icon {
  flex-shrink: 0;
}

.error-text {
  flex: 1;
  min-width: 0;
}

.notice-bar {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--warning-color) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--warning-color) 26%, transparent);
}

.notice-icon {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--warning-color);
}

.notice-bar strong {
  color: var(--text-primary);
}

.oauth-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}

.oauth-client-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--panel-border);
}

.oauth-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.oauth-input {
  flex: 1 1 200px;
  min-width: 160px;
}

.oauth-created {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--code-bg);
}

.oauth-client-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.oauth-client-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 0 0;
  border-top: 1px solid var(--panel-border);
}

.oauth-client-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.oauth-client-name {
  font-size: 12.5px;
  font-weight: 600;
}

.oauth-client-id {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--text-muted);
}

.oauth-client-redirect {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stat-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  border: 1px solid var(--panel-border);
}

.stat-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

.stat-value {
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.stat-text {
  font-size: 14px;
}

.panel {
  padding: 14px 16px;
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  border: 1px solid var(--panel-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.panel-title {
  display: flex;
  align-items: center;
  gap: 6px;
}

.panel-title h3 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
}

.panel-hint {
  font-size: 11.5px;
  color: var(--text-muted);
}

.kv-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.kv-label {
  width: 72px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.kv-value {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--code-bg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.source-tag {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--hover-color, rgba(128, 128, 128, 0.1));
}

.source-tag.is-manual {
  color: var(--accent);
}

.tab-row {
  display: flex;
  gap: 4px;
}

.tab-button {
  padding: 7px 12px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
  cursor: pointer;
}

.tab-button:hover {
  color: var(--text-primary);
}

.tab-button.is-active {
  color: var(--text-primary);
  font-weight: 600;
}

.code-block {
  margin: 0;
  padding: 12px 44px 12px 14px;
  border-radius: var(--radius-sm);
  overflow-x: auto;
  font-size: 12px;
  line-height: 1.7;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--code-bg);
  border: 1px solid var(--code-border);
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-all;
}

.code-wrap {
  position: relative;
}

.code-copy-btn {
  position: absolute;
  top: 6px;
  right: 6px;
  opacity: 0.68;
  transition: opacity 0.15s ease;
}

.code-wrap:hover .code-copy-btn,
.code-copy-btn:focus-visible {
  opacity: 1;
}

.code-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.code-note {
  font-size: 11.5px;
  color: var(--text-muted);
}

.two-column {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.tool-list,
.job-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
}

.tool-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--hover-color, rgba(128, 128, 128, 0.06));
}

.tool-name {
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.tool-desc {
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-muted);
}

.job-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--hover-color, rgba(128, 128, 128, 0.06));
}

.job-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.job-status {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--hover-color, rgba(128, 128, 128, 0.12));
}

.job-status.is-running {
  color: var(--accent);
}

.job-status.is-needs_input {
  color: var(--warning-color, #f0a020);
}

.job-status.is-completed {
  color: var(--diff-add-color);
}

.job-status.is-error {
  color: var(--diff-del-color);
}

.job-task {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.job-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
}

.job-meta code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mini-empty {
  padding: 20px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

.footnote {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

.toast-stack {
  position: fixed;
  right: 20px;
  bottom: 20px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 20;
}

.toast {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  color: var(--text-primary);
  background: var(--popup-surface);
  box-shadow: var(--popup-shadow);
}

.toast.is-error {
  color: var(--diff-del-color);
}

@media (max-width: 860px) {
  .stat-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .two-column {
    grid-template-columns: minmax(0, 1fr);
  }

  .view-inner {
    padding: 16px 14px 32px;
  }
}
</style>
