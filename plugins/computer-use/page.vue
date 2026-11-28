<template>
  <div class="mc-page">
    <header class="mc-head">
      <div class="mc-title">
        <h2>电脑操作</h2>
        <p>在接管期间，AI 可以移动、点击和拖动鼠标。</p>
      </div>
      <button class="mc-btn ghost" :disabled="busy" @click="refresh">刷新状态</button>
    </header>

    <section class="mc-guard" :class="{ on: controlling }">
      <div class="mc-guard-main">
        <strong><span class="mc-dot"></span>{{ controlling ? 'AI 正在接管' : '等待接管' }}</strong>
        <p class="mc-guard-tip">
          <template v-if="controlling">按 <kbd>Esc</kbd> 或点击屏幕顶部的「停止接管」即可退出。</template>
          <template v-else>开始接管后，屏幕边缘会显示蓝色提示。</template>
        </p>
      </div>
      <div class="mc-row">
        <button v-if="controlling" class="mc-btn danger" :disabled="busy" @click="endControl">停止接管</button>
        <button v-else class="mc-btn primary" :disabled="busy" @click="beginControl">开始接管</button>
      </div>
    </section>

    <section class="mc-status">
      <div class="mc-cell">
        <span>屏幕</span>
        <strong>{{ status.screen }}</strong>
      </div>
      <div class="mc-cell">
        <span>光标</span>
        <strong>{{ status.cursor }}</strong>
      </div>
      <div class="mc-cell">
        <span>DPI 感知</span>
        <strong>{{ status.dpi }}</strong>
      </div>
    </section>

    <div class="mc-actions">
      <section class="mc-card">
        <h3>定位与点击</h3>
        <div class="mc-row">
          <label class="mc-field">X<input v-model.number="point.x" type="number" min="0" /></label>
          <label class="mc-field">Y<input v-model.number="point.y" type="number" min="0" /></label>
          <button class="mc-btn" :disabled="busy" @click="moveTo">移动</button>
          <button class="mc-btn ghost" :disabled="busy" @click="useCurrent">取当前</button>
        </div>
        <div class="mc-row">
          <button class="mc-btn" :disabled="busy" @click="doClick('left', 1)">左键单击</button>
          <button class="mc-btn" :disabled="busy" @click="doClick('right', 1)">右键单击</button>
          <button class="mc-btn" :disabled="busy" @click="doClick('middle', 1)">中键</button>
          <button class="mc-btn" :disabled="busy" @click="doClick('left', 2)">双击</button>
        </div>
        <p class="mc-hint">坐标按屏幕物理像素计（与屏幕快照图片像素一致）。点击会先移动到该坐标再按下。</p>
      </section>

      <section class="mc-card">
        <h3>滚轮</h3>
        <div class="mc-row">
          <button class="mc-btn" :disabled="busy" @click="doScroll(240)">向上滚</button>
          <button class="mc-btn" :disabled="busy" @click="doScroll(-240)">向下滚</button>
          <label class="mc-field">次数<input v-model.number="scrollTimes" type="number" min="1" /></label>
        </div>
      </section>

      <section class="mc-card">
        <h3>拖拽</h3>
        <div class="mc-row">
          <label class="mc-field">起点X<input v-model.number="drag.fromX" type="number" /></label>
          <label class="mc-field">起点Y<input v-model.number="drag.fromY" type="number" /></label>
          <label class="mc-field">终点X<input v-model.number="drag.toX" type="number" /></label>
          <label class="mc-field">终点Y<input v-model.number="drag.toY" type="number" /></label>
          <button class="mc-btn" :disabled="busy" @click="doDrag">执行拖拽</button>
        </div>
      </section>
    </div>

    <section class="mc-card">
      <h3>操作日志</h3>
      <ul v-if="logs.length" class="mc-logs">
        <li v-for="(item, i) in logs" :key="i" :class="item.level">
          <span class="mc-time">{{ item.time }}</span>{{ item.text }}
        </li>
      </ul>
      <p v-else class="mc-hint">暂无操作记录。</p>
    </section>
  </div>
</template>

<script setup>
import { onMounted, onUnmounted, reactive, ref } from 'vue'

