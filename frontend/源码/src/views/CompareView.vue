<script setup>
/**
 * 会话对比：先列出快照/数据文件名，勾选多条后进入独立的会话对比页面叠加曲线。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  listSnapshots, deleteSnapshot, clearSnapshots, parseSnapshotCsv,
} from '../archive'
import { statsOf, dominantFrequency, formatNumber, findGaps } from '../dsp'
import { listDirs, readDataFile, getCurrentDir } from '../vehicle-fs'

const snapshots = ref(listSnapshots())
const files = ref([])                 // 当前车辆文件夹里的数据文件
const checked = reactive(new Set())   // 勾选的 key（S:id 或 F:filename）
const notice = ref('')
const stage = ref('list')             // list | result
const resultSets = ref([])            // 进入会话对比页的数据集
const selectedChannel = ref('')
const alignMode = ref('absolute')

const canvas = ref(null)
const host = ref(null)
let ro = null

const items = computed(() => [
  ...snapshots.value.map((s) => ({ key: `S:${s.id}`, type: 'snapshot', name: s.name, meta: `${s.channels.length} 通道 · ${s.added}`, raw: s })),
  ...files.value.map((f) => ({ key: `F:${JSON.stringify([f.dir, f.name])}`, type: 'file', name: f.name.replace(/\.[^.]+$/, ''), meta: `${f.dir === "." ? "未归档车辆" : f.dir} · ${f.name}`, raw: f })),
])

const checkedCount = computed(() => checked.size)
const canCompare = computed(() => checked.size >= 1)

async function refresh() {
  snapshots.value = listSnapshots()
  try {
    const { dirs, rootFiles = [] } = await listDirs()
    const preferred = getCurrentDir() || '.'
    const folders = [{ name: '.', files: rootFiles }, ...dirs]
    folders.sort((a, b) => Number(b.name === preferred) - Number(a.name === preferred))
    files.value = folders.flatMap((folder) => folder.files
      .filter((name) => /\.(csv|txt|log)$/i.test(name))
      .map((name) => ({ name, dir: folder.name })))
    const available = new Set(items.value.map((item) => item.key))
    for (const key of checked) if (!available.has(key)) checked.delete(key)
  } catch {
    files.value = []
  }
}

function toggle(key) {
  if (checked.has(key)) checked.delete(key)
  else checked.add(key)
}

function remove(id) {
  deleteSnapshot(id)
  checked.delete(`S:${id}`)
  refresh()
  notice.value = '已删除快照'
}

function removeAll() {
  clearSnapshots()
  checked.clear()
  refresh()
  notice.value = '已清空全部快照'
}

/** 勾选多条 → 加载数据 → 弹出会话对比页面 */
async function startCompare() {
  if (!canCompare.value) return
  const sets = []
  let failed = 0
  for (const item of items.value) {
    if (!checked.has(item.key)) continue
    if (item.type === 'snapshot') {
      sets.push({ key: item.key, name: item.name, channels: item.raw.channels })
    } else {
      const loaded = await readDataFile(item.raw.dir, item.raw.name)
      const parsed = loaded ? parseSnapshotCsv(loaded.content, loaded.name) : null
      if (parsed) sets.push({ key: item.key, name: parsed.name, channels: parsed.channels })
      else failed++
    }
  }
  if (!sets.length) { notice.value = '没有可对比的数据，请检查所选文件'; return }
  resultSets.value = sets
  stage.value = 'result'
  selectedChannel.value = ''
  notice.value = failed ? `有 ${failed} 个文件无法解析，已跳过` : ''
  await nextTick()
  resize()
  draw()
}

function backToList() {
  stage.value = 'list'
}

/** 所有数据集的同名通道（出现在全部数据集里的通道） */
const sharedChannels = computed(() => {
  const sets = resultSets.value
  if (!sets.length) return []
  let names = new Set(sets[0].channels.map((c) => c.name))
  for (const s of sets.slice(1)) {
    const next = new Set(s.channels.map((c) => c.name))
    names = new Set([...names].filter((n) => next.has(n)))
  }
  return [...names]
})

watch(sharedChannels, (list) => {
  if (!list.includes(selectedChannel.value)) selectedChannel.value = list[0] || ''
}, { immediate: true })

