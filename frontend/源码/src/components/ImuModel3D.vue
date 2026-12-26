<script setup>
/**
 * 姿态传感器三维模型：Canvas 手绘 3D，随 roll/pitch/yaw 实时转动。
 * 两种模型：imu = IMU 传感器模块；bike = 山野自行车。
 * 鼠标拖拽旋转视角，滚轮缩放。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  box, cylinderX, project, renderFaces, renderGrid, renderAxes,
  alignedPose as computeAlignedPose, cameraMatrix, mul3,
} from '../model3d'

const props = defineProps({
  roll: { type: Number, default: 0 },
  pitch: { type: Number, default: 0 },
  yaw: { type: Number, default: 0 },
  model: { type: String, default: 'imu' },
  showGrid: { type: Boolean, default: true },
  showAxes: { type: Boolean, default: true },
  autoSpin: { type: Boolean, default: false },
  themeKey: { type: String, default: 'dark' },
  // 姿态对齐（对齐 D 盘参考版 ePath 三维页）
  mountDir: { type: Number, default: 0 },   // 安装角度（度），绕 Z 轴
  zeroPose: { type: Array, default: null }, // 归零姿态矩阵（3x3），null=未归零
  onZero: { type: Function, default: null },// 请求把当前姿态设为零位的回调
})

const host = ref(null)
const canvas = ref(null)
let ctx = null
let width = 0
let height = 0
let dpr = 1
let ro = null
let frame = 0
// 每帧读取最新姿态并重绘，保证模型始终跟随真实设备，不再用静止休眠判断。
// 但用帧率上限约束 rAF：之前全速重绘（实测 200fps）在高分辨率下把渲染进程和 GPU 跑满，
// 用户点击排不上主线程队列 → 表现为「看一段时间后完全无响应」。
let dirty = true
let lastDrawAt = 0
const MIN_FRAME_MS = 20   // 帧率上限约 50fps，防止 GPU 过载又不牺牲跟随性

// 视角（对齐 D 盘参考版的俯视斜角初始状态）
let azim = -38
let elev = -29
let zoom = 1
// 姿态平滑值
let curRoll = 0
let curPitch = 0
let curYaw = 0
// 拖拽
let dragging = false
let lastX = 0
let lastY = 0

function token(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

// ---- 几何缓存：模型是静态的，只在模型类型变化时重建一次 ----
// 之前每帧调用 buildBike() 会生成数百个面、上万个临时数组，60fps 下
// 每秒创建几十万个对象，GC 持续高压，长时间观看后必然卡顿。
let cachedModelKey = ''
let cachedFaces = []
function getFaces() {
  if (cachedModelKey !== props.model) {
    cachedModelKey = props.model
    cachedFaces = props.model === 'imu' ? buildImu() : buildBike()
  }
  return cachedFaces
}

// 主题色缓存：getComputedStyle 很贵，只在主题变化时读取一次
let cachedThemeKey = ''
let cachedGridColor = '#1e2833'
function gridColor() {
  if (cachedThemeKey !== props.themeKey) {
    cachedThemeKey = props.themeKey
    cachedGridColor = token('--grid', '#1e2833')
  }
  return cachedGridColor
}

/** 构建 ePath 采集板示意（对齐 D 盘参考版）：青绿 PCB + 金色排针 + 黑色芯片 + 状态灯 */
function buildImu() {
  const faces = []
  // PCB 底板（青绿）+ 底层暗面
  faces.push(...box(0, 0, 0, 2.05, 0.13, 3.12, '#087c80'))
  faces.push(...box(0, -0.08, 0, 2.01, 0.04, 3.08, '#064354'))
  // 主芯片 + 银色顶盖 + 米色标记点
  faces.push(...box(0, 0.1, 0, 1.02, 0.1, 1.06, '#111f31'))
  faces.push(...box(0, 0.16, 0, 0.76, 0.035, 0.8, '#39485b'))
  faces.push(...box(-0.29, 0.19, -0.29, 0.08, 0.02, 0.08, '#ede6c8'))
  // 两侧排针：金色针脚 + 银色针脚 + 青色接口
  for (const side of [-1, 1]) {
    for (let j = -5; j <= 5; j++) faces.push(...box(side * 0.9, 0.085, j * 0.245, 0.17, 0.04, 0.118, '#ecb854'))
    for (let j = -3; j <= 3; j++) faces.push(...box(side * 0.55, 0.105, j * 0.135, 0.115, 0.048, 0.06, '#bdced5'))
    for (let j = 0; j < 3; j++) faces.push(...box(side * (0.25 + j * 0.14), 0.08, 0.81, 0.032, 0.021, 0.55, '#45b4ac'))
  }
  // USB 接口 + 黑色接口 + 绿/蓝状态灯
  faces.push(...box(0, 0.16, 1.35, 0.83, 0.23, 0.46, '#afc4d1'))
  faces.push(...box(0, 0.16, 1.59, 0.64, 0.115, 0.02, '#07131f'))
  faces.push(...box(0, 0.12, -1.03, 0.93, 0.12, 0.47, '#192a39'))
  faces.push(...box(0.55, 0.12, -1.24, 0.11, 0.06, 0.17, '#7dffac'))
  faces.push(...box(-0.56, 0.12, -1.24, 0.11, 0.06, 0.17, '#39daff'))
  return faces
}

