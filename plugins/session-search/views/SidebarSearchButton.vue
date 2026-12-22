<template>
  <button
    class="ss-sidebar-btn"
    type="button"
    title="搜索会话 (Ctrl+Shift+F)"
    aria-label="搜索会话"
    @click="openSearch"
  >
    <svg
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
  </button>
</template>

<script setup>
function openSearch() {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('session-search:open'))
}
</script>

<style scoped>
.ss-sidebar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  color: var(--text-muted, #8b8b8b);
  cursor: pointer;
}

.ss-sidebar-btn:hover {
  color: var(--text-primary, #e6e6e6);
  background: var(--sidebar-hover, rgba(128, 128, 128, 0.14));
}

.ss-sidebar-btn:active {
  background: var(--sidebar-hover, rgba(128, 128, 128, 0.22));
}

.ss-sidebar-btn:focus-visible {
  outline: 1px solid var(--primary-color, #2563eb);
  outline-offset: -1px;
}
</style>
