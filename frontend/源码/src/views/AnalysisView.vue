<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { buffers, meta, sessionDuration, tick, totalSamples } from '../store'
import { channelLabel } from '../labels'
import { demoStreamRunning, startDemoStream, stopDemoStream } from '../serial'
import { importCsv } from '../csv'
import { saveSnapshot, snapshotCsv, snapshotFileName } from '../archive'
import { writeCurrent, getCurrentDir } from '../vehicle-fs'
import { dominantFrequency, findGaps, formatNumber, sampleRateOf, statsOf } from '../dsp'
import ChartCanvas from '../components/ChartCanvas.vue'

const showChannels = ref(true)
const editingId = ref('')
const editingName = ref('')
const selectionOn = ref(false)
const windowSec = ref(0)
const focus = ref(NaN)
const cursor = ref(NaN)
const hover = ref(NaN)
const playing = ref(false)
const position = ref(0)
const duration = ref(0)
const note = ref('显示采样 · 滚轮缩放 / 单击定位游标')
const dialog = ref(false)
const fileInput = ref(null)
const busy = ref(false)

let durationTimer = null
let frame = null
let lastTs = 0

const region = computed(() => {
  if (!selectionOn.value || !Number.isFinite(cursor.value)) return null
  return [Math.max(0, cursor.value - 1), cursor.value + 1]
})

const badges = computed(() => {
  const list = []
  if (meta.source === 'serial') list.push({ cls: 'origin', text: '● 实采来源' })
  else if (meta.source === 'imported') list.push({ cls: 'origin', text: '● 本地导入' })
  else list.push({ cls: 'origin', text: '◇ 模拟数据' })

  const gaps = meta.channels.some((channel) => {
    const buffer = buffers.get(channel.id)
    return buffer?.time.length ? findGaps(buffer.time, buffer.values).length > 0 : false
  })
  if (gaps) list.push({ cls: 'warning', text: '… 数据缺口' })

  const invalid = meta.channels.some((channel) => {
    const buffer = buffers.get(channel.id)
    if (!buffer) return false
    for (let i = 0; i < buffer.values.length; i++) {
      if (!Number.isFinite(buffer.values[i])) return true
    }
    return false
  })
  if (invalid) list.push({ cls: 'error', text: '× 样本无效' })
  if (meta.verified) list.push({ cls: 'good', text: '✓ 已校验' })
  return list
})

function beginRename(channel) {
  editingId.value = channel.id
  editingName.value = channel.name
}

function commitRename(channel) {
  const name = editingName.value.trim()
  if (name) channel.name = name
  editingId.value = ''
}

function updateDuration() {
  duration.value = sessionDuration() * 1000
  if (position.value > duration.value) position.value = duration.value
}

function togglePlay() {
  if (playing.value) {
    playing.value = false
    return
  }
  if (duration.value <= 0) return
  if (position.value >= duration.value - 1) position.value = 0
  playing.value = true
  lastTs = 0
  frame = requestAnimationFrame(stepFrame)
}

function stepFrame(timestamp) {
  if (!playing.value) return
  const delta = lastTs ? timestamp - lastTs : 0
  lastTs = timestamp
  position.value = Math.min(duration.value, position.value + delta)
  if (position.value >= duration.value) {
    playing.value = false
    return
  }
  frame = requestAnimationFrame(stepFrame)
}

function seek(value) {
  position.value = Math.min(duration.value, Math.max(0, Number(value)))
}

function onSeek(t) {
  cursor.value = t
  position.value = t * 1000
  note.value = `游标 ${t.toFixed(2)} s`
}

function onZoom({ direction, at }) {
  const span = duration.value / 1000 || 30
  const current = windowSec.value > 0 ? windowSec.value : span
  const next = Math.min(span, Math.max(0.4, current * (direction > 0 ? 1.35 : 1 / 1.35)))
  windowSec.value = next >= span * 0.98 ? 0 : next
  if (Number.isFinite(at)) focus.value = at
  note.value = windowSec.value > 0 ? `缩放窗口 ${windowSec.value.toFixed(1)} s` : '已复位到全量'
}