/** 在两点之间生成一根真正沿轴向的长方体杆（任意方向） */
function strut(a, b, thickness, color) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const dz = b[2] - a[2]
  const len = Math.hypot(dx, dy, dz) || 1
  const dir = [dx / len, dy / len, dz / len]
  // 选一个不与杆平行的参考向量，叉乘出正交基
  const ref = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const rx = dir[1] * ref[2] - dir[2] * ref[1]
  const ry = dir[2] * ref[0] - dir[0] * ref[2]
  const rz = dir[0] * ref[1] - dir[1] * ref[0]
  const rlen = Math.hypot(rx, ry, rz) || 1
  const right = [rx / rlen, ry / rlen, rz / rlen]
  const normal = [
    right[1] * dir[2] - right[2] * dir[1],
    right[2] * dir[0] - right[0] * dir[2],
    right[0] * dir[1] - right[1] * dir[0],
  ]
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
  const h = thickness / 2
  const halfLen = len / 2
  const corners = []
  for (const along of [-1, 1]) {
    for (const side of [-1, 1]) {
      for (const up of [-1, 1]) {
        corners.push([
          mid[0] + dir[0] * along * halfLen + right[0] * side * h + normal[0] * up * h,
          mid[1] + dir[1] * along * halfLen + right[1] * side * h + normal[1] * up * h,
          mid[2] + dir[2] * along * halfLen + right[2] * side * h + normal[2] * up * h,
        ])
      }
    }
  }
  // 顶点索引：0=(-,-,-) 1=(-,-,+) 2=(-,+,-) 3=(-,+,+) 4=(+,-,-) 5=(+,-,+) 6=(+,+,-) 7=(+,+,+)
  const sides = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]
  return sides.map((idx) => ({ verts: idx.map((i) => corners[i]), color }))
}

