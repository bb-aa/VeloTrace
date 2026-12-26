/**
 * 轻量 3D 渲染：欧拉旋转 + 透视投影 + painter 排序 + 方向光。零依赖。
 * 只为姿态可视化服务，不追求通用引擎的完整度。
 */
const RAD = Math.PI / 180

export function mul3(a, b) {
  const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      for (let k = 0; k < 3; k++) out[i][j] += a[i][k] * b[k][j]
    }
  }
  return out
}

function apply(m, v) {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ]
}

/** 组合物体姿态(roll/pitch/yaw)与观察视角(azim/elev)，返回 3x3 矩阵 */
export function rotationMatrix(roll = 0, pitch = 0, yaw = 0, azim = 0, elev = 0) {
  const rx = pitch * RAD
  const ry = yaw * RAD
  const rz = roll * RAD
  const Rx = [[1, 0, 0], [0, Math.cos(rx), -Math.sin(rx)], [0, Math.sin(rx), Math.cos(rx)]]
  const Ry = [[Math.cos(ry), 0, Math.sin(ry)], [0, 1, 0], [-Math.sin(ry), 0, Math.cos(ry)]]
  const Rz = [[Math.cos(rz), -Math.sin(rz), 0], [Math.sin(rz), Math.cos(rz), 0], [0, 0, 1]]
  let m = mul3(Ry, mul3(Rx, Rz))

  const va = azim * RAD
  const ve = elev * RAD
  const VYa = [[Math.cos(va), 0, Math.sin(va)], [0, 1, 0], [-Math.sin(va), 0, Math.cos(va)]]
  const VXe = [[1, 0, 0], [0, Math.cos(ve), -Math.sin(ve)], [0, Math.sin(ve), Math.cos(ve)]]
  m = mul3(VXe, mul3(VYa, m))
  return m
}

export function project(v, view) {
  const depth = v[2] + view.dist
  // 兜底：depth 太小时 s=focal/depth 会暴涨，把该顶点甩到屏幕外几万像素，
  // 表现为网格线拉成长斜线、画面疑似卡死/模型飘走。低于阈值直接丢弃该点。
  // 网格只用相机矩阵时 depth 稳定在 [1.7,16.5]，1.0 阈值不会影响正常显示。
  if (depth < 1.0 || !Number.isFinite(depth)) return null
  const s = view.focal / depth
  if (!Number.isFinite(s)) return null
  return { x: view.cx + v[0] * s, y: view.cy - v[1] * s, s, depth }
}

function shade(hex, factor) {
  const clean = hex.replace('#', '')
  const n = parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16)
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)))
  return `rgb(${clamp(((n >> 16) & 255) * factor)},${clamp(((n >> 8) & 255) * factor)},${clamp((n & 255) * factor)})`
}

function faceNormal(verts) {
  const a = verts[0]
  const b = verts[1]
  const c = verts[2]
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
  const len = Math.hypot(n[0], n[1], n[2]) || 1
  return [n[0] / len, n[1] / len, n[2] / len]
}

/** 生成一个长方体（6 个四边形面） */
export function box(cx, cy, cz, sx, sy, sz, color) {
  const x0 = cx - sx / 2
  const x1 = cx + sx / 2
  const y0 = cy - sy / 2
  const y1 = cy + sy / 2
  const z0 = cz - sz / 2
  const z1 = cz + sz / 2
  const p = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ]
  const sides = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 3, 7, 4]]
  return sides.map((idx) => ({ verts: idx.map((i) => p[i]), color }))
}

/** 生成轴向沿 X 的圆柱（用于车轮），由侧面 + 两个端面的三角扇组成 */
export function cylinderX(cx, cy, cz, radius, thickness, color, segments = 14) {
  const faces = []
  const x0 = cx - thickness / 2
  const x1 = cx + thickness / 2
  const ring = []
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2
    ring.push([cy + Math.cos(a) * radius, cz + Math.sin(a) * radius])
  }
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments
    faces.push({
      verts: [
        [x0, ring[i][0], ring[i][1]], [x1, ring[i][0], ring[i][1]],
        [x1, ring[j][0], ring[j][1]], [x0, ring[j][0], ring[j][1]],
      ],
      color,
    })
    faces.push({ verts: [[x0, cy, cz], [x0, ring[i][0], ring[i][1]], [x0, ring[j][0], ring[j][1]]], color })
    faces.push({ verts: [[x1, cy, cz], [x1, ring[j][0], ring[j][1]], [x1, ring[i][0], ring[i][1]]], color })
  }
  return faces
}

