/**
 * 全局数据层。
 *
 * 设计要点：
 * - meta 是响应式的，只放「元信息 + 统计值」，供界面渲染；
 * - buffers 是普通 Map，存放真正的采样数组，刻意不进响应式系统，
 *   否则 100 Hz 的 push 会触发成百上千次组件更新；
 * - 图表用 requestAnimationFrame 主动读 buffers，靠 dirty 标志决定是否重绘。
 */
import { reactive, ref } from 'vue'
import { resetGps } from './gps'

export const PAGES = [
  { key: 'home', label: '工作台' },
  { key: 'vehicles', label: '车辆档案' },
  { key: 'devices', label: '设备连接' },
  { key: 'analysis', label: '数据曲线' },
  { key: 'attitude3d', label: '三维姿态' },
  { key: 'trajectory', label: 'GPS定位' },
  { key: 'specialty', label: '频谱分析' },
  { key: 'compare', label: '会话对比' },
  { key: 'video', label: '视频回放' },
  { key: 'import', label: '导入数据' },
  { key: 'assets', label: '另外存' },
  { key: 'reports', label: '分析报告' },
]

export const TITLES = {
  home: '工作台',
  vehicles: '车辆档案',
  import: '导入数据',
  devices: '设备连接',
  attitude3d: '三维姿态',
  analysis: '数据曲线',
  specialty: '频谱分析',
  compare: '会话对比',
  video: '视频回放',
  trajectory: 'GPS定位',
  assets: '另外存',
  reports: '分析报告',
}

/** 单通道最大保留点数，超过后丢弃最旧的 20% */
const MAX_POINTS = 120000

const TRACE_KEYS = ['--trace-1', '--trace-2', '--trace-3', '--trace-4']

/** 非响应式采样缓冲：id -> { time: number[], values: number[] } */
export const buffers = new Map()

/** 数据裁剪事件：缓冲区溢出时记录被丢弃的时间区间，供界面提示 */
export const trimEvents = ref([])
function noteTrim(channel, from, to, count) {
  trimEvents.value = [...trimEvents.value.slice(-19), { channel, from, to, count, at: Date.now() }]
}

export const meta = reactive({
  page: 'home',
  themeMode: 'light',
  effectiveTheme: 'light',
  fields: {
    company: '模拟企业',
    project: '悬挂基线试验',
    vehicle: '电动越野摩托车',
    configuration: 'C-02',
    session: 'SIM-R014',
  },
  source: 'simulated', // simulated | serial
  verified: false,
  gap: false,
  channels: [], // { id, name, unit, color, visible, count, rate, min, max, mean }
  serial: {
    supported: typeof navigator !== 'undefined' && 'serial' in navigator,
    transport: 'serial', // serial | tcp —— 当前接入通道
    status: 'idle', // idle | connecting | listening | connected | error
    error: '',
    portLabel: '—',
    usb: '',
    baudRate: 115200,
    bytesIn: 0,
    bytesOut: 0,
    lines: 0,
    rate: 0,
    frames: 0,
    crcFail: 0,
    startedAt: 0,
    lastSampleAt: 0,
    lastByteAt: 0,
  },
})

/** 图表重绘信号：用递增版本号，多个图表各自记录已读版本，互不干扰 */
export const signal = {
  version: 1,
  mark() { this.version++ },
}

let channelSeq = 0
let lastRateAt = 0
let lastLineCount = 0
let lastByteCount = 0

/** 会话开始钩子：由车辆文件夹模块注册，用于开启实时落盘 */
let onSessionStartHook = null
export function setSessionStartHook(fn) { onSessionStartHook = fn }

/** 导出钩子：由车辆文件夹模块注册，把导出的文件同时存一份到当前车辆目录 */
let onExportHook = null
export function setExportHook(fn) { onExportHook = fn }

/* ------------------------------------------------------------------ */
/* 通道                                                                */
/* ------------------------------------------------------------------ */

export function addChannel(name, unit = '') {
  const exists = meta.channels.find((c) => c.name === name)
  if (exists) return exists
  const id = `ch${++channelSeq}`
  const channel = {
    id,
    name,
    unit,
    color: TRACE_KEYS[(meta.channels.length) % TRACE_KEYS.length],
    visible: true,
    count: 0,
    rate: 0,
    min: NaN,
    max: NaN,
    mean: NaN,
  }
  buffers.set(id, { time: [], values: [] })
  meta.channels.push(channel)
  signal.mark()
  return channel
}

