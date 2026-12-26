/**
 * WiFi / TCP 接入层（渲染进程侧）。
 *
 * 浏览器渲染进程开不了裸 TCP socket，真正的 socket 在 Electron 主进程里，
 * 本模块通过预加载桥（window.tcpBridge）与主进程通信：
 *   - 主进程把收到的数据按行拆分后推送过来，这里喂给和串口完全相同的解析管线；
 *   - 界面因此不关心数据来自串口还是 WiFi，波形 / 姿态 / 报告全部复用。
 *
 * 只有打包的桌面版才有 tcpBridge；纯浏览器里 isSupported() 返回 false。
 */
import {
  meta, startLiveSession, refreshStats, totalSamples, loadDemoSession,
} from './store'
import {
  feedLine, resetParser, demoImuFrame,
  setEpathChannels, resetEpathClock, ingestEpathBatch, ingestRawLine,
} from './serial'
import { recordSession } from './registry'
import { persistCurrent } from './persistence'

const PROTOCOL_DEFAULTS = {
  protocol: 'csv',
  delimiter: ',',
  useFirstAsTime: false,
}

/** 记住上次成功的连接配置，重启软件后自动重连（重启后 WiFi 还在，但程序不会自己连） */
const KEY_LAST_CONNECT = 'eesix.lastTcpConnect'

function saveLastConnect(options) {
  try {
    localStorage.setItem(KEY_LAST_CONNECT, JSON.stringify({
      mode: options.mode === 'server' ? 'server' : 'client',
      host: String(options.host || '127.0.0.1'),
      port: Number(options.port),
      protocol: options.protocol || 'csv',
      delimiter: options.delimiter || ',',
      useFirstAsTime: !!options.useFirstAsTime,
    }))
  } catch { /* 隐私模式忽略 */ }
}

function loadLastConnect() {
  try {
    const raw = localStorage.getItem(KEY_LAST_CONNECT)
    const cfg = raw ? JSON.parse(raw) : null
    return cfg && cfg.host && cfg.port ? cfg : null
  } catch { return null }
}

/** 供设备页回填上次连接参数 */
export function lastConnect() {
  return loadLastConnect()
}

/** 重启后自动重连：带多次重试，等硬件端旧连接释放 */
let autoRetryTimer = null
let autoCanceled = false

export async function autoReconnect() {
  const saved = loadLastConnect()
  // 只在确实连过设备时才自动重连；没有配置就不动，避免误清空演示数据、
  // 也避免每次启动都去连一个可能没开机的默认地址。
  if (!saved || saved.mode === 'server') return false
  const cfg = saved
  autoCanceled = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (autoCanceled) return false
    try {
      await connect({ ...cfg, silent: true })
      return true
    } catch {
      if (autoCanceled) return false
      if (attempt < 2) await new Promise((resolve) => {
        autoRetryTimer = setTimeout(() => { autoRetryTimer = null; resolve() }, 1200)
      })
    }
  }
  // 全部重试失败：connect() 已清空会话，恢复演示数据，避免重启后界面空白
  loadDemoSession()
  meta.serial.status = 'idle'
  meta.serial.error = ''
  return false
}

/** 用户手动连接/断开时取消后台自动重连，避免两个连接流程互相 closeTcp 打架 */
export function cancelAutoReconnect() {
  autoCanceled = true
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null }
}

/** ePath 设备的固定地址 / 通道名（中文标题，顺序与报文帧字段一一对应） */
const EPATH_HOST = '192.168.4.1'
const EPATH_PORT = 8080
const EPATH_CHANNELS = [
  '横滚角', '俯仰角', '偏航角', '加速度X', '加速度Y', '加速度Z',
  '角速度X', '角速度Y', '角速度Z', '温度', '应变片', '线性位移',
]
const NMEA_RE = /^#GNSS,|^\$..(?:GGA|RMC),/

let bridge = null
let unsubLine = null
let unsubStatus = null
let unsubFormat = null
let parseConfig = { ...PROTOCOL_DEFAULTS }
let onLineHookFn = null
let onStateHookFn = null
let simRunning = false

export function isSupported() {
  return typeof window !== 'undefined' && !!window.tcpBridge?.available
}

function getBridge() {
  if (!bridge) bridge = window.tcpBridge
  return bridge
}

/** 由界面注入：每行报文的显示回调 / 连接状态变化回调（与串口同款） */
export function setLineHook(fn) { onLineHookFn = fn }
export function setStateHook(fn) { onStateHookFn = fn }

function applyStatus(status) {
  if (typeof status.bytesIn === 'number') meta.serial.bytesIn = status.bytesIn
  if (typeof status.bytesOut === 'number') meta.serial.bytesOut = status.bytesOut
  if (typeof status.frames === 'number') meta.serial.frames = status.frames
  if (typeof status.crcFail === 'number') meta.serial.crcFail = status.crcFail
  if (status.error !== undefined) meta.serial.error = status.error
  if (status.host !== undefined && status.host) meta.serial.usb = `TCP ${status.host}`
  if (status.mode === 'server') meta.serial.usb = 'TCP 服务端'
  if (status.status) {
    const previous = meta.serial.status
    meta.serial.status = status.status
    // 重连后重新同步设备计时，保留会话已经累计的采样时间。
    if (status.status === 'connected' && previous !== 'connected') resetEpathClock(true)
    if (onStateHookFn) onStateHookFn(status.status)
  }
  refreshStats(true)
}

