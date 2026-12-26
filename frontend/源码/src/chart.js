/**
 * 曲线绘制核心（纯函数，不依赖 Vue）。
 * 观感对齐原应用的 pyqtgraph：plot 底、细网格、1.7px 曲线、缺口着色、可拖游标。
 */
import { findGaps, lowerBound } from './dsp'
import { channelLabel } from './labels'

const PAD_RATIO = { left: 62, right: 16, top: 0, bottom: 0 }

function niceStep(span, targetTicks) {
  if (!(span > 0)) return 1
  const raw = span / Math.max(1, targetTicks)
  const power = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / power
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return mult * power
}

/** 刻度标签：小数位数由步长决定，避免小量程通道出现一排相同的数字 */
function tickLabel(value, step) {
  if (!Number.isFinite(value)) return ''
  const abs = Math.abs(value)
  if (abs >= 1e6) return value.toExponential(1)
  if (abs >= 1e4) return value.toFixed(0)
  const magnitude = Math.abs(step)
  const digits = magnitude > 0
    ? Math.min(7, Math.max(0, Math.ceil(-Math.log10(magnitude))))
    : 2
  return value.toFixed(digits)
}

function withAlpha(color, alpha) {
  if (!color) return `rgba(0,0,0,${alpha})`
  const hex = color.trim()
  if (hex.startsWith('#')) {
    const full = hex.length === 4
      ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`
      : hex
    const r = parseInt(full.slice(1, 3), 16)
    const g = parseInt(full.slice(3, 5), 16)
    const b = parseInt(full.slice(5, 7), 16)
    return `rgba(${r},${g},${b},${alpha})`
  }
  return hex
}

/** 赛道斜纹底，给绘图区一点速度感 */
function hatchPattern(ctx, color) {
  const tile = document.createElement('canvas')
  tile.width = 14
  tile.height = 14
  const paint = tile.getContext('2d')
  paint.strokeStyle = withAlpha(color, 0.5)
  paint.lineWidth = 1
  paint.beginPath()
  paint.moveTo(-2, 16)
  paint.lineTo(16, -2)
  paint.stroke()
  return ctx.createPattern(tile, 'repeat')
}

/** 计算可见时间范围。focus 有限时以它为中心，否则右对齐到最新样本。 */
export function timeRange(tracks, buffers, windowSec, focus = NaN) {
  let dataStart = Infinity
  let dataEnd = -Infinity
  for (const track of tracks) {
    const buffer = buffers.get(track.id)
    if (!buffer?.time.length) continue
    dataStart = Math.min(dataStart, buffer.time[0])
    dataEnd = Math.max(dataEnd, buffer.time[buffer.time.length - 1])
  }
  if (!Number.isFinite(dataStart) || !Number.isFinite(dataEnd) || dataEnd <= dataStart) {
    return { start: 0, end: 1, empty: true }
  }
  let start = dataStart
  let end = dataEnd
  if (windowSec > 0) {
    const anchor = Number.isFinite(focus) ? focus : dataEnd
    start = anchor - windowSec / 2
    if (start + windowSec > dataEnd) start = dataEnd - windowSec
    if (start < dataStart) start = dataStart
    end = Math.min(dataEnd, start + windowSec)
    if (end - start < 1e-6) start = end - 1
  }
  if (end - start < 1e-6) start = end - 1
  return { start, end, empty: false }
}

/** 抽稀成 min/max 折线，保持波形包络 */
function tracePath(ctx, buffer, tMin, tMax, mapX, mapY, plotWidth) {
  const time = buffer.time
  const values = buffer.values
  const from = Math.max(0, lowerBound(time, tMin) - 1)
  let to = lowerBound(time, tMax)
  if (to < time.length) to += 1
  const count = to - from
  if (count <= 0) return

  const step = Math.max(1, Math.floor(count / Math.max(1, plotWidth * 1.4)))
  let i = from
  let pen = false
  ctx.beginPath()
  const gaps = findGaps(time, values)
  let gapIndex = 0
  while (i < to) {
    while (gapIndex < gaps.length && time[i] >= gaps[gapIndex][1]) {
      pen = false
      gapIndex++
    }
    const nextCut = gapIndex < gaps.length ? lowerBound(time, gaps[gapIndex][1]) : to
    const bucketEnd = Math.min(to, i + step, Math.max(i + 1, nextCut))
    let minIndex = -1
    let maxIndex = -1
    let minValue = Infinity
    let maxValue = -Infinity
    let hasNaN = false
    for (let k = i; k < bucketEnd; k++) {
      const v = values[k]
      if (!Number.isFinite(v)) { hasNaN = true; continue }
      if (v < minValue) { minValue = v; minIndex = k }
      if (v > maxValue) { maxValue = v; maxIndex = k }
    }
    if (minIndex < 0) {
      pen = false
    } else {
      const first = Math.min(minIndex, maxIndex)
      const second = Math.max(minIndex, maxIndex)
      const x1 = mapX(time[first])
      const y1 = mapY(values[first])
      if (!pen) { ctx.moveTo(x1, y1); pen = true } else { ctx.lineTo(x1, y1) }
      if (second !== first) ctx.lineTo(mapX(time[second]), mapY(values[second]))
      if (hasNaN) pen = false
    }
    i = bucketEnd
  }
  ctx.stroke()
}

function drawTrack(ctx, rect, series, options) {
  const {
    tokens, scale, tMin, tMax, buffers, cursor, hover, showAxis, index,
  } = options
  const titleHeight = 18 * scale
  const axisHeight = showAxis ? 20 * scale : 6 * scale
  const padRight = PAD_RATIO.right * scale

  // 背景
  ctx.fillStyle = tokens.plot
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h)

  // Y 范围
  let lo = Infinity
  let hi = -Infinity
  const ranges = []
  for (const item of series) {
    const buffer = buffers.get(item.id)
    if (!buffer?.time.length) { ranges.push(null); continue }
    const from = Math.max(0, lowerBound(buffer.time, tMin) - 1)
    let to = lowerBound(buffer.time, tMax)
    if (to < buffer.time.length) to += 1
    let localLo = Infinity
    let localHi = -Infinity
    for (let i = from; i < to; i++) {
      const v = buffer.values[i]
      if (!Number.isFinite(v)) continue
      if (v < localLo) localLo = v
      if (v > localHi) localHi = v
    }
    ranges.push(Number.isFinite(localLo) ? { lo: localLo, hi: localHi } : null)
    if (Number.isFinite(localLo)) {
      lo = Math.min(lo, localLo)
      hi = Math.max(hi, localHi)
    }
  }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1 }
  // 线性位移（0–125 mm）单独成轨时固定坐标范围与刻度：0/25/50/75/100/125
  // 兼容历史存档里可能用的英文通道名 travel，统一走中文映射判断
  const travelTrack = series.length === 1 && channelLabel(series[0].name) === '线性位移'
  if (travelTrack) {
    lo = 0
    hi = 125
  } else {
    if (hi - lo < 1e-9) { const mid = (hi + lo) / 2 || 0; lo = mid - 1; hi = mid + 1 }
    const span = hi - lo
    lo -= span * 0.06
    hi += span * 0.06
  }

  // 左边距按最长刻度标签实测宽度决定，避免 GPS 这类大量程小变化通道把标签挤出画布
  // 刻度数量随轨道高度收缩，矮轨道里只保留 2–3 条，否则标签会叠在一起
  const approxHeight = rect.h - titleHeight - axisHeight
  const tickCount = Math.max(2, Math.min(4, Math.floor(approxHeight / (22 * scale))))
  // niceStep 给的是「段数」，实际刻度数是段数 + 1
  const yStep = travelTrack ? 25 : niceStep(hi - lo, tickCount + 1)
  const yStart = Math.ceil(lo / yStep) * yStep
  const axisFont = `${11 * scale}px 'Microsoft YaHei UI','Segoe UI',sans-serif`
  ctx.font = axisFont
  let labelWidth = 0
  for (let v = yStart; v <= hi; v += yStep) {
    labelWidth = Math.max(labelWidth, ctx.measureText(tickLabel(v, yStep)).width)
  }
  const padLeft = Math.max(PAD_RATIO.left * scale, labelWidth + 12 * scale)

  const plot = {
    x: rect.x + padLeft,
    y: rect.y + titleHeight,
    w: Math.max(10, rect.w - padLeft - padRight),
    h: Math.max(10, rect.h - titleHeight - axisHeight),
  }

  const mapX = (t) => plot.x + ((t - tMin) / (tMax - tMin || 1)) * plot.w
  const mapY = (v) => plot.y + plot.h - ((v - lo) / (hi - lo || 1)) * plot.h

  // 赛道斜纹底
  const hatch = hatchPattern(ctx, tokens.grid)
  if (hatch) {
    ctx.save()
    ctx.globalAlpha = 0.35
    ctx.fillStyle = hatch
    ctx.fillRect(plot.x, plot.y, plot.w, plot.h)
    ctx.restore()
  }

  // 网格
  ctx.lineWidth = 1
  ctx.strokeStyle = withAlpha(tokens.grid, 0.75)
  ctx.beginPath()
  for (let v = yStart; v <= hi; v += yStep) {
    const y = Math.round(mapY(v)) + 0.5
    ctx.moveTo(plot.x, y)
    ctx.lineTo(plot.x + plot.w, y)
  }
  const xStep = niceStep(tMax - tMin, Math.max(3, Math.floor(plot.w / (90 * scale))))
  const xStart = Math.ceil(tMin / xStep) * xStep
  for (let t = xStart; t <= tMax; t += xStep) {
    const x = Math.round(mapX(t)) + 0.5
    ctx.moveTo(x, plot.y)
    ctx.lineTo(x, plot.y + plot.h)
  }
  ctx.stroke()

  // 缺口着色
  for (const item of series) {
    const buffer = buffers.get(item.id)
    if (!buffer?.time.length) continue
    const gaps = findGaps(buffer.time, buffer.values)
    if (!gaps.length) continue
    ctx.fillStyle = withAlpha(tokens.gap, 0.22)
    for (const [gapStart, gapEnd] of gaps) {
      const x1 = Math.max(plot.x, mapX(gapStart))
      const x2 = Math.min(plot.x + plot.w, mapX(gapEnd))
      if (x2 > x1) ctx.fillRect(x1, plot.y, x2 - x1, plot.h)
    }
  }

  // 选区
  if (options.region && options.region.length === 2) {
    const [r0, r1] = options.region
    const x1 = Math.max(plot.x, mapX(r0))
    const x2 = Math.min(plot.x + plot.w, mapX(r1))
    if (x2 > x1) {
      ctx.fillStyle = withAlpha(tokens.accent, 0.13)
      ctx.fillRect(x1, plot.y, x2 - x1, plot.h)
      ctx.save()
      ctx.strokeStyle = withAlpha(tokens.accent, 0.65)
      ctx.lineWidth = 1
      ctx.setLineDash([3 * scale, 3 * scale])
      ctx.beginPath()
      ctx.moveTo(x1, plot.y)
      ctx.lineTo(x1, plot.y + plot.h)
      ctx.moveTo(x2, plot.y)
      ctx.lineTo(x2, plot.y + plot.h)
      ctx.stroke()
      ctx.restore()
    }
  }

  // 曲线
  ctx.save()
  ctx.beginPath()
  ctx.rect(plot.x, plot.y, plot.w, plot.h)
  ctx.clip()
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.lineWidth = 2.1 * Math.min(scale, 1.3)
  for (let i = 0; i < series.length; i++) {
    const item = series[i]
    const buffer = buffers.get(item.id)
    if (!buffer?.time.length) continue
    const color = tokens[item.color?.replace('--', '')] || item.color || tokens.accent
    ctx.strokeStyle = color
    // 荧光发光：点数不多时才开，避免长路径拖慢重绘
    ctx.shadowColor = color
    ctx.shadowBlur = 10 * scale
    tracePath(ctx, buffer, tMin, tMax, mapX, mapY, plot.w)
  }
  ctx.shadowBlur = 0
  ctx.restore()

  // 边框
  ctx.strokeStyle = withAlpha(tokens.grid, 0.85)
  ctx.lineWidth = 1
  ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1)

  // Y 轴刻度
  ctx.fillStyle = tokens.secondary
  ctx.font = `${11 * scale}px 'Microsoft YaHei UI','Segoe UI',sans-serif`
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  const yValues = []
  for (let v = yStart; v <= hi + 1e-9; v += yStep) yValues.push(v)
  // 线性位移轨道较矮时 0/25/…/125 会挤在一起：按像素间距抽稀，但保留首尾两端
  const tickGap = yValues.length > 1 ? Math.abs(mapY(yValues[1]) - mapY(yValues[0])) : 99
  const tickSkip = travelTrack && tickGap < 22 * scale ? 2 : 1
  for (let k = 0; k < yValues.length; k++) {
    const v = yValues[k]
    if (tickSkip > 1 && k % tickSkip !== 0 && k !== yValues.length - 1) continue
    const y = mapY(v)
    // 允许标签中心略微溢出绘图区，否则最上和最下的刻度会被整体丢掉
    if (y < plot.y - 4 || y > plot.y + plot.h + 4) continue
    ctx.fillText(tickLabel(v, yStep), plot.x - 7 * scale, y)
  }

  // X 轴刻度
  if (showAxis) {
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    for (let t = xStart; t <= tMax; t += xStep) {
      const x = mapX(t)
      if (x < plot.x + 12 || x > plot.x + plot.w - 12) continue
      ctx.fillText(`${tickLabel(t, xStep)} s`, x, plot.y + plot.h + 4 * scale)
    }
  }

  // 标题：居中在 track 顶部（对齐 pyqtgraph setTitle）
  const label = series.length === 1
    ? `${channelLabel(series[0].name)}${travelTrack ? '  0-125' : ''}${series[0].unit ? `  [${series[0].unit}]` : ''}`
    : '通道叠加'
  ctx.fillStyle = tokens.text
  ctx.font = `600 ${13 * scale}px 'Bahnschrift','Microsoft YaHei UI','Segoe UI',sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, rect.x + rect.w / 2, rect.y + titleHeight / 2 + 2)

  // overlay 图例
  if (series.length > 1) {
    ctx.textAlign = 'left'
    ctx.font = `${11.5 * scale}px 'Microsoft YaHei UI','Segoe UI',sans-serif`
    let lx = plot.x + 8 * scale
    const ly = plot.y + 10 * scale
    for (const item of series) {
      const color = tokens[item.color?.replace('--', '')] || tokens.accent
      ctx.strokeStyle = color
      ctx.lineWidth = 2 * scale
      ctx.beginPath()
      ctx.moveTo(lx, ly)
      ctx.lineTo(lx + 14 * scale, ly)
      ctx.stroke()
      ctx.fillStyle = tokens.text
      const text = `${channelLabel(item.name)}${item.unit ? ` (${item.unit})` : ''}`
      ctx.fillText(text, lx + 18 * scale, ly)
      lx += ctx.measureText(text).width + 34 * scale
      if (lx > plot.x + plot.w - 60 * scale) break
    }
  }

  // 游标
  const markers = []
  if (Number.isFinite(cursor)) markers.push({ t: cursor, strong: true })
  if (Number.isFinite(hover) && hover !== cursor) markers.push({ t: hover, strong: false })
  for (const marker of markers) {
    if (marker.t < tMin || marker.t > tMax) continue
    const x = mapX(marker.t)
    ctx.save()
    ctx.strokeStyle = marker.strong ? tokens.accent : withAlpha(tokens.accent, 0.45)
    ctx.shadowColor = tokens.accent
    ctx.shadowBlur = marker.strong ? 14 : 0
    ctx.lineWidth = marker.strong ? 1.4 : 1
    ctx.setLineDash(marker.strong ? [] : [4 * scale, 4 * scale])
    ctx.beginPath()
    ctx.moveTo(x, plot.y)
    ctx.lineTo(x, plot.y + plot.h)
    ctx.stroke()
    ctx.restore()

    // 交点圆点
    for (const item of series) {
      const buffer = buffers.get(item.id)
      if (!buffer?.time.length) continue
      const i = lowerBound(buffer.time, marker.t)
      const k = Math.min(buffer.time.length - 1, i)
      const v = buffer.values[k]
      if (!Number.isFinite(v)) continue
      const color = tokens[item.color?.replace('--', '')] || tokens.accent
      ctx.fillStyle = color
      ctx.shadowColor = color
      ctx.shadowBlur = 10
      ctx.beginPath()
      ctx.arc(x, mapY(v), (marker.strong ? 3.2 : 2.4) * scale, 0, Math.PI * 2)
      ctx.fill()
      ctx.shadowBlur = 0
    }
  }

  return { plot, lo, hi, mapX, mapY }
}

