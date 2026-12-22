<template>
  <div v-if="visible" class="ss-backdrop" @mousedown.self="close">
    <div class="ss-dialog" role="dialog" aria-modal="true" aria-label="会话搜索">
      <SearchPanel ref="panelRef" auto-focus closable @close="close" />
    </div>
  </div>
</template>

<script setup>
import { ref, nextTick, onMounted, onBeforeUnmount } from 'vue'
import SearchPanel from './SearchPanel.vue'

const visible = ref(false)
const panelRef = ref(null)

function openOverlay() {
  if (visible.value) {
    panelRef.value?.focus?.()
    return
  }
  visible.value = true
  nextTick(() => panelRef.value?.focus?.())
}

function close() {
  visible.value = false
}

function onGlobalKeydown(event) {
  if (event.key === 'Escape' && visible.value) {
    event.preventDefault()
    close()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === 'F' || event.key === 'f')) {
    event.preventDefault()
    openOverlay()
  }
}

function onShortcut() {
  openOverlay()
}

onMounted(() => {
  if (typeof window === 'undefined') return
  window.addEventListener('keydown', onGlobalKeydown, true)
  window.addEventListener('artificer:shortcut:open-session-quick-search', onShortcut)
  window.addEventListener('session-quick-search:open', onShortcut)
})

onBeforeUnmount(() => {
  if (typeof window === 'undefined') return
  window.removeEventListener('keydown', onGlobalKeydown, true)
  window.removeEventListener('artificer:shortcut:open-session-quick-search', onShortcut)
  window.removeEventListener('session-quick-search:open', onShortcut)
})

defineExpose({ open: openOverlay, close })
</script>

<style scoped>
.ss-backdrop {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  box-sizing: border-box;
  background: rgba(0, 0, 0, 0.48);
  backdrop-filter: blur(10px) saturate(1.1);
  -webkit-backdrop-filter: blur(10px) saturate(1.1);
}

.ss-dialog {
  width: min(680px, calc(100vw - 32px));
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  background: var(--panel-surface, #ffffff);
  color: var(--text-primary, #1f2328);
  border: 1px solid var(--border-color, rgba(128, 128, 128, 0.28));
  border-radius: var(--radius-lg, 12px);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}
</style>