const ENDPOINT = '/api/plugins/computer-use/action'

const busy = ref(false)
const controlling = ref(false)
const point = reactive({ x: null, y: null })
const drag = reactive({ fromX: null, fromY: null, toX: null, toY: null })
const scrollTimes = ref(1)
const status = reactive({ screen: '-', cursor: '-', dpi: '-' })
const logs = ref([])
let statusTimer
let statusRequest

function log(text, level = 'ok') {
  const time = new Date().toLocaleTimeString()
  logs.value.unshift({ time, text, level })
  if (logs.value.length > 20) logs.value.length = 20
}

function applyStatus(data) {
  if (!data) return
  if (Number.isFinite(data.cursorX) && Number.isFinite(data.cursorY)) {
    status.cursor = data.cursorX + ', ' + data.cursorY
  }
  if (Number.isFinite(data.screenWidth) && Number.isFinite(data.screenHeight)) {
    status.screen = data.screenWidth + ' x ' + data.screenHeight
  }
  if (data.dpiAwareness) status.dpi = data.dpiAwareness
}

async function request(action, params, signal) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...params }),
    signal
  })
  const json = await res.json()
  if (!res.ok || json.success === false) throw new Error(json.error || json.data?.error || '请求失败')
  return json.data ?? json
}

async function syncControlStatus() {
  if (busy.value || statusRequest || document.hidden) return
  const controller = new AbortController()
  statusRequest = controller
  try {
    const data = await request('status', undefined, controller.signal)
    if (!controller.signal.aborted && typeof data?.controlling === 'boolean') {
      controlling.value = data.controlling
    }
  } catch {
    // 下次轮询重试，保留最后一次确认的状态。
  } finally {
    if (statusRequest === controller) statusRequest = undefined
  }
}

async function call(action, params) {
  busy.value = true
  statusRequest?.abort()
  try {
    const data = await request(action, params)
    if (!data || data.success === false) {
      log(action + ' 失败：' + ((data && data.error) || '未知错误'), 'error')
      return null
    }
    applyStatus(data)
    return data
  } catch (e) {
    log(action + ' 请求失败：' + e.message, 'error')
    return null
  } finally {
    busy.value = false
  }
}

function validPoint() {
  return Number.isFinite(point.x) && Number.isFinite(point.y)
}

async function refresh() {
  const data = await call('probe')
  if (data) {
    if (typeof data.controlling === 'boolean') controlling.value = data.controlling
    log('已刷新屏幕与光标状态')
  }
}

async function beginControl() {
  const data = await call('beginControl', {})
  if (data && data.controlling) {
    controlling.value = true
    log('已开始接管，屏幕顶部出现提示条')
  }
}

async function endControl() {
  const data = await call('endControl', {})
  if (data) {
    controlling.value = false
    log('已结束接管，提示条已关闭')
  }
}

function useCurrent() {
  const parts = String(status.cursor).split(',')
  const x = Number(parts[0])
  const y = Number(parts[1])
  if (Number.isFinite(x) && Number.isFinite(y)) {
    point.x = x
    point.y = y
    log('已填入当前光标坐标 ' + x + ', ' + y)
  } else {
    log('当前坐标未知，先刷新状态', 'error')
  }
}

async function moveTo() {
  if (!validPoint()) {
    log('请填写 X 和 Y 坐标', 'error')
    return
  }
  const data = await call('move', { x: point.x, y: point.y })
  if (data) log('已移动到 ' + point.x + ', ' + point.y)
}

async function doClick(button, clicks) {
  if (!validPoint()) {
    log('请填写 X 和 Y 坐标', 'error')
    return
  }
  const data = await call('click', { x: point.x, y: point.y, button, clicks })
  if (data) log(button + ' 键点击 ' + clicks + ' 次 @ ' + point.x + ', ' + point.y)
}

async function doScroll(delta) {
  const params = { delta, times: scrollTimes.value || 1 }
  if (validPoint()) {
    params.x = point.x
    params.y = point.y
  }
  const data = await call('scroll', params)
  if (data) log('滚轮 ' + (delta > 0 ? '向上' : '向下') + ' ' + params.times + ' 次')
}