export function removeChannel(id) {
  const index = meta.channels.findIndex((c) => c.id === id)
  if (index < 0) return
  meta.channels.splice(index, 1)
  buffers.delete(id)
  signal.mark()
}

export function bufferOf(id) {
  return buffers.get(id)
}

export function pushSample(channel, time, value) {
  const buffer = buffers.get(channel.id)
  if (!buffer) return
  buffer.time.push(time)
  buffer.values.push(value)
  if (buffer.time.length > MAX_POINTS) {
    const cut = Math.floor(MAX_POINTS * 0.2)
    // 记录被裁掉的时间区间，界面可以提示用户"这段数据已落盘/已丢弃"
    noteTrim(channel.name, buffer.time[0], buffer.time[cut - 1], cut)
    buffer.time.splice(0, cut)
    buffer.values.splice(0, cut)
  }
  signal.mark()
}

export function clearChannels() {
  buffers.clear()
  meta.channels.splice(0, meta.channels.length)
  channelSeq = 0
  meta.gap = false
  trimEvents.value = []
  signal.mark()
}

/* ------------------------------------------------------------------ */
/* 会话                                                                */
/* ------------------------------------------------------------------ */

export function setSessionFields(fields) {
  Object.assign(meta.fields, fields)
}

/** 演示会话，波形与 session.py 的 simulated_demo 保持一致 */
export function loadDemoSession() {
  clearChannels()
  meta.source = 'simulated'
  meta.verified = false
  meta.fields = {
    company: '模拟企业',
    project: '悬挂基线试验',
    vehicle: '电动越野摩托车',
    configuration: 'C-02',
    session: 'SIM-R014',
  }

  const travel = addChannel('前悬挂行程', 'mm')
  const pitch = addChannel('俯仰角', '°')
  const lat = addChannel('GPS 纬度', '°')
  const lon = addChannel('GPS 经度', '°')

  for (let i = 0; i <= 3000; i++) {
    const t = i * 0.01
    pushSample(travel, t, 34 + 11 * Math.sin(t * 1.04) + 5 * Math.sin(t * 3.34))
    // 俯仰与行程同频、固定滞后 0.5 rad，形成干净的示功回环（演示用）
    pushSample(pitch, t, 4.7 * Math.sin(t * 1.04 - 0.5) + 2.2 * Math.sin(t * 3.34 - 0.5))
  }
  for (let i = 0; i <= 300; i++) {
    const t = i * 0.1
    pushSample(lat, t, 31 + t * 0.000021)
    pushSample(lon, t, 121 + Math.sin(t / 8) * 0.00014)
  }
  refreshStats(true)
}

/**
 * 从持久化存档恢复会话：把通道和采样灌回缓冲区。
 * @param {{session:object, source:string, channels:Array}} record
 */
export function restoreSession(record) {
  clearChannels()
  trimEvents.value = []
  meta.source = record.source || 'serial'
  meta.verified = false
  meta.fields = { ...meta.fields, ...record.session }
  for (const saved of record.channels) {
    const channel = addChannel(saved.name, saved.unit)
    const buffer = buffers.get(channel.id)
    for (let i = 0; i < saved.time.length; i++) {
      buffer.time.push(saved.time[i])
      buffer.values.push(saved.values[i])
    }
  }
  refreshStats(true)
  signal.mark()
}

/** 开始一路新的实时会话（串口 / TCP 接入时调用） */
export function startLiveSession(transport = 'serial', record = true) {
  clearChannels()
  meta.source = 'serial'
  meta.verified = false
  const isTcp = transport === 'tcp'
  meta.serial.transport = transport
  meta.fields = {
    company: '现场采集',
    project: isTcp ? 'WiFi/TCP 实时会话' : '串口实时会话',
    vehicle: '—',
    configuration: '—',
    session: `${isTcp ? 'TCP' : 'SER'}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`,
  }
  resetGps()
  meta.serial.lines = 0
  meta.serial.bytesIn = 0
  meta.serial.bytesOut = 0
  meta.serial.startedAt = performance.now()
  meta.serial.lastSampleAt = 0
  meta.serial.lastByteAt = 0
  meta.serial.frames = 0
  meta.serial.crcFail = 0
  meta.serial.rate = 0
  lastByteCount = 0
  lastLineCount = 0
  lastRateAt = 0
  refreshStats(true)
  if (record && onSessionStartHook) onSessionStartHook()
}

