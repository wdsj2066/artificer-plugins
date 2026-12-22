<template>
  <button
    class="ss-titlebar-btn"
    type="button"
    title="搜索会话 (Ctrl+Shift+F)"
    aria-label="搜索会话"
    @click="openSearch"
  >
    <svg
      class="ss-titlebar-icon"
      viewBox="0 0 24 24"
      width="15"
      height="15"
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
    <span class="ss-titlebar-label">搜索会话</span>
  </button>
</template>

<script setup>
function openSearch() {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('session-quick-search:open'))
}
</script>

<style scoped>
.ss-titlebar-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  margin: 0 2px;
  border: none;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font-size: var(--workspace-tab-font-size, 13px);
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  opacity: 0.82;
  transition: background-color 0.15s ease, opacity 0.15s ease;
}

.ss-titlebar-btn:hover {
  background: rgba(128, 128, 128, 0.14);
  opacity: 1;
}

.ss-titlebar-btn:active {
  background: rgba(128, 128, 128, 0.22);
}

.ss-titlebar-btn:focus-visible {
  outline: 1px solid var(--primary-color, #2563eb);
  outline-offset: -1px;
}

.ss-titlebar-icon {
  flex: none;
}
</style>
