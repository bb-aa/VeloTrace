import { unitForChannel } from './epath-units'
/**
 * 本地档案层（localStorage）：项目、车辆档案 + 会话波形快照。
 *  aims to be dependency-free; 所有写入都做容量保护，避免 localStorage 撑爆。
 */
import { meta, buffers } from './store'

const KEY_PROJECTS = 'eesix.projects'
const KEY_VEHICLES = 'eesix.vehicles'
const KEY_SNAPSHOTS = 'eesix.snapshots'
const SNAPSHOT_LIMIT = 8
// 单个快照最多保留的采样点，超出后按步长抽稀
const MAX_POINTS = 4000

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    const data = raw ? JSON.parse(raw) : fallback
    return Array.isArray(data) ? data : fallback
  } catch {
    return fallback
  }
}

function write(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify(data))
    return true
  } catch {
    return false
  }
}

function stamp() {
  return Date.now().toString(36).toUpperCase()
}

/* ---------------- 项目 ---------------- */

export function listProjects() {
  return read(KEY_PROJECTS, [])
}

export function saveProject(project) {
  const records = listProjects()
  const item = { ...project, id: project.id || `P${stamp()}`, updated: new Date().toLocaleString('zh-CN', { hour12: false }) }
  const index = records.findIndex((p) => p.id === item.id)
  if (index >= 0) records[index] = item
  else records.unshift(item)
  write(KEY_PROJECTS, records)
  return item
}

export function deleteProject(id) {
  write(KEY_PROJECTS, listProjects().filter((p) => p.id !== id))
}

/* ---------------- 车辆 ---------------- */

export function listVehicles() {
  return read(KEY_VEHICLES, [])
}

export function saveVehicle(vehicle) {
  const records = listVehicles()
  const item = { ...vehicle, id: vehicle.id || `V${stamp()}`, updated: new Date().toLocaleString('zh-CN', { hour12: false }) }
  const index = records.findIndex((v) => v.id === item.id)
  if (index >= 0) records[index] = item
  else records.unshift(item)
  write(KEY_VEHICLES, records)
  return item
}

export function deleteVehicle(id) {
  write(KEY_VEHICLES, listVehicles().filter((v) => v.id !== id))
}

/* ---------------- 会话波形快照（对比页用） ---------------- */

export function listSnapshots() {
  return read(KEY_SNAPSHOTS, [])
}

function thin(time, values) {
  const n = time.length
  if (n <= MAX_POINTS) return { time: [...time], values: [...values] }
  const step = Math.ceil(n / MAX_POINTS)
  const t = []
  const v = []
  for (let i = 0; i < n; i += step) {
    t.push(time[i])
    v.push(values[i])
  }
  return { time: t, values: v }
}

/** 把当前会话的通道波形存成快照，供对比页读取 */
export function saveSnapshot(name) {
  const channels = []
  for (const channel of meta.channels) {
    const buffer = buffers.get(channel.id)
    if (!buffer?.time.length) continue
    channels.push({
      name: channel.name,
      unit: channel.unit || '',
      color: channel.color,
      ...thin(buffer.time, buffer.values),
    })
  }
  if (!channels.length) return null
  const snapshot = {
    id: `S${stamp()}`,
    name: name || meta.fields.session || '未命名会话',
    session: { ...meta.fields },
    source: meta.source,
    added: new Date().toLocaleString('zh-CN', { hour12: false }),
    channels,
  }
  const records = listSnapshots()
  records.unshift(snapshot)
  // 容量保护：条数限制 + 总体积限制（约 4 MB）
  let trimmed = records.slice(0, SNAPSHOT_LIMIT)
  while (JSON.stringify(trimmed).length > 4_000_000 && trimmed.length > 1) trimmed.pop()
  write(KEY_SNAPSHOTS, trimmed)
  return snapshot
}

/**
 * 把快照序列化成宽表 CSV（time_s + 各通道），供存盘与对比复用。
 */