/* ------------------------------------------------------------------ */
/* 统计                                                                */
/* ------------------------------------------------------------------ */

function finiteExtent(buffer) {
  let min = Infinity
  let max = -Infinity
  let sum = 0
  let n = 0
  const values = buffer.values
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) continue
    if (v < min) min = v
    if (v > max) max = v
    sum += v
    n++
  }
  if (!n) return { min: NaN, max: NaN, mean: NaN }
  return { min, max, mean: sum / n }
}

/** 统计节拍：每 250 ms 自增，供页面建立「数据已更新」的响应式依赖 */
export const tick = ref(0)

/** 每 250 ms 由 App 调用，把缓冲区的统计刷进响应式 meta */
export function refreshStats(force = false) {
  const now = performance.now()
  if (!force && now - lastRateAt < 250) return
  const elapsed = lastRateAt ? (now - lastRateAt) / 1000 : 0
  lastRateAt = now
  tick.value++

  for (const channel of meta.channels) {
    const buffer = buffers.get(channel.id)
    if (!buffer) continue
    channel.count = buffer.time.length
    channel.last = buffer.values.length ? buffer.values[buffer.values.length - 1] : NaN
    if (buffer.time.length > 1) {
      // 用前 100 个间隔估采样率，成本与总点数无关
      const n = Math.min(100, buffer.time.length - 1)
      const dt = buffer.time[n] - buffer.time[0]
      channel.sampleRate = dt > 0 ? n / dt : 0
    } else {
      channel.sampleRate = 0
    }
    if (elapsed > 0) {
      const added = channel.count - (channel._lastCount ?? 0)
      channel.rate = added / elapsed
    }
    channel._lastCount = channel.count
    if (force || channel.count % 25 === 0) {
      const ext = finiteExtent(buffer)
      channel.min = ext.min
      channel.max = ext.max
      channel.mean = ext.mean
    }
  }

  if (meta.source === 'serial' && elapsed > 0) {
    if (meta.serial.bytesIn !== lastByteCount) meta.serial.lastByteAt = now
    lastByteCount = meta.serial.bytesIn
    if (meta.serial.lines > lastLineCount) meta.serial.lastSampleAt = now
    const addedLines = meta.serial.lines - lastLineCount
    lastLineCount = meta.serial.lines
    meta.serial.rate = addedLines / elapsed
  }
}

/** 当前会话时长（秒） */
export function sessionDuration() {
  let end = 0
  for (const buffer of buffers.values()) {
    if (buffer.time.length) end = Math.max(end, buffer.time[buffer.time.length - 1])
  }
  return end
}

export function totalSamples() {
  let total = 0
  for (const buffer of buffers.values()) total += buffer.time.length
  return total
}

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */

function timestampTag() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function downloadBlob(content, filename, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
  // 同时归档到当前车辆文件夹（未启用车辆或浏览器环境时钩子内部会跳过）
  if (onExportHook) {
    try { onExportHook(filename, content) } catch { /* 落盘失败不影响浏览器下载 */ }
  }
}

/** 把各通道按时间并集导出为宽表 CSV */
export function exportCsv() {
  const channels = meta.channels.filter((c) => buffers.get(c.id)?.time.length)
  if (!channels.length) return 0
  const rows = new Map()
  for (const channel of channels) {
    const buffer = buffers.get(channel.id)
    for (let i = 0; i < buffer.time.length; i++) {
      const key = buffer.time[i].toFixed(4)
      if (!rows.has(key)) rows.set(key, new Map())
      rows.get(key).set(channel.name, buffer.values[i])
    }
  }
  const keys = [...rows.keys()].map(Number).sort((a, b) => a - b)
  const header = ['time_s', ...channels.map((c) => (c.unit ? `${c.name}(${c.unit})` : c.name))]
  const lines = [header.join(',')]
  for (const t of keys) {
    const row = rows.get(t.toFixed(4))
    const cells = [t.toFixed(4)]
    for (const channel of channels) {
      const v = row.get(channel.name)
      cells.push(v === undefined ? '' : Number(v).toFixed(6))
    }
    lines.push(cells.join(','))
  }
  downloadBlob(lines.join('\r\n'), `车辆测试-${meta.fields.session || '会话'}-${timestampTag()}.csv`, 'text/csv;charset=utf-8')
  return keys.length
}

export { timestampTag }
