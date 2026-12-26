/**
 * Web Serial 接入层。
 *
 * 浏览器（Chrome / Edge）和 Electron 走的是同一套 Web Serial API，
 * 差别只在「选端口」这一步：浏览器弹原生选择器，Electron 由主进程
 * 处理 select-serial-port 事件后弹出自己的选择框。
 */
import {
  meta, addChannel, pushSample, startLiveSession, refreshStats, signal, totalSamples,
} from './store'
import { receiveGps } from './gps'
import { unitForChannel } from './epath-units'
import { calibratedTravel, calibrationForVehicle } from './travel-calibration'
import { recordSession } from './registry'
import { persistCurrent } from './persistence'

export const PROTOCOLS = [
  { id: 'csv', label: 'CSV 数值行', sample: '12.34,56.78,90.12' },
  { id: 'kv', label: '键值对', sample: 'travel=12.3;pitch=4.7' },
  { id: 'json', label: 'JSON 行', sample: '{"travel":12.3,"pitch":4.7}' },
  { id: 'raw', label: '原始报文（不建通道）', sample: '任意文本' },
]

export const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600]

const NUMBER_RE = /-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/

let port = null
let reader = null
let writer = null
let keepReading = false
let buffer = ''
let origin = 0
let headerNames = []
let channelIndex = new Map()
let onLineHook = null
let onStateHook = null
let onRecordHook = null

/**
 * ePath 固定通道单位。
 * 中文名用于界面显示，英文名保留以兼容历史存档 / 外部 CSV 表头。
 */
let epathLastStamp = null
let epathLastBatchAt = null
let epathElapsedUs = 0

export function setLineHook(fn) { onLineHook = fn }
export function setStateHook(fn) { onStateHook = fn }
/** 实时数据落盘钩子：与显示用的 lineHook 独立，避免互相覆盖 */
export function setRecordHook(fn) { onRecordHook = fn }

export function isSupported() {
  return typeof navigator !== 'undefined' && 'serial' in navigator
}

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

export function parseLine(line, config) {
  const { protocol = 'csv', delimiter = ',', useFirstAsTime = false } = config
  const text = line.trim()
  if (!text || protocol === 'raw') return null

  if (protocol === 'json') {
    try {
      const obj = JSON.parse(text)
      if (!obj || typeof obj !== 'object') return null
      const named = {}
      for (const [key, raw] of Object.entries(obj)) {
        const value = typeof raw === 'number' ? raw : Number(raw)
        if (Number.isFinite(value)) named[key] = value
      }
      return Object.keys(named).length ? { named } : null
    } catch {
      return null
    }
  }

  if (protocol === 'kv') {
    const named = {}
    const re = new RegExp(`([A-Za-z_][\\w.\\-]*)\\s*[=:]\\s*(${NUMBER_RE.source})`, 'g')
    let match
    while ((match = re.exec(text)) !== null) named[match[1]] = Number(match[2])
    return Object.keys(named).length ? { named } : null
  }

  // CSV
  const parts = text.split(delimiter).map((s) => s.trim()).filter((s) => s !== '')
  if (!parts.length) return null
  const numbers = parts.map((s) => (NUMBER_RE.test(s) && Number.isFinite(Number(s)) ? Number(s) : NaN))
  const allNumeric = numbers.every((n) => Number.isFinite(n))

  if (!allNumeric) {
    // 可能是表头行：仅在还没有任何通道时采信
    if (!meta.channels.length) {
      const names = parts.filter((p) => /[A-Za-z\u4e00-\u9fa5]/.test(p))
      if (names.length >= 2) return { header: parts }
    }
    return null
  }
  if (useFirstAsTime && numbers.length > 1) {
    return { time: numbers[0], values: numbers.slice(1) }
  }
  return { values: numbers }
}

function channelFor(name, unit = '') {
  let channel = channelIndex.get(name)
  if (!channel) {
    channel = addChannel(name, unit)
    channelIndex.set(name, channel)
  }
  return channel
}