export function snapshotCsv(snapshot) {
  const channels = (snapshot?.channels || []).filter((c) => c.time?.length)
  if (!channels.length) return ''
  const rows = new Map()
  channels.forEach((channel, ci) => {
    channel.time.forEach((t, i) => {
      const key = t.toFixed(4)
      if (!rows.has(key)) rows.set(key, new Array(channels.length).fill(''))
      rows.get(key)[ci] = Number.isFinite(channel.values[i]) ? Number(channel.values[i]).toFixed(6) : ''
    })
  })
  const keys = [...rows.keys()].sort((a, b) => Number(a) - Number(b))
  const header = ['time_s', ...channels.map((c) => (c.unit ? `${c.name}(${c.unit})` : c.name))]
  const lines = [header.join(',')]
  for (const key of keys) lines.push([key, ...rows.get(key)].join(','))
  return lines.join('\r\n')
}

/**
 * 快照文件名：起始时间-结束时间 + 车辆信息。
 * 时间取会话首末采样的墙上时钟（用当前时刻回推相对时长），车辆取当前会话车辆名。
 */
export function snapshotFileName(snapshot, vehicleHint = '') {
  const times = (snapshot?.channels || []).flatMap((c) => c.time || [])
  const span = times.length ? Math.max(0, (times[times.length - 1] || 0) - (times[0] || 0)) : 0
  const end = Date.now()
  const start = end - span * 1000
  const fmt = (ms) => {
    const d = new Date(ms)
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  }
  const vehicle = String(vehicleHint || snapshot?.session?.vehicle || meta.fields.vehicle || '未知车辆').trim() || '未知车辆'
  return `对比快照-${fmt(start)}至${fmt(end)}-${vehicle}.csv`
}

/** 把宽表 CSV 文本解析成快照同结构（对比页加载车辆文件夹里的数据文件用） */
export function parseSnapshotCsv(text, name) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim() !== '')
  if (lines.length < 2) return null
  const split = (l) => l.split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
  const header = split(lines[0])
  const timeIndex = header.findIndex((h) => /^(time|t|time_s|时间|秒)/i.test(h))
  if (timeIndex < 0) return null
  const names = header.map((h, i) => (i === timeIndex ? null : h.replace(/[()（）]\s*[^()（）]*[()（）]$/, '').trim() || `CH${i + 1}`)).filter(Boolean)
  const indexes = header.map((h, i) => i).filter((i) => i !== timeIndex)
  const series = names.map(() => ({ time: [], values: [] }))
  for (let i = 1; i < lines.length; i++) {
    const cells = split(lines[i])
    const t = cells[timeIndex] ? Number(cells[timeIndex]) : NaN
    if (!Number.isFinite(t)) continue
    indexes.forEach((ci, k) => {
      series[k].time.push(t)
      const v = cells[ci] ? Number(cells[ci]) : NaN
      series[k].values.push(Number.isFinite(v) ? v : NaN)
    })
  }
  if (!series.some((s) => s.time.length)) return null
  return {
    id: `FILE-${name}`,
    name: name.replace(/\.[^.]+$/, ''),
    session: { vehicle: '—', project: '数据文件' },
    source: 'file',
    added: '',
    channels: names.map((n, k) => ({
      name: n,
      unit: header[indexes[k]].match(/[（(]([^）)]+)[）)]$/)?.[1] || unitForChannel(n),
      ...series[k],
    })),
  }
}

export function deleteSnapshot(id) {
  write(KEY_SNAPSHOTS, listSnapshots().filter((s) => s.id !== id))
}

export function clearSnapshots() {
  write(KEY_SNAPSHOTS, [])
}

/** 按 id 取快照（多条对比用） */
export function getSnapshots(ids = []) {
  const all = listSnapshots()
  const set = new Set(ids)
  return all.filter((s) => set.has(s.id))
}

/** 取两个快照的同名通道；unit 差异不影响匹配 */
export function matchedChannels(a, b) {
  if (!a || !b) return []
  const mapB = new Map(b.channels.map((c) => [c.name, c]))
  return a.channels
    .filter((c) => mapB.has(c.name))
    .map((c) => ({ a: c, b: mapB.get(c.name), name: c.name, unit: c.unit || mapB.get(c.name).unit }))
}