function resetZoom() {
  windowSec.value = 0
  focus.value = NaN
  cursor.value = NaN
  note.value = '显示采样 · 滚轮缩放 / 单击定位游标'
}

function toggleLive() {
  if (demoStreamRunning()) {
    stopDemoStream()
    note.value = '实时更新已暂停'
  } else {
    startDemoStream()
    note.value = '实时采集中 · 数据持续追加'
  }
}

const savingSnapshot = ref(false)
async function saveCompareSnapshot() {
  if (savingSnapshot.value) return
  const snapshot = saveSnapshot()
  if (!snapshot) {
    note.value = '当前没有可保存的采样，请先连接设备或打开演示会话'
    return
  }
  savingSnapshot.value = true
  try {
    const filename = snapshotFileName(snapshot, getCurrentDir())
    const content = snapshotCsv(snapshot)
    if (getCurrentDir() && content) {
      const result = await writeCurrent(filename, content, false)
      note.value = result?.error
        ? `快照已保存，但写入车辆文件夹失败：${result.error}`
        : `已存为对比快照「${filename}」，可在会话对比页使用`
    } else {
      note.value = `已存为对比快照「${snapshot.name}」，可在会话对比页使用（未启用车辆，未写入文件夹）`
    }
  } finally {
    savingSnapshot.value = false
  }
}

function saveLayout() {
  const visible = {}
  meta.channels.forEach((channel) => { visible[channel.name] = channel.visible })
  localStorage.setItem('eesix.layout', JSON.stringify({
    visible, showChannels: showChannels.value, windowSec: windowSec.value,
  }))
  note.value = '工作区布局已保存'
}

function restoreLayout() {
  try {
    const raw = localStorage.getItem('eesix.layout')
    if (!raw) { resetLayout(); return }
    const saved = JSON.parse(raw)
    meta.channels.forEach((channel) => {
      if (saved.visible && channel.name in saved.visible) channel.visible = saved.visible[channel.name]
    })
    showChannels.value = Boolean(saved.showChannels)
    windowSec.value = saved.windowSec || 0
    note.value = '已恢复保存的布局'
  } catch {
    resetLayout()
  }
}

function resetLayout() {
  meta.channels.forEach((channel) => { channel.visible = true })
  showChannels.value = true
  windowSec.value = 0
  focus.value = NaN
  note.value = '已恢复默认布局'
}

async function onFile(event) {
  const file = event.target.files?.[0]
  if (!file) return
  busy.value = true
  try {
    const result = await importCsv(file)
    note.value = `已导入 ${file.name} · ${result.channels} 通道 / ${result.rows} 行`
    updateDuration()
    resetZoom()
  } catch (error) {
    note.value = `导入失败：${error.message}`
  } finally {
    busy.value = false
    event.target.value = ''
  }
}

function channelSummary(channel) {
  const buffer = buffers.get(channel.id)
  if (!buffer?.time.length) return { rate: 0, peak: NaN, freq: 0, count: 0 }
  const stat = statsOf(buffer.values)
  return {
    rate: sampleRateOf(buffer.time),
    peak: stat.max - stat.min,
    freq: dominantFrequency(buffer),
    count: buffer.time.length,
  }
}

/** 只在「选项」弹窗渲染时求值，避免每 250 ms 全量统计 */
function summaries() {
  tick.value // 建立数据更新依赖
  return meta.channels.map((channel) => ({
    id: channel.id,
    name: channelLabel(channel.name),
    ...channelSummary(channel),
  }))
}

watch(position, (value) => {
  cursor.value = value / 1000
})

onMounted(() => {
  updateDuration()
  durationTimer = setInterval(updateDuration, 300)
})