/** 重置解析器状态（新会话开始 / 切换接入通道时调用） */
export function resetParser() {
  buffer = ''
  headerNames = []
  channelIndex.clear()
  origin = performance.now()
}

/** 新会话 / 自动重连后重置 ePath 32 位时间戳累加器 */
export function resetEpathClock(preserveElapsed = false) {
  epathLastStamp = null
  if (!preserveElapsed) {
    epathElapsedUs = 0
    epathLastBatchAt = null
  }
}

/** 连接 ePath 设备时先建好固定通道，避免只收到 CH1/CH2 这类占位名 */
export function setEpathChannels(names) {
  headerNames = (names || []).map((name) => String(name).replace(/[()（）]/g, '').trim())
  channelIndex.clear()
  headerNames.forEach((name) => channelFor(name, unitForChannel(name)))
  signal.mark()
}

/** GNSS / NMEA 文本：不做 CSV 建轨，只进监视区与车辆目录留档 */
export function ingestRawLine(line) {
  const text = String(line ?? '')
  if (!text.trim()) return false
  receiveGps(text)
  if (onLineHook) onLineHook(text, null)
  if (onRecordHook) onRecordHook(text)
  signal.mark()
  return true
}

/**
 * 主进程送来的 ePath 批次：[[stampMicros, values], ...]
 * 时间戳是 32 位 micros，按旧版逻辑处理回绕；同时派生「合加速度」通道。
 */
export function ingestEpathBatch(batch) {
  if (!Array.isArray(batch) || !batch.length) return false

  const receivedAt = performance.now()
  const calibration = calibrationForVehicle()
  for (const item of batch) {
    if (!Array.isArray(item)) continue
    const [stamp, values] = item
    if (!Array.isArray(values)) continue

    let t = epathElapsedUs / 1e6
    if (epathLastStamp === null) {
      if (epathLastBatchAt !== null) {
        const start = t
        epathElapsedUs += Math.max(1, Math.round((receivedAt - epathLastBatchAt) * 1000))
        t = epathElapsedUs / 1e6
        onRecordHook?.('#EPATH_RESUMED,' + start + ',' + t)
      }
      epathLastStamp = stamp
    } else {
      const delta = (stamp - epathLastStamp) >>> 0
      epathElapsedUs += delta > 2147483648 ? 1000 : delta
      epathLastStamp = stamp
      t = epathElapsedUs / 1e6
    }

    values.forEach((value, i) => {
      if (!Number.isFinite(value)) return
      const name = headerNames[i] || `CH${i + 1}`
      pushSample(channelFor(name, unitForChannel(name)), t, value)
    })

    if ([3, 4, 5].every((i) => Number.isFinite(values[i]))) {
      pushSample(channelFor('合加速度', unitForChannel('合加速度')), t, Math.hypot(values[3], values[4], values[5]))
    }
    const calibrated = values.length === 12 ? calibratedTravel(values[11], calibration) : NaN
    if (Number.isFinite(calibrated)) pushSample(channelFor('校准位移', 'mm'), t, calibrated)
    epathLastBatchAt = receivedAt
    meta.serial.lines++
    if (onRecordHook) {
      const recordedValues = values.length === 12 ? [...values, calibrated] : values
      const names = values.map((_, i) => headerNames[i] || ('CH' + (i + 1)))
      if (values.length === 12) names.push('校准位移')
      const row = [t, ...recordedValues].map((value) => Number.isFinite(value) ? String(value) : '').join(',')
      const headers = names.map((name) => {
        const unit = unitForChannel(name)
        return values.length === 12 && unit ? name + ' (' + unit + ')' : name
      })
      onRecordHook(row, ['time', ...headers].join(','))
    }
  }

  const last = batch[batch.length - 1]
  const values = Array.isArray(last) ? last[1] : null
  if (Array.isArray(values) && values.length) {
    const line = values.map((v) => (Number.isFinite(v) ? v.toFixed(4) : '')).join(',')
    if (onLineHook) onLineHook(line, null)
  }
  signal.mark()
  return true
}

/**
 * 把一行文本按协议解析后并入当前会话。
 * 串口和 TCP 共用这一入口，保证两种接入的数据管线完全一致。
 */
