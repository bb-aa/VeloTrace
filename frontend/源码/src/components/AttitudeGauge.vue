<script setup>
/**
 * 人工地平仪（姿态球）：按 pitch / roll 实时绘制天空、地面、俯仰刻度与飞机符号。
 * 纯 Canvas 手绘，不依赖任何图表库；token 从 CSS 变量读取，跟随明/暗主题。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  pitch: { type: Number, default: 0 },
  roll: { type: Number, default: 0 },
  heading: { type: Number, default: NaN },
  themeKey: { type: String, default: 'dark' },
})

const host = ref(null)
const canvas = ref(null)
let ctx = null
let dpr = 1
let size = 0
let ro = null

function token(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

function resize() {
  if (!host.value || !canvas.value) return
  size = Math.max(104, Math.min(host.value.clientWidth, host.value.clientHeight))
  dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.value.width = Math.round(size * dpr)
  canvas.value.height = Math.round(size * dpr)
  canvas.value.style.width = `${size}px`
  canvas.value.style.height = `${size}px`
  ctx = canvas.value.getContext('2d')
  draw()
}

function draw() {
  if (!ctx || !size) return
  const S = size
  const C = S / 2
  const R = C - 5
  const accent = token('--accent', '#ccff00')
  const dim = token('--dim', '#8494a6')
  const surface = token('--surface', '#111720')
  const line = token('--line', '#232d39')

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, S, S)

  // 底盘
  ctx.beginPath()
  ctx.arc(C, C, R + 3, 0, Math.PI * 2)
  ctx.fillStyle = surface
  ctx.fill()

  ctx.save()
  ctx.beginPath()
  ctx.arc(C, C, R, 0, Math.PI * 2)
  ctx.clip()

  const pitch = Number.isFinite(props.pitch) ? Math.max(-85, Math.min(85, props.pitch)) : 0
  const roll = Number.isFinite(props.roll) ? props.roll : 0
  const pxPerDeg = R / 42
  const H = S * 2.4

  // 旋转 + 平移：机头上仰(pitch>0) → 地平线下移；右滚(roll>0) → 地平线逆时针
  ctx.save()
  ctx.translate(C, C)
  ctx.rotate((-roll * Math.PI) / 180)
  ctx.translate(0, pitch * pxPerDeg)

  const sky = ctx.createLinearGradient(0, -H, 0, 0)
  sky.addColorStop(0, '#0a2c55')
  sky.addColorStop(1, '#1d6fae')
  ctx.fillStyle = sky
  ctx.fillRect(-H, -H, H * 2, H)

  const ground = ctx.createLinearGradient(0, 0, 0, H)
  ground.addColorStop(0, '#7c4a1e')
  ground.addColorStop(1, '#35200f')
  ctx.fillStyle = ground
  ctx.fillRect(-H, 0, H * 2, H)

  // 地平线
  ctx.strokeStyle = 'rgba(255,255,255,0.96)'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(-H, 0)
  ctx.lineTo(H, 0)
  ctx.stroke()

  // 俯仰刻度
  ctx.font = `${Math.max(8, Math.round(S * 0.052))}px ui-monospace, monospace`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (let deg = -30; deg <= 30; deg += 10) {
    if (deg === 0) continue
    const y = -deg * pxPerDeg
    const half = deg % 20 === 0 ? R * 0.36 : R * 0.2
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.moveTo(-half, y)
    ctx.lineTo(half, y)
    ctx.stroke()
    ctx.fillStyle = 'rgba(255,255,255,0.9)'
    ctx.fillText(String(Math.abs(deg)), -half - R * 0.13, y)
    ctx.fillText(String(Math.abs(deg)), half + R * 0.13, y)
  }
  ctx.restore()

  // 固定飞机符号
  ctx.strokeStyle = accent
  ctx.lineWidth = Math.max(2.4, S * 0.022)
  ctx.lineCap = 'round'
  const wing = R * 0.36
  ctx.beginPath()
  ctx.moveTo(C - wing, C)
  ctx.lineTo(C - wing * 0.34, C)
  ctx.moveTo(C + wing * 0.34, C)
  ctx.lineTo(C + wing, C)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(C, C - R * 0.03)
  ctx.lineTo(C, C + R * 0.18)
  ctx.stroke()
  ctx.fillStyle = accent
  ctx.beginPath()
  ctx.arc(C, C, Math.max(1.8, S * 0.015), 0, Math.PI * 2)
  ctx.fill()

  ctx.restore()

  // 外圈
  ctx.strokeStyle = line
  ctx.lineWidth = 3
  ctx.beginPath()
  ctx.arc(C, C, R + 1, 0, Math.PI * 2)
  ctx.stroke()

  // 顶部固定指针
  ctx.fillStyle = accent
  ctx.beginPath()
  ctx.moveTo(C, 2)
  ctx.lineTo(C - Math.max(4, S * 0.035), 2 + Math.max(7, S * 0.06))
  ctx.lineTo(C + Math.max(4, S * 0.035), 2 + Math.max(7, S * 0.06))
  ctx.closePath()
  ctx.fill()

  // 横滚刻度弧
  ctx.save()
  ctx.translate(C, C)
  for (const deg of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
    const angle = ((deg - 90) * Math.PI) / 180
    const outer = R - 1
    const inner = R - (deg % 30 === 0 ? 13 : deg % 20 === 0 ? 10 : 7)
    ctx.strokeStyle = dim
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(Math.cos(angle) * outer, Math.sin(angle) * outer)
    ctx.lineTo(Math.cos(angle) * inner, Math.sin(angle) * inner)
    ctx.stroke()
  }
  ctx.restore()

  // 航向标注（可选）
  if (Number.isFinite(props.heading)) {
    ctx.fillStyle = dim
    ctx.font = `${Math.max(8, Math.round(S * 0.06))}px ui-monospace, monospace`
    ctx.textAlign = 'center'
    ctx.fillText(`${((props.heading % 360) + 360) % 360 | 0}°`, C, S - 6)
  }
}

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && host.value) {
    ro = new ResizeObserver(resize)
    ro.observe(host.value)
  }
  window.addEventListener('resize', resize)
  resize()
})

onBeforeUnmount(() => {
  ro?.disconnect()
  window.removeEventListener('resize', resize)
})

watch([() => props.pitch, () => props.roll, () => props.heading, () => props.themeKey], draw)
</script>

<template>
  <div ref="host" class="attitude-host">
    <canvas ref="canvas" class="attitude-canvas" />
  </div>
</template>

<style scoped>
.attitude-host {
  width: 100%;
  height: 100%;
  min-width: 104px;
  min-height: 104px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.attitude-canvas { display: block; }
</style>
