<template>
  <span ref="anchor" class="answer-export-anchor" aria-hidden="true"></span>

  <Teleport v-if="teleportTarget" :to="teleportTarget">
    <button
      type="button"
      class="answer-export-trigger"
      title="导出回答"
      aria-label="导出回答"
      @click.stop="openModal"
    >
      <Download :size="12" aria-hidden="true" />
    </button>
  </Teleport>

  <Teleport to="body">
    <div v-if="showModal" class="answer-export-overlay" @click.self="closeModal">
      <div class="answer-export-dialog" role="dialog" aria-modal="true" aria-label="导出回答">
        <div class="answer-export-dialog__header">
          <span class="answer-export-dialog__title">导出回答</span>
          <button
            type="button"
            class="answer-export-dialog__close"
            title="关闭"
            aria-label="关闭"
            @click="closeModal"
          >×</button>
        </div>

        <div class="answer-export-dialog__body">
          <section class="export-section">
            <div class="export-section__title">导出类型</div>
            <div class="export-types">
              <button
                v-for="item in exportTypes"
                :key="item.value"
                type="button"
                class="export-type"
                :class="{ 'export-type--active': exportType === item.value }"
                @click="exportType = item.value"
              >
                <FileText v-if="item.value === 'markdown'" :size="18" aria-hidden="true" />
                <FileCode2 v-else-if="item.value === 'prd'" :size="18" aria-hidden="true" />
                <FileType2 v-else :size="18" aria-hidden="true" />
                <span class="export-type__label">{{ item.label }}</span>
                <span class="export-type__desc">{{ item.desc }}</span>
              </button>
            </div>
          </section>

          <section class="export-section">
            <div class="export-section__title">文件名</div>
            <input
              class="export-input"
              :value="fileName"
              maxlength="80"
              placeholder="输入文件名，导出时自动追加扩展名"
              @input="onFileNameInput"
            />
          </section>

          <p class="export-hint export-hint--type">{{ typeHint }}</p>
          <p class="export-status">{{ metaSummary }}</p>
          <p v-if="errorMessage" class="export-error">{{ errorMessage }}</p>
        </div>

        <div class="answer-export-dialog__footer">
          <button type="button" class="export-button" :disabled="exporting" @click="closeModal">取消</button>
          <button
            type="button"
            class="export-button export-button--primary"
            :disabled="exporting"
            @click="handleExport"
          >{{ exporting ? '导出中…' : '导出文件' }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Download, FileCode2, FileText, FileType2 } from 'lucide-vue-next'
import { buildDocx } from './lib/docx.js'
import {
  buildFileName,
  buildMarkdownDocument,
  buildPrdDocument,
  deriveTitle
} from './lib/exporters.js'

const props = defineProps({
  msg: { type: Object, default: () => ({}) },
  sessionId: { type: String, default: null },
  selectedSessionId: { type: [String, Object], default: null },
  resolveSessionId: { type: Function, default: null }
})

const exportTypes = [
  { value: 'markdown', label: 'Markdown', desc: '通用文本格式' },
  { value: 'prd', label: 'PRD 文档', desc: '产品需求结构' },
  { value: 'word', label: 'Word 文档', desc: '可编辑 .docx' }
]

const anchor = ref(null)
const teleportTarget = ref(null)
let observer = null

const showModal = ref(false)
const exportType = ref('markdown')
const fileName = ref('')
const exporting = ref(false)
const errorMessage = ref('')

const answerContent = computed(() => String(props.msg?.content || '').trim())

const typeHint = computed(() => {
  if (exportType.value === 'prd') return '按 PRD 结构整理：文档信息、背景与目标、用户与场景、需求范围、功能需求、验收标准等，输出 Markdown 文件。'
  if (exportType.value === 'word') return '生成 Word 文档（.docx），保留标题、列表、表格与代码块，可直接在 Word / WPS 中打开编辑。'
  return '导出为 Markdown 文本，保留标题、列表、表格和代码块。'
})

const metaSummary = computed(() => {
  if (!answerContent.value) return '当前回答没有可导出的内容。'
  return `将导出这条回答，共 ${answerContent.value.length} 字。`
})

function toast(type, content) {
  window.dispatchEvent(new CustomEvent('artificer:toast', { detail: { type, content } }))
}

function normalizeSessionId(value) {
  if (value && typeof value === 'object' && 'value' in value) return value.value || null
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function currentSessionId() {
  const direct = normalizeSessionId(props.sessionId)
  if (direct) return direct
  let id = null
  try {
    id = normalizeSessionId(props.resolveSessionId?.())
  } catch {
    id = null
  }
  if (id) return id
  id = normalizeSessionId(props.selectedSessionId)
  if (id) return id
  try {
    return localStorage.getItem('artificer_last_session') || null
  } catch {
    return null
  }
}

function resolveTeleportTarget() {
  const element = anchor.value
  if (!element) return
  const stack = element.closest('.conversation-stack') || element.parentElement
  const target = stack?.querySelector('.msg-footer .msg-actions') || null
  if (target !== teleportTarget.value) teleportTarget.value = target
}

onMounted(async () => {
  await nextTick()
  resolveTeleportTarget()
  const element = anchor.value
  const stack = element?.closest('.conversation-stack') || element?.parentElement
  if (stack && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => resolveTeleportTarget())
    observer.observe(stack, { childList: true, subtree: true })
  }
})

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})