export function feedLine(line, config) {
  const parsed = parseLine(line, config)
  if (parsed) ingest(parsed)
  if (onLineHook) onLineHook(line, parsed)
  if (onRecordHook) onRecordHook(line)
  signal.mark()
  return parsed
}

/** 把一行解析结果并入当前会话 */
export function ingest(parsed) {
  if (!parsed) return false
  if (parsed.header) {
    headerNames = parsed.header.map((h) => h.replace(/[()（）]/g, '').trim())
    headerNames.forEach((name) => channelFor(name))
    return true
  }
  const t = parsed.time !== undefined
    ? parsed.time
    : (performance.now() - origin) / 1000

  if (parsed.named) {
    for (const [name, value] of Object.entries(parsed.named)) {
      pushSample(channelFor(name), t, value)
    }
  } else if (parsed.values) {
    parsed.values.forEach((value, i) => {
      const name = headerNames[i] || `CH${i + 1}`
      pushSample(channelFor(name), t, value)
    })
  }
  meta.serial.lines++
  return true
}

/* ------------------------------------------------------------------ */
/* 连接                                                                */
/* ------------------------------------------------------------------ */

function notifyState() {
  if (onStateHook) onStateHook(meta.serial.status)
}

function describePort(info) {
  if (!info) return { label: '串口设备', usb: '' }
  const vid = info.usbVendorId?.toString(16).padStart(4, '0')
  const pid = info.usbProductId?.toString(16).padStart(4, '0')
  const usb = info.usbVendorId ? `VID:${vid} PID:${pid}` : ''
  return { label: usb || '串口设备', usb }
}

function friendlyError(error) {
  const name = error?.name || ''
  if (name === 'NotFoundError') return '未选择串口设备'
  if (name === 'NetworkError') return '串口打开失败，可能被其他程序占用'
  if (name === 'SecurityError') return '串口权限被拒绝'
  if (name === 'InvalidStateError') return '串口已断开'
  return error?.message || String(error)
}

/**
 * 打开串口并开始读取。
 * @param {{baudRate:number, dataBits:number, stopBits:number, parity:string,
 *          flowControl:string, bufferSize:number, protocol:string,
 *          delimiter:string, useFirstAsTime:boolean}} options
 */
export async function connect(options) {
  if (!isSupported()) throw new Error('当前环境不支持 Web Serial，请使用 Chrome / Edge 或桌面版')
  if (meta.serial.status === 'connected') return

  meta.serial.error = ''
  meta.serial.status = 'connecting'
  notifyState()

  try {
    port = await navigator.serial.requestPort()
    await port.open({
      baudRate: options.baudRate,
      dataBits: options.dataBits,
      stopBits: options.stopBits,
      parity: options.parity,
      flowControl: options.flowControl,
      bufferSize: options.bufferSize || 4096,
    })
  } catch (error) {
    meta.serial.status = 'error'
    meta.serial.error = friendlyError(error)
    notifyState()
    port = null
    throw new Error(meta.serial.error)
  }

  const info = describePort(port.getInfo?.())
  meta.serial.portLabel = info.label
  meta.serial.usb = info.usb
  meta.serial.baudRate = options.baudRate
  meta.serial.status = 'connected'
  meta.serial.error = ''
  notifyState()

  writer = port.writable.getWriter()
  keepReading = true
  buffer = ''
  headerNames = []
  channelIndex.clear()
  startLiveSession()
  origin = performance.now()
  readLoop(options)
}