async function doDrag() {
  const ok = [drag.fromX, drag.fromY, drag.toX, drag.toY].every((v) => Number.isFinite(v))
  if (!ok) {
    log('请填写完整的拖拽起点与终点', 'error')
    return
  }
  const data = await call('drag', {
    x: drag.fromX,
    y: drag.fromY,
    toX: drag.toX,
    toY: drag.toY,
    durationMs: 700
  })
  if (data) log('已从 ' + drag.fromX + ',' + drag.fromY + ' 拖到 ' + drag.toX + ',' + drag.toY)
}

onMounted(() => {
  void refresh()
  statusTimer = setInterval(syncControlStatus, 1000)
  document.addEventListener('visibilitychange', syncControlStatus)
})

onUnmounted(() => {
  clearInterval(statusTimer)
  statusRequest?.abort()
  document.removeEventListener('visibilitychange', syncControlStatus)
})
</script>

<style scoped>
.mc-page {
  container-type: inline-size;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
  padding: 24px clamp(16px, 4vw, 32px) 40px;
  box-sizing: border-box;
  color: var(--text-primary, inherit);
  font-size: 13px;
}

.mc-head, .mc-guard {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
}

.mc-title h2 {
  margin: 0 0 5px;
  font-size: 20px;
  font-weight: 650;
}

.mc-title p, .mc-guard-tip, .mc-hint {
  margin: 0;
  color: var(--text-muted);
  line-height: 1.6;
}

.mc-guard, .mc-card, .mc-cell {
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
}

.mc-guard, .mc-card { padding: 16px; }
.mc-guard.on { border-color: color-mix(in srgb, var(--accent) 42%, var(--border-color)); }

.mc-guard-main { display: grid; gap: 5px; }
.mc-guard-main strong { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.mc-guard-tip, .mc-hint { font-size: 11.5px; }

.mc-guard-tip kbd {
  padding: 1px 5px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
}

.mc-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--text-muted);
}

.mc-guard.on .mc-dot { background: var(--accent); }

.mc-status, .mc-actions { display: grid; gap: 12px; }
.mc-status { grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); }
.mc-actions { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.mc-actions .mc-card:last-child { grid-column: 1 / -1; }

@container (max-width: 560px) {
  .mc-actions { grid-template-columns: minmax(0, 1fr); }
}

.mc-cell { display: grid; align-content: start; gap: 4px; padding: 12px 14px; }
.mc-cell span { color: var(--text-muted); font-size: 11.5px; }
.mc-cell strong { font-size: 14px; font-variant-numeric: tabular-nums; }

.mc-card { display: grid; align-content: start; gap: 12px; min-width: 0; }
.mc-card h3 { margin: 0; font-size: 14px; font-weight: 600; }
.mc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.mc-field { display: inline-flex; align-items: center; gap: 6px; color: var(--text-secondary); }

.mc-field input, .mc-btn {
  min-height: 30px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font: inherit;
}

.mc-field input { width: 6em; box-sizing: border-box; padding: 4px 8px; font-variant-numeric: tabular-nums; }
.mc-btn { padding: 4px 10px; cursor: pointer; }
.mc-btn.ghost { background: transparent; }
.mc-btn.primary { background: var(--primary-bg); color: var(--primary-text); }
.mc-btn.danger { color: #d45a5a; background: color-mix(in srgb, #d45a5a 11%, var(--bg-secondary)); }
.mc-btn:hover:not(:disabled) { border-color: var(--accent); }
.mc-btn.danger:hover:not(:disabled) { border-color: #d45a5a; }
.mc-btn:disabled { opacity: 0.5; cursor: default; }

.mc-btn:focus-visible, .mc-field input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.mc-logs { display: grid; gap: 6px; max-height: 220px; overflow: auto; margin: 0; padding: 0; list-style: none; }
.mc-logs li { display: flex; gap: 10px; font-size: 12px; font-variant-numeric: tabular-nums; }
.mc-logs li.error { color: #d45a5a; }
.mc-time { flex: none; color: var(--text-muted); }
</style>
