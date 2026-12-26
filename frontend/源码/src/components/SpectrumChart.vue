<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  freqs: { type: Object, default: null },
  mags: { type: Object, default: null },
  themeKey: { type: String, default: 'light' },
  peak: { type: Number, default: 0 },
  unit: { type: String, default: '' },
  /** 显示频率上限，0 表示用数据自身的最高频点 */
  fMax: { type: Number, default: 0 },
})

const host = ref(null)
const canvas = ref(null)
let observer = null
let ctx = null

function readToken(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function niceStep(span, ticks) {
  if (!(span > 0)) return 1
  const raw = span / Math.max(1, ticks)
  const power = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / power
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return mult * power
}

function freqLabel(value, step) {
  const digits = Math.max(0, Math.min(4, Math.ceil(-Math.log10(step))))
  return value.toFixed(digits)
}

function draw() {
  if (!canvas.value || !host.value) return
  const width = Math.max(120, host.value.clientWidth)
  const height = Math.max(120, host.value.clientHeight)
  const dpr = window.devicePixelRatio || 1
  if (canvas.value.width !== Math.round(width * dpr) || canvas.value.height !== Math.round(height * dpr)) {
    canvas.value.width = Math.round(width * dpr)
    canvas.value.height = Math.round(height * dpr)
    canvas.value.style.width = `${width}px`
    canvas.value.style.height = `${height}px`
  }
  ctx = canvas.value.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  const plot = readToken('--plot')
  const grid = readToken('--grid')
  const text = readToken('--text')
  const secondary = readToken('--dim')
  const accent = readToken('--accent')
  const line = readToken('--line')

  ctx.fillStyle = plot
  ctx.fillRect(0, 0, width, height)

  const pad = { left: 58, right: 16, top: 26, bottom: 30 }
  const w = width - pad.left - pad.right
  const h = height - pad.top - pad.bottom
  if (w <= 10 || h <= 10) return

  const freqs = props.freqs
  const mags = props.mags
  const empty = !freqs || !mags || !freqs.length
  const dataMax = empty ? 1 : freqs[freqs.length - 1]
  // 低频工况下主频离奈奎斯特很远，全频段显示会把所有成分挤到最左边
  const fMax = props.fMax > 0 ? Math.min(props.fMax, dataMax) : dataMax
  let mMax = 0
  if (!empty) {
    for (let i = 1; i < mags.length; i++) {
      if (freqs[i] > fMax) break
      if (mags[i] > mMax) mMax = mags[i]
    }
  }
  if (mMax <= 0) mMax = 1

  const mapX = (f) => pad.left + (f / (fMax || 1)) * w
  const mapY = (m) => pad.top + h - (m / (mMax * 1.1)) * h

  // 网格
  ctx.strokeStyle = grid
  ctx.globalAlpha = 0.33
  ctx.lineWidth = 1
  ctx.beginPath()
  for (let i = 0; i <= 4; i++) {
    const y = Math.round(pad.top + (h / 4) * i) + 0.5
    ctx.moveTo(pad.left, y)
    ctx.lineTo(pad.left + w, y)
  }
  for (let i = 0; i <= 5; i++) {
    const x = Math.round(pad.left + (w / 5) * i) + 0.5
    ctx.moveTo(x, pad.top)
    ctx.lineTo(x, pad.top + h)
  }
  ctx.stroke()
  ctx.globalAlpha = 1

  // 边框
  ctx.strokeStyle = line
  ctx.strokeRect(pad.left + 0.5, pad.top + 0.5, w - 1, h - 1)

  // 曲线
  if (!empty) {
    ctx.beginPath()
    ctx.strokeStyle = accent
    ctx.shadowColor = accent
    ctx.shadowBlur = 12
    ctx.lineWidth = 2.2
    ctx.lineJoin = 'round'
    const step = Math.max(1, Math.floor(mags.length / (w * 1.5)))
    let started = false
    for (let i = 1; i < mags.length; i += step) {
      if (freqs[i] > fMax) break
      const x = mapX(freqs[i])
      const y = mapY(mags[i])
      if (!started) { ctx.moveTo(x, y); started = true } else ctx.lineTo(x, y)
    }
    ctx.stroke()
    ctx.shadowBlur = 0
  }

  // 峰值标记
  if (props.peak > 0 && props.peak <= fMax && !empty) {
    const x = mapX(props.peak)
    ctx.save()
    ctx.strokeStyle = secondary
    ctx.setLineDash([4, 3])
    ctx.beginPath()
    ctx.moveTo(x, pad.top)
    ctx.lineTo(x, pad.top + h)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = text
    ctx.font = "12px 'Microsoft YaHei UI',sans-serif"
    ctx.textAlign = x > pad.left + w - 60 ? 'right' : 'left'
    ctx.fillText(`${props.peak.toFixed(2)} Hz`, x + (ctx.textAlign === 'left' ? 5 : -5), pad.top + 12)
  }

  // 轴标签
  ctx.fillStyle = secondary
  ctx.font = "11px 'Microsoft YaHei UI',sans-serif"
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (let i = 0; i <= 4; i++) {
    const value = (mMax * 1.1 * (4 - i)) / 4
    ctx.fillText(value.toFixed(2), pad.left - 6, pad.top + (h / 4) * i)
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  const xStep = niceStep(fMax, 5)
  const xStart = Math.ceil(0 / xStep) * xStep
  for (let f = xStart; f <= fMax + 1e-9; f += xStep) {
    ctx.fillText(freqLabel(f, xStep), mapX(f), pad.top + h + 5)
  }

  // 标题
  ctx.fillStyle = text
  ctx.font = "13px 'Microsoft YaHei UI',sans-serif"
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(`幅值谱${props.unit ? `  [${props.unit}]` : ''}`, width / 2, pad.top / 2 + 2)

  if (empty) {
    ctx.fillStyle = secondary
    ctx.font = "13px 'Microsoft YaHei UI',sans-serif"
    ctx.fillText('数据不足，无法计算频谱', width / 2, pad.top + h / 2)
  }
}

watch(() => [props.freqs, props.mags, props.peak, props.themeKey, props.fMax], () => draw())

onMounted(() => {
  draw()
  observer = new ResizeObserver(() => draw())
  if (host.value) observer.observe(host.value)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div ref="host" class="spectrum">
    <canvas ref="canvas" />
  </div>
</template>

<style scoped>
.spectrum { width: 100%; height: 100%; min-height: 8rem; overflow: hidden; }
canvas { display: block; }
</style>