async function readLoop(options) {
  const decoder = new TextDecoder()
  try {
    while (keepReading && port?.readable) {
      reader = port.readable.getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (!value) continue
          meta.serial.bytesIn += value.byteLength
          buffer += decoder.decode(value, { stream: true })
          let index
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).replace(/\r$/, '')
            buffer = buffer.slice(index + 1)
            if (!line.trim()) continue
            const parsed = receiveGps(line) ? null : parseLine(line, options)
            ingest(parsed)
            if (onLineHook) onLineHook(line, parsed)
            if (onRecordHook) onRecordHook(line)
          }
          // 长时间没有换行的设备：防止缓冲无限增长
          if (buffer.length > 8192) {
            const line = buffer
            buffer = ''
            const parsed = receiveGps(line) ? null : parseLine(line, options)
            ingest(parsed)
            if (onLineHook) onLineHook(line, parsed)
            if (onRecordHook) onRecordHook(line)
          }
          signal.mark()
        }
      } finally {
        try { reader.releaseLock() } catch { /* 已释放 */ }
        reader = null
      }
    }
  } catch (error) {
    if (keepReading) {
      meta.serial.status = 'error'
      meta.serial.error = friendlyError(error)
      notifyState()
    }
  } finally {
    if (meta.serial.status === 'connected' && !keepReading) {
      meta.serial.status = 'idle'
      notifyState()
    }
    refreshStats(true)
  }
}

/** 采集结束时把这次会话登记到本地资产 */
function archiveSession() {
  if (!meta.channels.length || !totalSamples()) return
  recordSession({
    session: meta.fields.session,
    company: meta.fields.company,
    project: meta.fields.project,
    vehicle: meta.fields.vehicle,
    source: meta.source === 'serial' ? 'serial' : 'simulated',
    channels: meta.channels.length,
    samples: totalSamples(),
  })
  // 采集结束时强制落盘一次，保证最新数据可恢复
  persistCurrent({ auto: true }).catch(() => {})
}

export async function disconnect() {
  keepReading = false
  try { await reader?.cancel() } catch { /* ignore */ }
  try { writer?.releaseLock() } catch { /* ignore */ }
  writer = null
  try { await port?.close() } catch { /* ignore */ }
  port = null
  reader = null
  meta.serial.status = 'idle'
  meta.serial.rate = 0
  notifyState()
  refreshStats(true)
  archiveSession()
}

/** 已授权过的端口可以直接重连，不用再选一次 */
export async function reconnectLast(options) {
  if (!isSupported()) throw new Error('当前环境不支持 Web Serial')
  const ports = await navigator.serial.getPorts()
  if (!ports.length) throw new Error('没有已授权的串口，请先点「连接串口」')
  port = ports[0]
  meta.serial.error = ''
  meta.serial.status = 'connecting'
  notifyState()
  try {
    await port.open({
      baudRate: options.baudRate,
      dataBits: options.dataBits,
      stopBits: options.stopBits,
      parity: options.parity,
      flowControl: options.flowControl,
      bufferSize: options.bufferSize || 4096,
    })
  } catch (error) {
    meta.serial.status = 'error'
    meta.serial.error = friendlyError(error)
    notifyState()
    port = null
    throw new Error(meta.serial.error)
  }
  const info = describePort(port.getInfo?.())
  meta.serial.portLabel = info.label
  meta.serial.usb = info.usb
  meta.serial.baudRate = options.baudRate
  meta.serial.status = 'connected'
  notifyState()
  writer = port.writable.getWriter()
  keepReading = true
  buffer = ''
  headerNames = []
  channelIndex.clear()
  startLiveSession()
  origin = performance.now()
  readLoop(options)
}

/* ------------------------------------------------------------------ */
/* 发送                                                                */
/* ------------------------------------------------------------------ */

