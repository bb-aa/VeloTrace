<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { buffers, signal } from '../store'
import { chartHeight, drawChart } from '../chart'

const props = defineProps({
  tracks: { type: Array, required: true },
  mode: { type: String, default: 'stack' },
  windowSec: { type: Number, default: 0 },
  cursor: { type: Number, default: NaN },
  themeKey: { type: String, default: 'light' },
  region: { type: Array, default: null },
  focus: { type: Number, default: NaN },
  showHint: { type: Boolean, default: true },
})

const emit = defineEmits(['seek', 'zoom', 'reset', 'hover'])

const host = ref(null)
const canvas = ref(null)

let ctx = null
let observer = null
let frame = null
let lastVersion = -1
let lastDraw = 0
let dirty = true
let tokens = null
let scale = 1
let lastLayout = []
let tMin = 0
let tMax = 1
let hoverT = NaN
let pointerDown = false

function readTokens() {
  const style = getComputedStyle(document.documentElement)
  const get = (name) => style.getPropertyValue(name).trim()
  scale = Number.parseFloat(get('--fs')) || 1
  tokens = {
    plot: get('--plot'),
    line: get('--line'),
    text: get('--text'),
    secondary: get('--dim'),
    grid: get('--grid'),
    gap: get('--gap'),
    accent: get('--accent'),
    'trace-1': get('--trace-1'),
    'trace-2': get('--trace-2'),
    'trace-3': get('--trace-3'),
    'trace-4': get('--trace-4'),
  }
}

function resize() {
  if (!host.value || !canvas.value) return
  const cssWidth = Math.max(80, host.value.clientWidth)
  const available = Math.max(80, host.value.clientHeight)
  const visible = props.tracks.filter((t) => t.visible !== false).length
  const cssHeight = chartHeight(visible || 1, available, props.mode, scale)
  const dpr = window.devicePixelRatio || 1

  const pixelWidth = Math.round(cssWidth * dpr)
  const pixelHeight = Math.round(cssHeight * dpr)
  // 尺寸没变就不要重设 canvas.width，那会清空画布并让每帧重绘变贵
  if (canvas.value.width === pixelWidth && canvas.value.height === pixelHeight) {
    dirty = true
    draw()
    return
  }

  canvas.value.style.width = `${cssWidth}px`
  canvas.value.style.height = `${cssHeight}px`
  canvas.value.width = pixelWidth
  canvas.value.height = pixelHeight
  ctx = canvas.value.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  dirty = true
  // 同步补一帧：隐藏窗口 / 后台标签页里 rAF 会被节流，只靠循环会一直空白
  draw()
}

function draw() {
  if (!ctx || !canvas.value) return
  const width = canvas.value.width / (window.devicePixelRatio || 1)
  const height = canvas.value.height / (window.devicePixelRatio || 1)
  if (!tokens) readTokens()
  const result = drawChart(ctx, {
    width,
    height,
    tracks: props.tracks,
    mode: props.mode,
    buffers,
    windowSec: props.windowSec,
    cursor: props.cursor,
    hover: hoverT,
    tokens,
    scale,
    region: props.region,
    focus: props.focus,
  })
  lastLayout = result.layout
  tMin = result.tMin
  tMax = result.tMax
}

function loop(timestamp) {
  frame = requestAnimationFrame(loop)
  if (signal.version !== lastVersion) {
    lastVersion = signal.version
    dirty = true
  }
  if (!dirty) return
  if (timestamp - lastDraw < 24) return
  lastDraw = timestamp
  dirty = false
  draw()
}

function plotRect() {
  const first = lastLayout.find((item) => item.plot)
  return first?.plot || null
}

function timeAt(event) {
  const rect = plotRect()
  if (!rect || !canvas.value) return NaN
  const box = canvas.value.getBoundingClientRect()
  const x = event.clientX - box.left
  if (x < rect.x || x > rect.x + rect.w) return NaN
  const ratio = (x - rect.x) / rect.w
  return tMin + ratio * (tMax - tMin)
}

function onMove(event) {
  const t = timeAt(event)
  if (!Number.isFinite(t)) {
    if (Number.isFinite(hoverT)) {
      hoverT = NaN
      dirty = true
      emit('hover', NaN)
    }
    return
  }
  hoverT = t
  dirty = true
  emit('hover', t)
}

function onLeave() {
  hoverT = NaN
  dirty = true
  emit('hover', NaN)
}

function onClick(event) {
  const t = timeAt(event)
  if (Number.isFinite(t)) emit('seek', t)
}

function onWheel(event) {
  const t = timeAt(event)
  emit('zoom', { direction: event.deltaY > 0 ? 1 : -1, at: Number.isFinite(t) ? t : NaN })
}

function onDoubleClick() {
  emit('reset')
}

// 尺寸相关：需要重建画布
watch(() => [props.tracks.length, props.mode, props.themeKey], () => {
  if (props.themeKey) readTokens()
  resize()
  dirty = true
})

// 只影响绘制内容：标记重绘即可
watch(() => [props.windowSec, props.cursor, props.region, props.focus], () => {
  dirty = true
})

watch(() => props.tracks.map((t) => t.visible).join(','), () => {
  resize()
  dirty = true
})

onMounted(() => {
  readTokens()
  resize()
  observer = new ResizeObserver(() => {
    resize()
    dirty = true
  })
  if (host.value) observer.observe(host.value)
  frame = requestAnimationFrame(loop)
})

onBeforeUnmount(() => {
  if (frame) cancelAnimationFrame(frame)
  observer?.disconnect()
})

defineExpose({ redraw: () => { resize(); dirty = true } })
</script>

<template>
  <div
    ref="host"
    class="chart-host"
    @pointermove="onMove"
    @pointerleave="onLeave"
    @click="onClick"
    @wheel.prevent="onWheel"
    @dblclick="onDoubleClick"
  >
    <canvas ref="canvas" class="chart-canvas" />
    <div v-if="showHint" class="chart-hint">滚轮缩放 · 单击定位游标 · 双击复位</div>
  </div>
</template>

<style scoped>
.chart-host {
  position: relative;
  width: 100%;
  height: 100%;
  /* 常驻预留滚动条槽位，否则「canvas 撑出滚动条 → 可用宽度变小 → 再撑出横向滚动条」会互相打架 */
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  background: var(--plot);
  cursor: crosshair;
}
.chart-canvas {
  display: block;
}
.chart-hint {
  position: absolute;
  right: 0.75rem;
  top: 0.25rem;
  font-size: 0.8125rem;
  color: var(--dim);
  pointer-events: none;
  opacity: 0.7;
}
</style>