/** 构建山野自行车：越野山地车造型，真实配色 + 完整车架/传动/刹车细节 */
function buildBike() {
  const faces = []
  const frame = '#2f8fd6'         // 车架主色：山地蓝
  const frameDark = '#1f6ea8'     // 车架暗部
  const accent = '#ff6b2c'        // 点缀：橙色
  const metal = '#c2ccd6'         // 银色金属件
  const darkMetal = '#5d6b78'     // 深色金属件
  const tire = '#15191f'          // 轮胎：近黑
  const rim = '#d7dee6'           // 轮圈：亮银
  const saddle = '#20262d'        // 座垫：黑
  const frontZ = 1.22
  const rearZ = -1.2
  const axleY = -0.8
  const radius = 0.68

  // 车轮：越野粗胎 + 亮银轮圈 + 花鼓 + 密集辐条（16 根）
  for (const z of [frontZ, rearZ]) {
    faces.push(...cylinderX(0, axleY, z, radius, 0.2, tire, 20))
    faces.push(...cylinderX(0, axleY, z, radius * 0.9, 0.22, rim, 20))
    faces.push(...cylinderX(0, axleY, z, radius * 0.78, 0.16, '#46525e', 18))
    faces.push(...cylinderX(0, axleY, z, 0.11, 0.26, darkMetal))
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2
      const y = axleY + Math.cos(a) * radius * 0.5
      const zz = z + Math.sin(a) * radius * 0.5
      faces.push(...box(0, y, zz, 0.2, 0.022, 0.022, metal))
    }
    // 胎纹块：沿圆周排布的小凸起，强化越野胎观感
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2
      const y = axleY + Math.cos(a) * radius
      const zz = z + Math.sin(a) * radius
      faces.push(...box(0, y, zz, 0.24, 0.06, 0.06, '#232a33'))
    }
  }

  // 车架关键点：五通、座管顶、头管上下、前后轴
  const bb = [0, -0.34, -0.16]         // 五通
  const seatTop = [0, 0.5, -0.66]      // 座管顶
  const headTop = [0, 0.62, 0.7]       // 头管顶
  const headLow = [0, 0.16, 0.86]      // 头管底
  const rearAxle = [0, axleY, rearZ]
  const frontAxle = [0, axleY, frontZ]

  // 主三角（较粗的管径，山地车感）
  faces.push(...strut(bb, seatTop, 0.13, frame))             // 座管
  faces.push(...strut(seatTop, headTop, 0.12, frame))        // 上管
  faces.push(...strut(headLow, bb, 0.15, frameDark))         // 下管
  faces.push(...strut(headTop, headLow, 0.15, frame))        // 头管
  // 上管点缀条
  faces.push(...strut([0, 0.47, -0.5], [0, 0.58, 0.55], 0.04, accent))
  // 后三角
  faces.push(...strut(seatTop, rearAxle, 0.08, frameDark))   // 后上叉
  faces.push(...strut(bb, rearAxle, 0.09, frameDark))        // 后下叉
  // 后避震器（座管到下叉中段）
  faces.push(...strut([0, 0.28, -0.5], [0, -0.28, -0.62], 0.1, darkMetal))
  faces.push(...strut([0, 0.16, -0.55], [0, -0.14, -0.6], 0.05, metal))

  // 避震前叉：两根内管 + 外管 + 肩桥
  faces.push(...strut([0.09, 0.18, 0.84], [0.09, axleY + 0.12, frontZ - 0.04], 0.09, metal))
  faces.push(...strut([-0.09, 0.18, 0.84], [-0.09, axleY + 0.12, frontZ - 0.04], 0.09, metal))
  faces.push(...strut([0.09, 0.3, 0.82], [0.09, 0.1, 0.86], 0.12, darkMetal))
  faces.push(...strut([-0.09, 0.3, 0.82], [-0.09, 0.1, 0.86], 0.12, darkMetal))
  faces.push(...box(0, 0.16, 0.86, 0.26, 0.08, 0.1, frameDark))

  // 车把：立管 + 横把 + 两端把套 + 刹车手柄
  faces.push(...strut(headTop, [0, 0.82, 0.66], 0.08, darkMetal))
  faces.push(...box(0, 0.84, 0.66, 1.06, 0.06, 0.06, metal))
  faces.push(...box(0.51, 0.84, 0.66, 0.17, 0.09, 0.09, saddle))
  faces.push(...box(-0.51, 0.84, 0.66, 0.17, 0.09, 0.09, saddle))
  faces.push(...box(0.38, 0.83, 0.72, 0.16, 0.04, 0.06, darkMetal))
  faces.push(...box(-0.38, 0.83, 0.72, 0.16, 0.04, 0.06, darkMetal))

  // 前车灯：挂在车把中央
  faces.push(...box(0, 0.9, 0.78, 0.24, 0.16, 0.14, '#222b35'))
  faces.push(...box(0, 0.9, 0.86, 0.16, 0.1, 0.03, '#fff3b0'))
  faces.push(...box(0, 1.0, 0.78, 0.07, 0.04, 0.08, accent))

  // 运动相机：车把下方机身 + 朝前镜头
  faces.push(...box(0, 0.72, 0.72, 0.26, 0.16, 0.2, '#20272f'))
  faces.push(...box(0, 0.72, 0.83, 0.13, 0.13, 0.04, '#0b0f14'))
  faces.push(...box(0, 0.72, 0.855, 0.08, 0.08, 0.02, '#00d9ff'))
  faces.push(...box(0, 0.82, 0.72, 0.06, 0.03, 0.08, accent))

  // IMU 传感器：固定在上管下方的黑色盒子 + 状态灯
  faces.push(...box(0, 0.28, 0.02, 0.32, 0.18, 0.4, '#151b22'))
  faces.push(...box(0, 0.38, 0.02, 0.24, 0.03, 0.3, '#2a3745'))
  faces.push(...box(0.08, 0.4, 0.1, 0.06, 0.02, 0.06, '#ccff00'))
  faces.push(...strut([0, 0.48, 0.02], [0, 0.36, 0.02], 0.03, darkMetal))

  // 座垫 + 座杆
  faces.push(...strut(seatTop, [0, 0.66, -0.7], 0.06, metal))
  faces.push(...box(0, 0.68, -0.72, 0.26, 0.07, 0.52, saddle))
  faces.push(...box(0, 0.64, -0.9, 0.22, 0.05, 0.16, '#171c22'))

  // 传动：牙盘 + 曲柄 + 脚踏 + 链条（简化为上下两段）
  faces.push(...cylinderX(0, bb[1], bb[2], 0.18, 0.06, darkMetal, 14))
  faces.push(...cylinderX(0, bb[1], bb[2], 0.1, 0.08, metal, 12))
  faces.push(...box(0, bb[1] - 0.16, bb[2], 0.05, 0.34, 0.05, metal))
  faces.push(...box(0.14, bb[1] - 0.32, bb[2], 0.18, 0.05, 0.14, saddle))
  faces.push(...box(-0.14, bb[1] + 0.32, bb[2], 0.18, 0.05, 0.14, saddle))
  faces.push(...strut([0, bb[1] + 0.12, bb[2] + 0.05], [0, axleY + 0.12, rearZ + 0.05], 0.03, darkMetal))
  faces.push(...strut([0, bb[1] - 0.12, bb[2] + 0.05], [0, axleY - 0.12, rearZ + 0.05], 0.03, darkMetal))

  // 水壶架（下管上）
  faces.push(...box(0, 0.02, 0.34, 0.16, 0.22, 0.16, '#e8edf2'))

  return faces
}