function openModal() {
  errorMessage.value = ''
  showModal.value = true
  const title = deriveTitle([{ role: 'assistant', semantic_type: 'ai_response', content: answerContent.value }])
  fileName.value = title
}

function closeModal() {
  if (!exporting.value) showModal.value = false
}

function onFileNameInput(event) {
  fileName.value = event.target.value
}

function saveBlob(blob, downloadName) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = downloadName
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

function handleExport() {
  if (exporting.value) return
  exporting.value = true
  errorMessage.value = ''
  try {
    const content = answerContent.value
    if (!content) throw new Error('当前回答没有可导出的内容')
    const message = { role: 'assistant', semantic_type: 'ai_response', content }
    const title = deriveTitle([message])
    const sessionId = currentSessionId()
    const exportedAt = new Date()
    const baseName = fileName.value.trim() || title
    const downloadName = buildFileName(baseName, exportType.value, exportedAt)
    if (exportType.value === 'word') {
      const markdown = buildMarkdownDocument({
        messages: [message],
        title,
        sessionId,
        exportedAt,
        scope: 'last'
      })
      const bytes = buildDocx(markdown, { title, createdAt: exportedAt })
      saveBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), downloadName)
    } else {
      const output = exportType.value === 'prd'
        ? buildPrdDocument({
            messages: [message],
            allMessages: [message],
            title,
            sessionId,
            exportedAt,
            scope: 'last'
          })
        : buildMarkdownDocument({
            messages: [message],
            title,
            sessionId,
            exportedAt,
            scope: 'last'
          })
      saveBlob(new Blob([output], { type: 'text/markdown;charset=utf-8' }), downloadName)
    }
    showModal.value = false
    toast('success', `已导出 ${downloadName}`)
  } catch (error) {
    const message = error?.message || '导出失败'
    errorMessage.value = message
    toast('error', message)
  } finally {
    exporting.value = false
  }
}
</script>

<style scoped>
.answer-export-anchor {
  display: none;
}

.answer-export-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted, #9ca3af);
  cursor: pointer;
  transition: color 0.15s ease, background-color 0.15s ease;
}

.answer-export-trigger:hover {
  color: var(--text-primary, #e5e7eb);
  background: var(--bg-hover, rgba(127, 127, 127, 0.12));
}

.answer-export-trigger:focus-visible {
  outline: 2px solid var(--primary-color, #6366f1);
  outline-offset: 1px;
}

.answer-export-overlay {
  position: fixed;
  inset: 0;
  z-index: 4000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.45);
}

.answer-export-dialog {
  display: flex;
  flex-direction: column;
  width: 560px;
  max-width: 92vw;
  max-height: 88vh;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 12px;
  background: var(--bg-primary, #ffffff);
  color: var(--text-primary, #111827);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);
  overflow: hidden;
}

.answer-export-dialog__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-color, #e5e7eb);
}

.answer-export-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.answer-export-dialog__close {
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-tertiary, #9ca3af);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}

.answer-export-dialog__close:hover {
  background: var(--bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--text-primary, inherit);
}

.answer-export-dialog__body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px 18px;
  overflow-y: auto;
}

.answer-export-dialog__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--border-color, #e5e7eb);
}

.export-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.export-section__title {
  color: var(--text-secondary, #6b7280);
  font-size: 12px;
  font-weight: 600;
}

.export-types {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.export-type {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 10px 12px;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 8px;
  background: var(--bg-secondary, transparent);
  color: var(--text-primary, inherit);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.export-type:hover {
  border-color: var(--primary-color, #6366f1);
}

.export-type--active {
  border-color: var(--primary-color, #6366f1);
  background: rgba(99, 102, 241, 0.08);
}

.export-type__label {
  font-size: 13px;
  font-weight: 600;
}

.export-type__desc {
  color: var(--text-tertiary, #9ca3af);
  font-size: 11px;
}

.export-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 6px;
  background: var(--bg-secondary, transparent);
  color: var(--text-primary, inherit);
  font-size: 13px;
  outline: none;
}

.export-input:focus {
  border-color: var(--primary-color, #6366f1);
}

.export-hint {
  margin: 0;
  color: var(--text-tertiary, #9ca3af);
  font-size: 11px;
  line-height: 17px;
}

.export-hint--type {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-secondary, rgba(127, 127, 127, 0.08));
  color: var(--text-secondary, #6b7280);
}

.export-status {
  margin: 0;
  color: var(--text-tertiary, #9ca3af);
  font-size: 11px;
  line-height: 17px;
}

.export-error {
  margin: 0;
  color: var(--error-color, #ef4444);
  font-size: 12px;
  line-height: 18px;
  word-break: break-word;
}

.export-button {
  padding: 6px 14px;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 6px;
  background: var(--bg-secondary, transparent);
  color: var(--text-primary, inherit);
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.15s ease, opacity 0.15s ease;
}

.export-button:hover {
  border-color: var(--primary-color, #6366f1);
}

.export-button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.export-button--primary {
  border-color: var(--primary-color, #6366f1);
  background: var(--primary-color, #6366f1);
  color: #ffffff;
}
</style>