export function hexToBytes(text) {
  const clean = text.replace(/0x/gi, '').replace(/[\s,]+/g, '')
  if (!clean) return new Uint8Array(0)
  if (/[^0-9a-fA-F]/.test(clean)) throw new Error('HEX 报文含非法字符')
  const padded = clean.length % 2 ? `0${clean}` : clean
  const bytes = new Uint8Array(padded.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

export async function send(text, { hex = false, appendNewline = true } = {}) {
  if (!writer) throw new Error('串口未连接')
  const payload = hex
    ? hexToBytes(text)
    : new TextEncoder().encode(appendNewline ? `${text}\r\n` : text)
  if (!payload.length) return 0
  await writer.write(payload)
  meta.serial.bytesOut += payload.length
  return payload.length
}

/* ------------------------------------------------------------------ */
/* 演示数据流（无硬件时验证界面）                                        */
/* ------------------------------------------------------------------ */

let demoTimer = null

export function demoStreamRunning() {
  return demoTimer !== null
}

/** 姿态传感器演示数据：IMU 六轴 + 温度，和真实 MPU6050 报文格式一致 */
const IMU_CHANNELS = [
  ['横滚角', '°'],
  ['俯仰角', '°'],
  ['偏航角', '°'],
  ['加速度X', 'g'],
  ['加速度Y', 'g'],
  ['加速度Z', 'g'],
  ['角速度X', '°/s'],
  ['角速度Y', '°/s'],
  ['角速度Z', '°/s'],
  ['IMU温度', '°C'],
]

/** 生成一帧姿态数据，供演示流和测试共用 */
export function demoImuFrame(t) {
  const roll = 12 * Math.sin(t * 0.73) + 3.5 * Math.sin(t * 2.1)
  const pitch = 8 * Math.sin(t * 1.04 + 1.4) + 2 * Math.sin(t * 3.5)
  const yaw = 180 + 40 * Math.sin(t * 0.31)
  const ax = 0.18 * Math.sin(t * 1.3)
  const ay = 0.12 * Math.cos(t * 1.1)
  const az = 1 + 0.06 * Math.sin(t * 2.2)
  const gx = 24 * Math.sin(t * 1.7)
  const gy = 16 * Math.cos(t * 1.4 + 0.6)
  const gz = 9 * Math.sin(t * 0.9 + 1.2)
  const temp = 36 + 1.8 * Math.sin(t * 0.08)
  return [roll, pitch, yaw, ax, ay, az, gx, gy, gz, temp]
}

export function startDemoStream() {
  if (demoTimer) return
  startLiveSession('serial', false)
  channelIndex.clear()
  const travel = addChannel('前悬挂行程', 'mm')
  const imu = IMU_CHANNELS.map(([name, unit]) => addChannel(name, unit))
  channelIndex.set('前悬挂行程', travel)
  imu.forEach((channel, i) => channelIndex.set(IMU_CHANNELS[i][0], channel))
  let t = 0
  let tick = 0
  origin = performance.now()
  meta.serial.portLabel = 'IMU 演示数据流'
  meta.serial.usb = '模拟姿态传感器'
  meta.serial.status = 'connected'
  notifyState()

  demoTimer = setInterval(() => {
    const step = 0.02
    t += step
    tick++
    const travelValue = 34 + 11 * Math.sin(t * 1.04) + 5 * Math.sin(t * 3.34)
    const frame = demoImuFrame(t)
    pushSample(travel, t, travelValue)
    frame.forEach((value, i) => pushSample(imu[i], t, value))
    meta.serial.lines++
    meta.serial.bytesIn += 72
    signal.mark()
    // 每 5 帧吐一行报文，让监视区也有内容（100 Hz 全量刷屏没法看）
    if (tick % 5 === 0) {
      const line = `${t.toFixed(2)},${frame[0].toFixed(2)},${frame[1].toFixed(2)},${frame[2].toFixed(2)},`
        + `${frame[3].toFixed(3)},${frame[4].toFixed(3)},${frame[5].toFixed(3)},`
        + `${frame[6].toFixed(1)},${frame[7].toFixed(1)},${frame[8].toFixed(1)},${frame[9].toFixed(1)}`
      if (onLineHook) onLineHook(line, null)
    }
  }, 20)
}

export function stopDemoStream() {
  if (demoTimer) {
    clearInterval(demoTimer)
    demoTimer = null
  }
  meta.serial.status = 'idle'
  meta.serial.portLabel = '—'
  meta.serial.usb = ''
  meta.serial.rate = 0
  notifyState()
  refreshStats(true)
  archiveSession()
}

if (typeof navigator !== 'undefined' && 'serial' in navigator) {
  navigator.serial.addEventListener('disconnect', () => {
    if (meta.serial.status === 'connected') {
      meta.serial.status = 'idle'
      meta.serial.error = '设备已拔出'
      notifyState()
    }
  })
}
