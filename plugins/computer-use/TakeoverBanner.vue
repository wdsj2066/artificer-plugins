<template>
  <div class="takeover-banner" data-computer-use-banner>
    <div>
      <strong>AI 正在操控鼠标</strong>
      <small>{{ error || 'Esc · 退出接管' }}</small>
    </div>
    <NButton
      size="small"
      type="error"
      :theme-overrides="{ borderRadiusSmall: 'var(--radius-sm)' }"
      :loading="stopping"
      @click="stop"
    >停止接管</NButton>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { NButton } from 'naive-ui'

const stopping = ref(false)
const error = ref('')

async function stop() {
  stopping.value = true
  error.value = ''
  try {
    const response = await fetch('/api/plugins/computer-use/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'endControl' })
    })
    if (!response.ok || !(await response.json()).success) throw new Error()
  } catch {
    error.value = '停止失败，请按 Esc 重试'
  } finally {
    stopping.value = false
  }
}
</script>

<style scoped>
.takeover-banner {
  height: 100vh;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  border-radius: var(--radius-md);
  background: var(--panel-surface, var(--bg-secondary));
  color: var(--text-primary);
}
strong, small { display: block; }
strong { font-size: 13px; }
small { margin-top: 3px; color: var(--text-muted); font-size: 11px; }
</style>