onBeforeUnmount(() => {
  if (durationTimer) clearInterval(durationTimer)
  if (frame) cancelAnimationFrame(frame)
})
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">叠加检查与区间选择</span>
      <span class="spacer" />
      <button :disabled="busy" @click="fileInput?.click()">打开</button>
      <button :class="{ active: showChannels }" :aria-expanded="showChannels" aria-controls="curve-channels" @click="showChannels = !showChannels">通道</button>
      <button :class="{ active: selectionOn }" @click="selectionOn = !selectionOn">选区</button>
      <button :class="{ active: demoStreamRunning() }" @click="toggleLive">
        {{ demoStreamRunning() ? '暂停实时' : '实时' }}
      </button>
      <button class="primary" :disabled="savingSnapshot" @click="saveCompareSnapshot">
        {{ savingSnapshot ? '保存中…' : '存为对比快照' }}
      </button>
      <button @click="saveLayout">保存布局</button>
      <button @click="restoreLayout">恢复默认</button>
      <button @click="dialog = true">选项</button>
      <input ref="fileInput" type="file" accept=".csv,.txt,.log" hidden @change="onFile">
    </div>

    <div class="split">
      <aside v-show="showChannels" id="curve-channels" class="channels panel">
        <div class="panel-head">
          <span class="heading">通道</span>
          <span class="muted small">{{ meta.channels.length }} 个</span>
        </div>
        <div class="tree">
          <div v-for="channel in meta.channels" :key="channel.id" class="tree-row">
            <input v-model="channel.visible" type="checkbox" :aria-label="`显示${channelLabel(channel.name)}`">
            <i class="swatch" :style="{ background: `var(${channel.color})` }" />
            <input
              v-if="editingId === channel.id"
              v-model="editingName"
              class="rename"
              aria-label="通道名称"
              @blur="commitRename(channel)"
              @keydown.enter="commitRename(channel)"
            >
            <button v-else class="name ellipsis" :title="channelLabel(channel.name)" @click="beginRename(channel)">
              {{ channelLabel(channel.name) }}
            </button>
            <span class="sample-count mono muted" title="样本数">{{ channel.count }}</span>
          </div>
          <p v-if="!meta.channels.length" class="hint">暂无通道</p>
        </div>
      </aside>

      <div class="chart-area panel">
        <ChartCanvas
          :tracks="meta.channels"
          mode="stack"
          :window-sec="windowSec"
          :focus="focus"
          :cursor="cursor"
          :region="region"
          :theme-key="meta.effectiveTheme"
          @seek="onSeek"
          @zoom="onZoom"
          @reset="resetZoom"
          @hover="(t) => hover = t"
        />
      </div>
    </div>

    <div class="status">
      <span class="muted small">{{ note }}</span>
      <span v-if="Number.isFinite(hover)" class="muted small">
        · 指针 {{ hover.toFixed(2) }} s
      </span>
      <span class="spacer" />
      <span v-for="badge in badges" :key="badge.text" class="badge" :class="badge.cls">
        {{ badge.text }}
      </span>
    </div>

    <div class="timeline panel">
      <button class="play" :disabled="!duration" @click="togglePlay">
        {{ playing ? '暂停' : '播放' }}
      </button>
      <input
        class="slider"
        type="range"
        min="0"
        :max="duration || 0"
        step="1"
        :value="position"
        @input="seek($event.target.value)"
      >
      <span class="clock mono">
        {{ (position / 1000).toFixed(2).padStart(7, '0') }} /
        {{ (duration / 1000).toFixed(2).padStart(7, '0') }} s
      </span>
    </div>

    <div v-if="dialog" class="overlay" @click.self="dialog = false">
      <div class="dialog panel">
        <div class="dialog-head">
          <span class="heading">工程快捷键</span>
          <button @click="dialog = false">关闭</button>
        </div>
        <table class="grid">
          <tbody>
            <tr><td>打开会话</td><td class="mono">Ctrl + O</td></tr>
            <tr><td>播放 / 暂停</td><td class="mono">Space</td></tr>
            <tr><td>向前 / 向后 0.1 秒</td><td class="mono">Alt + ← / →</td></tr>
            <tr><td>保存工作区</td><td class="mono">Ctrl + Shift + S</td></tr>
            <tr><td>缩放 / 复位</td><td class="mono">滚轮 / 双击</td></tr>
          </tbody>
        </table>
        <div class="dialog-body">
          <span class="heading">通道概览</span>
          <table class="grid">
            <thead>
              <tr><th>通道</th><th>采样率</th><th>点数</th><th>峰峰值</th><th>主频</th></tr>
            </thead>
            <tbody>
              <tr v-for="row in summaries()" :key="row.id">
                <td>{{ row.name }}</td>
                <td>{{ row.rate.toFixed(1) }} Hz</td>
                <td>{{ row.count }}</td>
                <td>{{ formatNumber(row.peak, 2) }}</td>
                <td>{{ row.freq ? `${row.freq.toFixed(2)} Hz` : '—' }}</td>
              </tr>
            </tbody>
          </table>
          <p class="muted small">样本合计 {{ totalSamples().toLocaleString() }} 点</p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5625rem;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.25rem 0.5625rem;
  flex: none;
  flex-wrap: wrap;
}
.toolbar button { font-size: 0.9375rem; padding: 0.25rem 0.5rem; }