function resize() {
  if (!host.value || !canvas.value) return
  width = host.value.clientWidth
  height = host.value.clientHeight
  dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.value.width = Math.round(width * dpr)
  canvas.value.height = Math.round(height * dpr)
  canvas.value.style.width = `${width}px`
  canvas.value.style.height = `${height}px`
  ctx = canvas.value.getContext('2d')
  dirty = true
}

function render(now = 0) {
  frame = requestAnimationFrame(render)
  if (!ctx || !width || !height) return
  // 帧率上限：两次绘制至少间隔 MIN_FRAME_MS（约 50fps），防止 200fps 空转烧满 GPU。
  if (now - lastDrawAt < MIN_FRAME_MS) return

  // 平滑插值到目标姿态。
  // 关键健壮性：设备偶发会报出异常大的角度（帧错位、把净码/计数当角度等）。
  // 角度统一归一化到 [-180,180]，杜绝极端值进入旋转矩阵让模型乱飞。
  const norm = (v) => {
    if (!Number.isFinite(v)) return 0
    // 取模归一化是 O(1)，即使 v 是 1e20 也瞬间返回；while(-=360) 会死循环卡死主线程
    return ((v + 180) % 360 + 360) % 360 - 180
  }
  const targetRoll = norm(props.roll)
  const targetPitch = norm(props.pitch)
  const targetYaw = norm(props.yaw)
  // 每帧都读取最新姿态并重绘（对齐参考版：直接用当前 props 姿态）。
  // 不再用「静止休眠」——它依赖 dirty/插值收敛判断，在真实设备数据节奏下
  // 可能误判为静止而停止绘制，导致模型看起来卡住、不跟实物变换。
  // 帧率上限（MIN_FRAME_MS）已足以防止 GPU 过载，无需牺牲跟随性。
  const dRoll = targetRoll - curRoll
  const dPitch = targetPitch - curPitch
  let dYaw = targetYaw - curYaw
  if (!Number.isFinite(dYaw)) dYaw = 0
  else dYaw = ((dYaw + 180) % 360 + 360) % 360 - 180

  lastDrawAt = now
  dirty = false

  // 快跟随：尽量与实物同步（每帧靠近目标 40%，约 3-4 帧内到位）
  curRoll += dRoll * 0.4
  curPitch += dPitch * 0.4
  // 航向角按最短路径插值，避免 359→0 时反转一圈。
  // 用取模而非 while 循环：异常大值不会导致几十亿次循环把界面卡死。
  curYaw += dYaw * 0.4
  // 让平滑值也保持归一，避免长时间累积漂移
  curYaw = ((curYaw + 180) % 360 + 360) % 360 - 180

  if (props.autoSpin) azim = (azim + 0.22) % 360

  // 对齐参考版：相机 · 对齐后姿态（含安装角 mountDir 与零位 zeroPose）
  const aligned = computeAlignedPose(curRoll, curPitch, curYaw, props.mountDir, props.zeroPose)
  const cam = cameraMatrix(azim, elev)
  // 模型用「相机·姿态」矩阵随实物转动；网格/坐标轴是静态参考系，
  // 只用相机矩阵，不能跟着姿态翻转——否则姿态转到某些角度时网格点越过相机平面
  // (depth→0)，投影放大倍数暴涨，整张网格/坐标轴被甩出屏幕，看起来像模型飘走/卡死。
  const m = mul3(cam, aligned)
  const view = {
    cx: width / 2,
    cy: height / 2 + 24,
    focal: Math.min(width, height) * 2.1 * zoom,
    dist: 8.4,
  }
  // 地面网格/坐标轴是静态参考系，用更远的视距绘制：near 端顶点不会逼近相机，
  // 避免透视投影 s=focal/depth 暴涨把网格线拉成长斜线甩出屏幕（表现为画面错乱/疑似卡死）。
  const refView = { ...view, dist: 12 }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  // 背景径向光
  const cx = width / 2
  const cy = height / 2
  const glow = ctx.createRadialGradient(cx, cy, 10, cx, cy, Math.max(width, height) * 0.6)
  glow.addColorStop(0, props.themeKey === 'light' ? 'rgba(95,138,0,0.07)' : 'rgba(204,255,0,0.06)')
  glow.addColorStop(1, 'transparent')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, width, height)

  if (props.showGrid) {
    renderGrid(ctx, cam, refView, { color: gridColor(), half: 5 })
  }
  if (props.showAxes) {
    renderAxes(ctx, cam, refView)
  }

  // 使用缓存的静态几何，不再每帧重建模型
  renderFaces(ctx, getFaces(), m, view, {
    light: [-0.4, 0.78, -0.5],
  })
}