const currentChannels = computed(() => {
  const name = selectedChannel.value
  if (!name) return []
  return resultSets.value.map((s) => ({
    name: s.name,
    channel: s.channels.find((c) => c.name === name),
  })).filter((x) => x.channel)
})

const rows = computed(() => sharedChannels.value.map((name) => {
  const stats = resultSets.value.map((s) => {
    const ch = s.channels.find((c) => c.name === name)
    return ch ? statsOf(ch.values) : null
  })
  const freqs = resultSets.value.map((s) => {
    const ch = s.channels.find((c) => c.name === name)
    return ch && ch.values.length > 32 ? dominantFrequency(ch) : 0
  })
  return { name, stats, freqs }
}))

function token(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

function resize() {
  if (!host.value || !canvas.value) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = host.value.clientWidth
  const h = host.value.clientHeight
  canvas.value.width = Math.round(w * dpr)
  canvas.value.height = Math.round(h * dpr)
  canvas.value.style.width = `${w}px`
  canvas.value.style.height = `${h}px`
  draw()
}

function draw() {
  if (!canvas.value || stage.value !== 'result') return
  const ctx = canvas.value.getContext('2d')
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = canvas.value.width / dpr
  const h = canvas.value.height / dpr
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const pad = { l: 52, r: 14, t: 14, b: 26 }
  const plotW = w - pad.l - pad.r
  const plotH = h - pad.t - pad.b
  const dim = token('--dim', '#8494a6')
  const grid = token('--grid', '#1e2833')
  const series = currentChannels.value

  if (!series.length || plotW <= 0 || plotH <= 0) {
    ctx.fillStyle = dim
    ctx.font = '14px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('所选数据没有同名通道，无法叠加对比', w / 2, h / 2)
    return
  }

  let min = Infinity, max = -Infinity, tMax = 0
  for (const { channel } of series) {
    for (const v of channel.values) {
      if (Number.isFinite(v)) { min = Math.min(min, v); max = Math.max(max, v) }
    }
    if (channel.time.length) tMax = Math.max(tMax, channel.time[channel.time.length - 1])
  }
  if (!Number.isFinite(min)) { min = 0; max = 1 }
  if (max - min < 1e-9) { max = min + 1 }
  const span = max - min
  min -= span * 0.08
  max += span * 0.08
  tMax = tMax || 1

  const durationOf = (ch) => (ch.time.length ? ch.time[ch.time.length - 1] - ch.time[0] : 1) || 1
  const xOf = (ch, t) => alignMode.value === 'normalized'
    ? pad.l + ((t - (ch.time[0] || 0)) / durationOf(ch)) * plotW
    : pad.l + (t / tMax) * plotW
  const x = (t) => pad.l + (t / tMax) * plotW
  const y = (v) => pad.t + plotH - ((v - min) / (max - min)) * plotH

  ctx.strokeStyle = grid
  ctx.lineWidth = 1
  ctx.fillStyle = dim
  ctx.font = '11px ui-monospace, monospace'
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (let i = 0; i <= 4; i++) {
    const v = min + ((max - min) * i) / 4
    const yy = y(v)
    ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(w - pad.r, yy); ctx.stroke()
    ctx.fillText(formatNumber(v, 2), pad.l - 6, yy)
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  for (let i = 0; i <= 5; i++) {
    const xx = x((tMax * i) / 5)
    ctx.beginPath(); ctx.moveTo(xx, pad.t); ctx.lineTo(xx, pad.t + plotH); ctx.stroke()
    ctx.fillText(alignMode.value === 'normalized' ? `${i * 20}%` : `${(tMax * i / 5).toFixed(1)}s`, xx, pad.t + plotH + 6)
  }

  const palette = ['#ccff00', '#ff4d2e', '#00d9ff', '#b388ff', '#ffb703', '#43e97b', '#ff6b9d', '#8ecae6']
  series.forEach(({ channel }, index) => {
    const gaps = findGaps(channel.time, channel.values)
    ctx.fillStyle = palette[index % palette.length]
    ctx.globalAlpha = 0.14
    for (const [start, end] of gaps) {
      const x1 = Math.max(pad.l, xOf(channel, start))
      const x2 = Math.min(w - pad.r, xOf(channel, end))
      if (x2 > x1) ctx.fillRect(x1, pad.t, x2 - x1, plotH)
    }
    ctx.strokeStyle = palette[index % palette.length]
    ctx.lineWidth = 1.8
    ctx.globalAlpha = 0.9
    ctx.beginPath()
    let started = false
    let gapIndex = 0
    const step = Math.max(1, Math.floor(channel.values.length / Math.max(1, plotW * 2)))
    for (let i = 0; i < channel.values.length; i += step) {
      while (gapIndex < gaps.length && channel.time[i] >= gaps[gapIndex][1]) {
        started = false
        gapIndex++
      }
      if (gapIndex < gaps.length && channel.time[i] > gaps[gapIndex][0]) continue
      const v = channel.values[i]
      if (!Number.isFinite(v)) { started = false; continue }
      const px = xOf(channel, channel.time[i])
      const py = y(v)
      if (!started) { ctx.moveTo(px, py); started = true } else ctx.lineTo(px, py)
    }
    ctx.stroke()
    ctx.globalAlpha = 1
  })

  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
  ctx.font = '12px sans-serif'
  series.forEach(({ name }, index) => {
    ctx.fillStyle = palette[index % palette.length]
    ctx.fillText(`${index + 1} · ${name}`, pad.l + 6, pad.t + 6 + index * 16)
  })
}

onMounted(() => {
  refresh()
  if (typeof ResizeObserver !== 'undefined' && host.value) {
    ro = new ResizeObserver(resize)
    ro.observe(host.value)
  }
  window.addEventListener('resize', resize)
})

onBeforeUnmount(() => {
  ro?.disconnect()
  window.removeEventListener('resize', resize)
})

watch([selectedChannel, alignMode, resultSets], () => {
  if (stage.value === 'result') requestAnimationFrame(draw)
}, { deep: false })

const fmt = (v, d = 3) => formatNumber(v, d)
</script>

<template>
  <div class="page">
    <!-- 第一阶段：文件/快照选择列表 -->
    <div v-if="stage === 'list'" class="picker">
      <div class="toolbar panel">
        <span class="heading">会话对比 · 选择数据</span>
        <span class="badge neutral">已选 {{ checkedCount }} 项</span>
        <span class="spacer" />
        <button @click="refresh">刷新</button>
        <button @click="removeAll" :disabled="!snapshots.length">清空快照</button>
        <button class="primary" :disabled="!canCompare" @click="startCompare">开始对比</button>
      </div>

      <div class="pick-body panel">
        <div class="pick-head">
          <span class="heading">勾选要对比的快照或数据文件（可多选）</span>
          <span class="muted small">快照来自本机保存，数据文件来自当前车辆文件夹</span>
        </div>
        <div class="pick-list">
          <label v-for="item in items" :key="item.key" class="pick-item" :class="{ checked: checked.has(item.key) }">
            <input type="checkbox" :checked="checked.has(item.key)" @change="toggle(item.key)">
            <span class="pick-kind" :class="item.type">{{ item.type === 'snapshot' ? '快照' : '文件' }}</span>
            <span class="pick-name">{{ item.name }}</span>
            <span class="muted small">{{ item.meta }}</span>
            <button v-if="item.type === 'snapshot'" class="mini danger" @click.stop.prevent="remove(item.raw.id)">删除</button>
          </label>
          <p v-if="!items.length" class="hint">暂无快照或数据文件。请在数据曲线页点「存为对比快照」，或先启用车辆档案。</p>
        </div>
        <p v-if="notice" class="hint">{{ notice }}</p>
      </div>
    </div>

    <!-- 第二阶段：对比结果页面 -->
    <div v-else class="result">
      <div class="toolbar panel">
        <button @click="backToList">← 返回选择</button>
        <span class="heading">曲线对比</span>
        <span class="badge neutral">{{ resultSets.length }} 组数据</span>
        <span class="spacer" />
        <span class="muted small">对齐</span>
        <button :class="{ active: alignMode === 'absolute' }" @click="alignMode = 'absolute'">绝对时间</button>
        <button :class="{ active: alignMode === 'normalized' }" @click="alignMode = 'normalized'">归一化</button>
        <span class="muted small">阴影表示数据缺口</span>
      </div>

      <div class="result-body">
        <div class="chart panel">
          <div class="chart-head">
            <span class="heading">叠加曲线 · {{ selectedChannel || '—' }}</span>
            <span class="spacer" />
            <select v-model="selectedChannel" class="channel-select">
              <option v-for="name in sharedChannels" :key="name" :value="name">{{ name }}</option>
            </select>
          </div>
          <div ref="host" class="chart-host">
            <canvas ref="canvas" />
          </div>
        </div>

        <div class="table-box panel">
          <div class="box-head"><span class="heading">同名通道统计差异</span></div>
          <div class="scroll">
            <table class="grid">
              <thead>
                <tr>
                  <th>通道</th>
                  <th v-for="(s, i) in resultSets" :key="s.key">{{ i + 1 }} 均值</th>
                  <th v-for="(s, i) in resultSets" :key="`p${s.key}`">{{ i + 1 }} 峰峰值</th>
                  <th v-for="(s, i) in resultSets" :key="`f${s.key}`">{{ i + 1 }} 主频</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in rows" :key="row.name" :class="{ active: row.name === selectedChannel }" @click="selectedChannel = row.name">
                  <td><b>{{ row.name }}</b></td>
                  <td v-for="(st, i) in row.stats" :key="`m${i}`" class="mono">{{ st ? fmt(st.mean) : '—' }}</td>
                  <td v-for="(st, i) in row.stats" :key="`k${i}`" class="mono">{{ st ? fmt(st.max - st.min) : '—' }}</td>
                  <td v-for="(f, i) in row.freqs" :key="`h${i}`" class="mono">{{ f ? `${f.toFixed(2)} Hz` : '—' }}</td>
                </tr>
                <tr v-if="!rows.length">
                  <td :colspan="1 + resultSets.length * 3" class="muted small">所选数据没有同名通道，无法对比。</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.picker, .result { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 0.5625rem; }
.toolbar {
  display: flex; align-items: center; gap: 0.375rem;
  padding: 0.25rem 0.5625rem; flex: none; flex-wrap: wrap;
}
.pick-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.pick-head { display: flex; flex-direction: column; gap: 0.1rem; padding: 0.5rem 0.75rem; border-bottom: 1px solid var(--line); flex: none; }
.pick-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0.375rem 0.5rem; display: flex; flex-direction: column; gap: 0.25rem; }
.pick-item {
  display: flex; align-items: center; gap: 0.5rem; padding: 0.4rem 0.5rem;
  border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2);
  cursor: pointer; font-size: 0.9375rem;
}
.pick-item.checked { border-color: var(--accent); background: rgba(204, 255, 0, 0.06); }
.pick-item input { width: 1rem; height: 1rem; flex: none; accent-color: var(--accent); }
.pick-kind { font-size: 0.75rem; padding: 0.05rem 0.35rem; border-radius: var(--radius-pill); flex: none; }
.pick-kind.snapshot { background: rgba(204, 255, 0, 0.14); color: var(--accent); }
.pick-kind.file { background: rgba(0, 217, 255, 0.14); color: #00d9ff; }
.pick-name { font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mini { font-size: 0.75rem; padding: 0.1rem 0.4rem; }
.mini.danger { color: var(--error); }
.hint { color: var(--dim); font-size: 0.8125rem; padding: 0.35rem 0.5rem; margin: 0; }

.result-body { flex: 1; min-height: 0; display: grid; grid-template-rows: minmax(14rem, 1fr) minmax(10rem, 0.8fr); gap: 0.5625rem; }
.chart { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.chart-head { display: flex; align-items: center; gap: 0.5rem; padding: 0.25rem 0.5rem; border-bottom: 1px solid var(--line); flex: none; }
.channel-select { margin-left: auto; min-width: 10rem; }
.chart-host { flex: 1; min-height: 0; overflow: hidden; }
.chart-host canvas { display: block; }
.table-box { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.box-head { padding: 0.375rem 0.625rem; border-bottom: 1px solid var(--line); flex: none; }
.scroll { flex: 1; overflow: auto; min-height: 0; }
.scroll table { border: 0; }
.scroll th { position: sticky; top: 0; z-index: 1; }
tr { cursor: pointer; }
tr.active { background: rgba(204, 255, 0, 0.06); }
@media (max-width: 1100px) { .result-body { grid-template-rows: 1fr 1fr; } }
</style>