/** 全局订阅 IPC 数据流：在 App 层调用一次，页面切换不解绑，保证后台持续采集 */
export function bind() {
  ensureSubscriptions()
}

function ensureSubscriptions() {
  const b = getBridge()
  if (!b) return
  if (!unsubLine) {
    unsubLine = b.onLine((line) => {
      // ePath 二进制帧由主进程解析成 [[stamp, values], ...] 后通过 IPC 传来
      if (Array.isArray(line)) {
        ingestEpathBatch(line)
        return
      }
      const text = String(line ?? '')
      // GNSS / NMEA 报文更新地图并写入原始日志
      if (NMEA_RE.test(text)) {
        ingestRawLine(text)
        return
      }
      // feedLine 内部已同时触发显示钩子和落盘钩子
      feedLine(text, parseConfig)
    })
  }
  if (!unsubStatus) {
    unsubStatus = b.onStatus((status) => applyStatus(status))
  }
  if (!unsubFormat && typeof b.onFormat === 'function') {
    unsubFormat = b.onFormat((info) => {
      if (info?.format === 'epath') {
        setEpathChannels(EPATH_CHANNELS)
        resetEpathClock(true)
      }
    })
  }
}

/**
 * 建立 TCP 连接。
 * @param {{mode:'client'|'server', host:string, port:number,
 *          protocol:string, delimiter:string, useFirstAsTime:boolean}} options
 */
export async function connect(options) {
  if (!isSupported()) throw new Error('当前环境不支持 TCP 接入，请使用打包的桌面版')
  // 手动连接时取消后台自动重连，避免两个流程同时连接互相清状态
  if (!options.silent) cancelAutoReconnect()
  if (meta.serial.status === 'connected' || meta.serial.status === 'connecting') return

  parseConfig = {
    protocol: options.protocol || 'csv',
    delimiter: options.delimiter || ',',
    useFirstAsTime: !!options.useFirstAsTime,
  }

  meta.serial.error = ''
  meta.serial.status = 'connecting'
  meta.serial.transport = 'tcp'
  if (onStateHookFn) onStateHookFn('connecting')

  ensureSubscriptions()
  const b = getBridge()

  // 先重置会话与解析器，再建立连接：这样服务端先到的表头能被正确建轨
  resetParser()
  startLiveSession('tcp')
  resetEpathClock()
  if (String(options.host).trim() === EPATH_HOST && Number(options.port) === EPATH_PORT) {
    setEpathChannels(EPATH_CHANNELS)
  }

  try {
    const result = await b.connect({
      mode: options.mode === 'server' ? 'server' : 'client',
      host: options.host || '127.0.0.1',
      port: Number(options.port),
    })
    // 主进程已在 connect 时把状态置为 connected / listening，这里补齐界面文案
    meta.serial.portLabel = result.label || (options.mode === 'server' ? `:${options.port}` : `${options.host}:${options.port}`)
    meta.serial.usb = result.mode === 'server' ? 'TCP 服务端' : `TCP ${options.host}`
    // 连接成功即记住，供下次重启自动重连
    if (!options.silent) saveLastConnect(options)
  } catch (error) {
    meta.serial.status = 'error'
    meta.serial.error = error?.message || String(error)
    if (onStateHookFn) onStateHookFn('error')
    throw new Error(meta.serial.error)
  }
}

/** 断开连接，并登记本次会话 */
export async function disconnect() {
  // 手动断开：取消后台自动重连，断开后保持待机，不要再偷偷连回去
  cancelAutoReconnect()
  const b = getBridge()
  if (b) await b.disconnect()
  resetEpathClock()
  meta.serial.status = 'idle'
  meta.serial.rate = 0
  if (onStateHookFn) onStateHookFn('idle')
  refreshStats(true)
  archiveSession()
}

export async function send(text, { hex = false, appendNewline = true } = {}) {
  const b = getBridge()
  if (!b) throw new Error('TCP 桥不可用')
  return b.send({ text, hex, appendNewline })
}

/** 启动内置模拟设备（本进程起 TCP 服务端，循环吐 IMU 数据） */
export async function startSimDevice(port = 9100) {
  if (!isSupported()) throw new Error('当前环境不支持模拟 TCP 设备')
  const b = getBridge()
  await b.simStart({ port })
  simRunning = true
  return port
}

export async function stopSimDevice() {
  const b = getBridge()
  if (b) await b.simStop()
  simRunning = false
}

export function simDeviceRunning() {
  return simRunning
}

/** 采集结束时把这次会话登记到本地资产 */
function archiveSession() {
  if (!meta.channels.length || !totalSamples()) return
  recordSession({
    session: meta.fields.session,
    company: meta.fields.company,
    project: meta.fields.project,
    vehicle: meta.fields.vehicle,
    source: 'serial',
    channels: meta.channels.length,
    samples: totalSamples(),
  })
  persistCurrent({ auto: true }).catch(() => {})
}

/** 供界面在卸载时解绑订阅 */
export function unbind() {
  if (unsubLine) { unsubLine(); unsubLine = null }
  if (unsubStatus) { unsubStatus(); unsubStatus = null }
  if (unsubFormat) { unsubFormat(); unsubFormat = null }
}

// 保持对 demoImuFrame 的引用，便于将来在渲染侧扩展模拟源
void demoImuFrame