function onDown(event) {
  dragging = true
  lastX = event.clientX
  lastY = event.clientY
  try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* 忽略 */ }
}
function onMove(event) {
  if (!dragging) return
  azim = (azim + (event.clientX - lastX) * 0.5) % 360
  elev = Math.max(-70, Math.min(70, elev - (event.clientY - lastY) * 0.4))
  lastX = event.clientX
  lastY = event.clientY
  dirty = true
}
function onUp() { dragging = false }
function onWheel(event) {
  event.preventDefault()
  zoom = Math.max(0.6, Math.min(1.8, zoom - event.deltaY * 0.001))
  dirty = true
}

function resetView() {
  azim = -38
  elev = -29
  zoom = 1
  dirty = true
}

// 姿态/模型/显示配置变化 → 唤醒渲染。设备 50Hz 数据每帧都会改 props，
// 这里只置一个布尔标记，开销可忽略；真正的绘制仍受 render 里的帧率上限约束。
watch(
  () => [
    props.roll, props.pitch, props.yaw, props.model, props.showGrid, props.showAxes, props.themeKey,
    props.mountDir, props.zeroPose,
  ],
  () => { dirty = true },
)

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && host.value) {
    ro = new ResizeObserver(resize)
    ro.observe(host.value)
  }
  window.addEventListener('resize', resize)
  resize()
  frame = requestAnimationFrame(render)
})

onBeforeUnmount(() => {
  cancelAnimationFrame(frame)
  ro?.disconnect()
  window.removeEventListener('resize', resize)
})

defineExpose({ resetView })
</script>

<template>
  <div
    ref="host"
    class="model-host"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @wheel="onWheel"
  >
    <canvas ref="canvas" class="model-canvas" />
    <span class="model-hint">拖拽旋转视角 · 滚轮缩放</span>
  </div>
</template>

<style scoped>
.model-host {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 320px;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
}
.model-host:active { cursor: grabbing; }
.model-canvas { display: block; }
.model-hint {
  position: absolute;
  left: 0.75rem;
  bottom: 0.5rem;
  color: var(--dim-2);
  font-size: 0.75rem;
  pointer-events: none;
  letter-spacing: 0.04em;
}
</style>