/** 绘制面集合：旋转 → 投影 → 深度排序 → 方向光着色 */
export function renderFaces(ctx, faces, m, view, opts = {}) {
  const light = opts.light || [-0.35, 0.75, -0.55]
  const items = []
  for (const face of faces) {
    const verts = face.verts.map((v) => apply(m, v))
    const n = faceNormal(verts)
    const projected = verts.map((v) => project(v, view))
    if (projected.some((p) => !p)) continue
    const depth = projected.reduce((sum, p) => sum + p.depth, 0) / projected.length
    items.push({ verts: projected, depth, color: face.color, n })
  }
  items.sort((a, b) => b.depth - a.depth)
  for (const item of items) {
    const dot = item.n[0] * light[0] + item.n[1] * light[1] + item.n[2] * light[2]
    // 环境光 0.62 保证背光面可辨，漫反射 0.38 提供立体感
    const lum = 0.62 + 0.38 * Math.max(0, dot) + 0.08 * Math.max(0, -dot)
    ctx.beginPath()
    item.verts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)))
    ctx.closePath()
    ctx.fillStyle = shade(item.color, lum)
    ctx.fill()
    ctx.strokeStyle = shade(item.color, lum * 0.6)
    ctx.lineWidth = 0.6
    ctx.stroke()
  }
}

/** 地面参考网格 */
export function renderGrid(ctx, m, view, opts = {}) {
  const y = opts.y ?? -1.45
  const half = opts.half ?? 6
  const step = opts.step ?? 1
  ctx.lineWidth = 1
  ctx.strokeStyle = opts.color || 'rgba(120,150,170,0.16)'
  for (let i = -half; i <= half; i += step) {
    for (const line of [[[-half, y, i], [half, y, i]], [[i, y, -half], [i, y, half]]]) {
      const pts = line.map((v) => project(apply(m, v), view))
      if (pts.some((p) => !p)) continue
      ctx.beginPath()
      ctx.moveTo(pts[0].x, pts[0].y)
      ctx.lineTo(pts[1].x, pts[1].y)
      ctx.stroke()
    }
  }
}

/** XYZ 三轴箭头 */
export function renderAxes(ctx, m, view, opts = {}) {
  const axes = [
    { v: [2.4, 0, 0], color: opts.x || '#ff4d2e', label: 'X' },
    { v: [0, 2.4, 0], color: opts.y || '#ccff00', label: 'Y' },
    { v: [0, 0, 2.4], color: opts.z || '#00d9ff', label: 'Z' },
  ]
  const origin = project(apply(m, [0, 0, 0]), view)
  for (const axis of axes) {
    const end = project(apply(m, axis.v), view)
    if (!origin || !end) continue
    ctx.strokeStyle = axis.color
    ctx.lineWidth = 2.4
    ctx.beginPath()
    ctx.moveTo(origin.x, origin.y)
    ctx.lineTo(end.x, end.y)
    ctx.stroke()
    ctx.fillStyle = axis.color
    ctx.beginPath()
    ctx.arc(end.x, end.y, 4.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.font = '700 12px ui-monospace, monospace'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(axis.label, end.x, end.y - 13)
  }
}

/* ------------------------------------------------------------------ */
/* 姿态对齐（对齐 D 盘参考版 ePath 三维页的初始状态/行为）               */
/* ------------------------------------------------------------------ */

/** 矩阵转置 */
export function transpose3(m) {
  return m.map((row, j) => row.map((_, i) => m[i][j]))
}

/**
 * 由传感器三轴角生成姿态旋转矩阵（与参考版 sensorMat 一致）：
 * Rz(yaw) · Rx(pitch) · Ry(roll)
 */
export function sensorMatrix(roll = 0, pitch = 0, yaw = 0) {
  // rotationMatrix(roll,pitch,yaw) 即 Ry(yaw)·Rx(pitch)·Rz(roll)，
  // 与参考版 sensorMat = qp(0,0,yaw)·qp(0,pitch,0)·qp(roll,0,0) 完全一致。
  return rotationMatrix(roll, pitch, yaw)
}

/**
 * 对齐后的姿态矩阵（参考版 alignedPose）：
 *   basis = Rz(mountDir)                       安装方向
 *   delta = zero ? transpose(zero)·rot : rot   相对零位（归零）的增量
 *   out   = basis · delta · transpose(basis)   转到安装坐标系
 */
export function alignedPose(roll, pitch, yaw, mountDir = 0, zeroPose = null) {
  const basis = rotationMatrix(0, 0, mountDir)
  const rot = sensorMatrix(roll, pitch, yaw)
  const delta = zeroPose ? mul3(transpose3(zeroPose), rot) : rot
  return mul3(basis, mul3(delta, transpose3(basis)))
}

/** 观察相机矩阵（参考版用 qp(0,0,0,azim,elev) 叠加物体姿态，等价于 rotationMatrix(0,0,0,azim,elev)） */
export function cameraMatrix(azim = 0, elev = 0) {
  return rotationMatrix(0, 0, 0, azim, elev)
}
