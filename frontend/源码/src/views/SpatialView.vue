<script setup>
/** 空间轨迹：从 GPS 通道绘制行驶轨迹，按速度着色。 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { buffers, downloadBlob, meta, tick, timestampTag } from '../store'
import { valueAt, statsOf } from '../dsp'

const canvas = ref(null)
const host = ref(null)
const colorBy = ref('speed')
const showGrid = ref(true)
const notice = ref('')
let ro = null
let frame = 0

function findChannel(patterns) {
  return meta.channels.find((c) => patterns.some((p) => p.test(c.name)))
}

const gps = computed(() => {
  tick.value
  const lat = findChannel([/纬|lat/i])
  const lon = findChannel([/经|lon|lng/i])
  const speed = findChannel([/速度|车速|speed|velocity/i])
  if (!lat || !lon) return null
  const a = buffers.get(lat.id)
  const b = buffers.get(lon.id)
  if (!a?.time.length || !b?.time.length) return null

  // 以时间较短者为准，按时间对齐插值
  const primary = a.time.length <= b.time.length ? a : b
  const other = primary === a ? b : a
  const points = []
  const n = Math.min(primary.time.length, 6000)
  const step = Math.max(1, Math.floor(primary.time.length / n))
  for (let i = 0; i < primary.time.length; i += step) {
    const t = primary.time[i]
    // primary 是 a 时代表纬度，是 b 时代表经度，取值要与通道对应
    const latVal = primary === a ? primary.values[i] : valueAt(other, t)
    const lonVal = primary === b ? primary.values[i] : valueAt(other, t)
    if (!Number.isFinite(latVal) || !Number.isFinite(lonVal)) continue
    const v = speed ? valueAt(buffers.get(speed.id), t) : NaN
    points.push({ t, lat: latVal, lon: lonVal, speed: v })
  }
  return points
})

const stats = computed(() => {
  const p = gps.value
  if (!p || p.length < 2) return null
  const lats = p.map((q) => q.lat)
  const lons = p.map((q) => q.lon)
  const speeds = p.map((q) => q.speed).filter(Number.isFinite)
  // 粗略里程：经纬度差按 111 km/度 估算
  let dist = 0
  for (let i = 1; i < p.length; i++) {
    const dy = (p[i].lat - p[i - 1].lat) * 111000
    const dx = (p[i].lon - p[i - 1].lon) * 111000 * Math.cos((p[i].lat * Math.PI) / 180)
    dist += Math.hypot(dx, dy)
  }
  return {
    points: p.length,
    distance: dist,
    lat: statsOf(lats),
    lon: statsOf(lons),
    speed: speeds.length ? statsOf(speeds) : null,
    duration: p[p.length - 1].t - p[0].t,
  }
})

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
  if (!canvas.value) return
  const ctx = canvas.value.getContext('2d')
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = canvas.value.width / dpr
  const h = canvas.value.height / dpr
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const dim = token('--dim', '#8494a6')
  const grid = token('--grid', '#1e2833')
  const accent = token('--accent', '#ccff00')
  const accent3 = token('--accent-3', '#00d9ff')
  const accent2 = token('--accent-2', '#ff4d2e')

  const points = gps.value
  if (!points || points.length < 2) {
    ctx.fillStyle = dim
    ctx.font = '14px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('未检测到 GPS 经纬度通道', w / 2, h / 2)
    ctx.font = '12px sans-serif'
    ctx.fillText('连接设备或载入演示会话后，轨迹会显示在这里', w / 2, h / 2 + 24)
    return
  }

  const pad = { l: 56, r: 20, t: 20, b: 32 }
  const plotW = w - pad.l - pad.r
  const plotH = h - pad.t - pad.b
  const latVals = points.map((p) => p.lat)
  const lonVals = points.map((p) => p.lon)
  let latMin = Math.min(...latVals)
  let latMax = Math.max(...latVals)
  let lonMin = Math.min(...lonVals)
  let lonMax = Math.max(...lonVals)
  // 保持等比，避免轨迹被拉伸
  const latSpan = Math.max(latMax - latMin, 1e-7)
  const lonSpan = Math.max(lonMax - lonMin, 1e-7)
  const scale = Math.min(plotW / lonSpan, plotH / latSpan) * 0.86
  const latMid = (latMin + latMax) / 2
  const lonMid = (lonMin + lonMax) / 2
  const x = (lon) => pad.l + plotW / 2 + (lon - lonMid) * scale
  const y = (lat) => pad.t + plotH / 2 - (lat - latMid) * scale

  // 网格
  if (showGrid.value) {
    ctx.strokeStyle = grid
    ctx.lineWidth = 1
    for (let i = 0; i <= 4; i++) {
      const xx = pad.l + (plotW * i) / 4
      const yy = pad.t + (plotH * i) / 4
      ctx.beginPath(); ctx.moveTo(xx, pad.t); ctx.lineTo(xx, pad.t + plotH); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(w - pad.r, yy); ctx.stroke()
    }
  }

  // 速度范围用于着色
  const speeds = points.map((p) => p.speed).filter(Number.isFinite)
  const sMin = speeds.length ? Math.min(...speeds) : 0
  const sMax = speeds.length ? Math.max(...speeds) : 1
  const sSpan = sMax - sMin || 1

  // 轨迹（逐段着色）
  ctx.lineWidth = 2.4
  ctx.lineCap = 'round'
  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1]
    const p1 = points[i]
    if (colorBy.value === 'speed' && Number.isFinite(p1.speed)) {
      const ratio = (p1.speed - sMin) / sSpan
      ctx.strokeStyle = mixColor(accent3, accent2, ratio)
    } else {
      const ratio = i / points.length
      ctx.strokeStyle = mixColor(accent, accent3, ratio)
    }
    ctx.beginPath()
    ctx.moveTo(x(p0.lon), y(p0.lat))
    ctx.lineTo(x(p1.lon), y(p1.lat))
    ctx.stroke()
  }

  // 起点 / 终点
  const first = points[0]
  const last = points[points.length - 1]
  ctx.fillStyle = accent
  ctx.beginPath(); ctx.arc(x(first.lon), y(first.lat), 5, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = accent2
  ctx.beginPath(); ctx.arc(x(last.lon), y(last.lat), 5, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = token('--text', '#f1f5f9')
  ctx.font = '12px sans-serif'
  ctx.textAlign = 'left'
  ctx.fillText('起点', x(first.lon) + 8, y(first.lat) + 4)
  ctx.fillText('终点', x(last.lon) + 8, y(last.lat) + 4)

  // 坐标轴标注
  ctx.fillStyle = dim
  ctx.font = '11px ui-monospace, monospace'
  ctx.textAlign = 'center'
  ctx.fillText(`经度 ${lonMin.toFixed(6)} ~ ${lonMax.toFixed(6)}`, pad.l + plotW / 2, h - 8)
  ctx.save()
  ctx.translate(14, pad.t + plotH / 2)
  ctx.rotate(-Math.PI / 2)
  ctx.fillText(`纬度 ${latMin.toFixed(6)} ~ ${latMax.toFixed(6)}`, 0, 0)
  ctx.restore()
}

function mixColor(a, b, t) {
  const parse = (c) => {
    const s = c.replace('#', '')
    const n = parseInt(s.length === 3 ? s.split('').map((x) => x + x).join('') : s, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const ca = parse(a)
  const cb = parse(b)
  const k = Math.max(0, Math.min(1, t))
  return `rgb(${Math.round(ca[0] + (cb[0] - ca[0]) * k)},${Math.round(ca[1] + (cb[1] - ca[1]) * k)},${Math.round(ca[2] + (cb[2] - ca[2]) * k)})`
}

function exportTrack() {
  const p = gps.value
  if (!p?.length) { notice.value = '没有轨迹可导出'; return }
  const lines = ['time_s,latitude,longitude,speed']
  p.forEach((q) => lines.push(`${q.t.toFixed(4)},${q.lat.toFixed(8)},${q.lon.toFixed(8)},${Number.isFinite(q.speed) ? q.speed.toFixed(4) : ''}`))
  downloadBlob(lines.join('\r\n'), `车辆测试-轨迹-${meta.fields.session || '会话'}-${timestampTag()}.csv`, 'text/csv;charset=utf-8')
  notice.value = `已导出 ${p.length} 个轨迹点`
}

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && host.value) {
    ro = new ResizeObserver(resize)
    ro.observe(host.value)
  }
  window.addEventListener('resize', resize)
  resize()
  frame = requestAnimationFrame(function loop() {
    draw()
    frame = requestAnimationFrame(loop)
  })
})

onBeforeUnmount(() => {
  ro?.disconnect()
  window.removeEventListener('resize', resize)
  cancelAnimationFrame(frame)
})

watch([gps, colorBy, showGrid], () => requestAnimationFrame(draw))
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">空间轨迹</span>
      <span class="badge" :class="gps ? 'good' : 'neutral'">{{ gps ? `${gps.length} 个点` : '无 GPS 数据' }}</span>
      <span class="spacer" />
      <span class="muted small">着色</span>
      <button :class="{ active: colorBy === 'speed' }" @click="colorBy = 'speed'">速度</button>
      <button :class="{ active: colorBy === 'time' }" @click="colorBy = 'time'">时间</button>
      <button :class="{ active: showGrid }" @click="showGrid = !showGrid">网格</button>
      <button @click="exportTrack">导出轨迹 CSV</button>
    </div>

    <div class="body">
      <div ref="host" class="stage panel cut">
        <canvas ref="canvas" />
      </div>
      <aside class="side panel">
        <span class="heading section">轨迹统计</span>
        <dl v-if="stats" class="kv">
          <dt>里程</dt><dd class="mono accent">{{ (stats.distance / 1000).toFixed(3) }} km</dd>
          <dt>时长</dt><dd class="mono">{{ stats.duration.toFixed(1) }} s</dd>
          <dt>轨迹点</dt><dd class="mono">{{ stats.points }}</dd>
          <dt>最低纬度</dt><dd class="mono">{{ stats.lat.min.toFixed(6) }}°</dd>
          <dt>最高纬度</dt><dd class="mono">{{ stats.lat.max.toFixed(6) }}°</dd>
          <dt>最低经度</dt><dd class="mono">{{ stats.lon.min.toFixed(6) }}°</dd>
          <dt>最高经度</dt><dd class="mono">{{ stats.lon.max.toFixed(6) }}°</dd>
          <dt>速度峰值</dt><dd class="mono">{{ stats.speed ? stats.speed.max.toFixed(2) : '—' }}</dd>
          <dt>速度均值</dt><dd class="mono">{{ stats.speed ? stats.speed.mean.toFixed(2) : '—' }}</dd>
        </dl>
        <p v-else class="hint">未检测到 GPS 通道。通道名含「纬度/经度」或 lat/lon 即可自动接入。</p>

        <div class="divider" />
        <span class="heading section">图例</span>
        <div class="legend">
          <div v-if="colorBy === 'speed' && stats?.speed" class="gradient" />
          <div v-if="colorBy === 'speed' && stats?.speed" class="legend-labels">
            <span>{{ stats.speed.min.toFixed(1) }}</span>
            <span>{{ stats.speed.max.toFixed(1) }}</span>
          </div>
          <div v-else class="time-legend">
            <i class="start" /> 起点
            <i class="end" /> 终点
          </div>
          <div class="legend-labels">
            <span class="start-dot">● 起点</span>
            <span class="end-dot">● 终点</span>
          </div>
        </div>
        <p v-if="notice" class="hint">{{ notice }}</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.page { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 0.5625rem; }
.toolbar { display: flex; align-items: center; gap: 0.375rem; padding: 0.25rem 0.5625rem; flex: none; flex-wrap: wrap; }
.body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 16rem; gap: 0.5625rem; }
.stage { min-height: 0; overflow: hidden; }
.stage canvas { display: block; }
.side { padding: 0.5rem 0.625rem; overflow-y: auto; min-height: 0; }
.section { display: block; margin-bottom: 0.5rem; }
.kv { display: grid; grid-template-columns: 5.5rem 1fr; gap: 0.25rem 0.375rem; margin: 0; font-size: 0.875rem; }
.kv dt { color: var(--dim); }
.kv dd { margin: 0; font-weight: 600; text-align: right; }
.kv dd.accent { color: var(--accent); font-size: 1rem; }
.divider { height: 1px; background: var(--line); margin: 0.75rem 0 0.5rem; }
.legend { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8125rem; }
.gradient { height: 8px; border-radius: 99px; background: linear-gradient(90deg, var(--accent-3), var(--accent-2)); }
.legend-labels { display: flex; justify-content: space-between; color: var(--dim); }
.time-legend { display: flex; align-items: center; gap: 0.375rem; }
.time-legend i { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.time-legend i.start { background: var(--accent); }
.time-legend i.end { background: var(--accent-2); margin-left: 0.5rem; }
.start-dot { color: var(--accent); }
.end-dot { color: var(--accent-2); }
.hint { color: var(--dim); font-size: 0.8125rem; margin: 0.5rem 0 0; }
@media (max-width: 1000px) { .body { grid-template-columns: 1fr; } }
</style>