/**
 * 绘制全部 track。
 * @returns {{layout:Array, tMin:number, tMax:number, empty:boolean}}
 */
export function drawChart(ctx, options) {
  const {
    width, height, tracks, mode, buffers, windowSec, cursor, hover, tokens, scale, region, focus,
  } = options

  ctx.clearRect(0, 0, width, height)
  const { start, end, empty } = timeRange(tracks, buffers, windowSec, focus)

  const visible = tracks.filter((track) => track.visible !== false)
  if (empty || !visible.length) {
    ctx.fillStyle = tokens.secondary
    ctx.font = `${13 * scale}px 'Microsoft YaHei UI','Segoe UI',sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(empty ? '暂无采样数据 · 请连接串口或打开演示会话' : '全部通道已隐藏', width / 2, height / 2)
    return { layout: [], tMin: start, tMax: end, empty: true }
  }

  const gap = 10 * scale
  const groups = mode === 'overlay' ? [visible] : visible.map((track) => [track])
  const count = groups.length
  const trackHeight = Math.max(72 * scale, (height - gap * (count - 1)) / count)

  const layout = []
  groups.forEach((group, index) => {
    const rect = {
      x: 0,
      y: index * (trackHeight + gap),
      w: width,
      h: trackHeight,
    }
    const result = drawTrack(ctx, rect, group, {
      tokens,
      scale,
      tMin: start,
      tMax: end,
      buffers,
      cursor,
      hover,
      region,
      showAxis: index === count - 1,
      index,
    })
    layout.push({ rect, ...result, tracks: group })
  })

  return { layout, tMin: start, tMax: end, empty: false }
}

/** 总高度：stack 模式下可能高于容器，需要滚动 */
export function chartHeight(trackCount, availableHeight, mode, scale) {
  const gap = 10 * scale
  const count = mode === 'overlay' ? 1 : trackCount
  const minHeight = 72 * scale
  return Math.max(availableHeight, count * minHeight + gap * Math.max(0, count - 1))
}