.split {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 0.5625rem;
}
.channels {
  width: clamp(12rem, 21%, 17rem);
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.3125rem 0.5rem;
  border-bottom: 1px solid var(--line);
  flex: none;
}
.tree { flex: 1; overflow-y: auto; background: var(--plot); padding: 0.25rem; }
.tree-row {
  display: flex;
  align-items: center;
  gap: 0.3125rem;
  padding: 0.1875rem 0.25rem;
  font-size: 0.9375rem;
}
.tree-row:hover { background: var(--surface-2); }
.tree-row .name, .tree-row .rename { flex: 1; min-width: 0; }
.tree-row .name { padding: 0; border: 0; background: transparent; text-align: left; font: inherit; }
.tree-row .name:hover { color: var(--accent); }
.tree-row .rename { padding: 0.0625rem 0.25rem; font-size: inherit; }
.sample-count { flex: none; font-size: 0.8125rem; }
.swatch {
  width: 0.625rem;
  height: 0.625rem;
  flex: none;
  border-radius: 50%;
}

.chart-area { flex: 1; min-width: 0; min-height: 0; overflow: hidden; }

.status {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  flex: none;
  flex-wrap: wrap;
  min-height: 1.5rem;
}

.timeline {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.375rem 0.625rem;
  flex: none;
}
.play {
  font-size: 0.9375rem;
  padding: 0.25rem 0.9rem;
  min-width: 4.5rem;
  border-radius: var(--radius-pill);
}
.play:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.slider {
  flex: 1;
  appearance: none;
  height: 6px;
  background: var(--surface-3);
  border: 0;
  border-radius: 999px;
  padding: 0;
  cursor: pointer;
}
.slider::-webkit-slider-thumb {
  appearance: none;
  width: 1rem;
  height: 1rem;
  border-radius: 50%;
  background: var(--accent);
  border: 0;
  cursor: pointer;
  box-shadow: 0 0 14px rgba(204, 255, 0, 0.7);
}
.slider::-moz-range-thumb {
  width: 1rem;
  height: 1rem;
  border-radius: 50%;
  background: var(--accent);
  border: 0;
  box-shadow: 0 0 14px rgba(204, 255, 0, 0.7);
}
.clock {
  color: var(--dim);
  font-size: 0.9375rem;
  min-width: 9.5rem;
  text-align: right;
  letter-spacing: 0.04em;
}

.overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 20, 30, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 20;
}
.dialog {
  width: min(40rem, 92vw);
  max-height: 80vh;
  overflow-y: auto;
  padding: 0.75rem 0.875rem 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.dialog-head { display: flex; align-items: center; justify-content: space-between; }
.dialog-body { display: flex; flex-direction: column; gap: 0.375rem; margin-top: 0.375rem; }
.hint { color: var(--dim); font-size: 0.875rem; padding: 0.25rem; }
</style>
