/**
 * 车辆档案文件夹（渲染层）。
 *
 * 把主进程的 vehicleFs 桥包装成界面易用的接口，并负责两件事：
 *  1) 记住“当前车辆”对应的文件夹名（写 localStorage，刷新后仍在）；
 *  2) 实时采集时把原始报文缓冲起来，定时追加写入该文件夹的 CSV，
 *     避免每个采样点都跨进程写一次磁盘。
 */
import { reactive } from 'vue'
import { meta } from './store'

const KEY_DIR = 'eesix.currentVehicleDir'

function bridge() {
  return typeof window !== 'undefined' && window.vehicleFs?.available ? window.vehicleFs : null
}

export function fsAvailable() {
  return !!bridge()
}

function localSanitize(name) {
  return String(name ?? '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80) || '未命名'
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/* ---------------- 当前车辆目录 ---------------- */

export function getCurrentDir() {
  try { return localStorage.getItem(KEY_DIR) || '' } catch { return '' }
}

export function setCurrentDir(dir, { switchCapture = false } = {}) {
  try {
    if (dir) localStorage.setItem(KEY_DIR, dir)
    else localStorage.removeItem(KEY_DIR)
  } catch { /* 隐私模式忽略 */ }
  if (switchCapture && currentCapture && currentCapture.dir !== (dir || '.')) {
    startLiveCapture(dir || '.')
  }
}

export function info() {
  const b = bridge()
  return b ? b.info() : Promise.resolve({ available: false, root: '', exists: false })
}

export function listDirs() {
  const b = bridge()
  return b ? b.list() : Promise.resolve({ root: '', dirs: [] })
}

/** 新建车辆档案时调用：在磁盘上建“名称——编号”文件夹，返回文件夹名 */
export function ensureDir(code, name) {
  const b = bridge()
  return b ? b.ensure({ code, name }) : Promise.resolve({ dir: '', path: '', skipped: true })
}

/** 编辑档案改名/改编号时调用：同步重命名车辆文件夹 */
export function renameDir(dir, code, name) {
  const b = bridge()
  return b ? b.rename({ dir, code, name }) : Promise.resolve({ dir: '' })
}

/** 删除车辆档案时调用：把对应文件夹移到系统回收站 */
export function trashDir(dir) {
  const b = bridge()
  return b ? b.trash({ dir }) : Promise.resolve({ ok: false })
}

export function openFolder(dir, filename = '') {
  const b = bridge()
  return b ? b.open({ dir, filename }) : Promise.resolve({ ok: false })
}

export function pickImport() {
  const b = bridge()
  return b ? b.pick({ dir: getCurrentDir() }) : Promise.resolve({ canceled: true })
}

/** 读取当前车辆文件夹里的一个文本文件（对比页加载数据文件用） */
export async function readDataFile(dir, filename) {
  const b = bridge()
  if (!dir || !b) return null
  try {
    return await b.read({ dir, filename })
  } catch {
    return null
  }
}

/** 写文件到当前车辆文件夹；未启用车辆时静默跳过 */
export async function writeCurrent(filename, content, append = false) {
  const dir = getCurrentDir()
  if (!dir) return { skipped: true }
  const b = bridge()
  if (!b) return { skipped: true }
  try {
    return await b.write({ dir, filename: localSanitize(filename), content, append })
  } catch (err) {
    return { error: err?.message || String(err) }
  }
}

/** 导入会话时把源文件留档一份到当前车辆文件夹 */
export async function archiveImport(file) {
  if (!file || !getCurrentDir()) return null
  try {
    const content = await file.text()
    const name = `导入-${stamp()}-${localSanitize(file.name)}`
    return await writeCurrent(name, content, false)
  } catch {
    return null
  }
}

/* ---------------- 实时数据落盘 ---------------- */

export const captureStatus = reactive({
  active: false, saving: false, error: '', path: '', dir: '', filename: '',
  written: 0, startedAt: null, endedAt: null,
})

const captures = new Set()
let currentCapture = null
let displayedCapture = null
let closing = false

export function startLiveCapture(dir = getCurrentDir() || '.') {
  stopLiveCapture()
  if (!bridge()) return
  const id = globalThis.crypto.randomUUID().slice(0, 8)
  currentCapture = {
    dir,
    name: `实时数据-${localSanitize(meta.fields.session || '会话')}-${stamp()}-${id}`,
    files: new Map(),
    active: true,
    timer: null,
    writing: null,
  }
  captures.add(currentCapture)
  displayedCapture = currentCapture
  Object.assign(captureStatus, {
    active: true, saving: false, path: '', dir: currentCapture.dir, filename: '',
    written: 0, startedAt: performance.now(), endedAt: null,
  })
}

export function recordLiveLine(line, header = '') {
  const capture = currentCapture
  if (!capture || !line || closing) return
  const ext = header ? 'csv' : 'log'
  let file = capture.files.get(ext)
  if (!file) {
    file = { name: `${capture.name}.${ext}`, offset: 0, rows: [], header, count: 0 }
    capture.files.set(ext, file)
  }
  file.rows.push(line)
  scheduleFlush(capture, file.rows.length >= 250 ? 0 : 500)
}

function scheduleFlush(capture, delay) {
  if (capture.writing) return
  if (capture.timer && delay > 0) return
  clearTimeout(capture.timer)
  capture.timer = setTimeout(() => drainCapture(capture), delay)
}

function drainCapture(capture) {
  clearTimeout(capture.timer)
  capture.timer = null
  if (capture.writing) return capture.writing
  const b = bridge()
  if (!b) return Promise.resolve(false)

  capture.writing = (async () => {
    try {
      for (const file of capture.files.values()) {
        const count = file.rows.length
        if (!count) continue
        const prefix = !file.offset && file.header ? file.header + '\r\n' : ''
        const res = await b.write({
          dir: capture.dir,
          filename: file.name,
          content: prefix + file.rows.slice(0, count).join('\r\n') + '\r\n',
          append: true,
          captureOffset: file.offset,
        })
        file.offset = res.bytes
        file.rows.splice(0, count)
        file.count += count
        if (capture === displayedCapture && (!captureStatus.filename || file.header)) {
          captureStatus.path = res.path
          captureStatus.filename = file.name
        }
      }
      capture.error = ''
      return true
    } catch (error) {
      capture.error = error?.message || String(error)
      return false
    }
  })().then((ok) => {
    capture.writing = null
    const pending = [...capture.files.values()].some((file) => file.rows.length)
    if (pending) {
      scheduleFlush(capture, ok ? 0 : 1500)
    } else if (!capture.active) {
      captures.delete(capture)
    }
    captureStatus.error = [...captures].find((item) => item.error)?.error || ''
    if (capture === displayedCapture) {
      captureStatus.saving = !capture.active && pending
      captureStatus.written = [...capture.files.values()].reduce((count, file) => count + file.count, 0)
    }
    return ok
  })
  return capture.writing
}

export async function flushCapture() {
  const pending = [...captures]
  // 先等已在写的批次，再提交等候期间新收到的报文。
  const ready = await Promise.all(pending.map(drainCapture))
  if (!ready.every(Boolean)) return false
  return (await Promise.all(pending.map(drainCapture))).every(Boolean)
}

export async function flushBeforeClose() {
  closing = true
  try {
    return await flushCapture()
  } finally {
    closing = false
  }
}

export function stopLiveCapture() {
  const capture = currentCapture
  if (!capture) return
  currentCapture = null
  capture.active = false
  captureStatus.active = false
  captureStatus.saving = true
  captureStatus.endedAt = performance.now()
  drainCapture(capture)
}

/** 导出钩子：downloadBlob 触发时，把文件同时存一份到当前车辆文件夹 */
export function installExportHook(setHook) {
  setHook((filename, content) => {
    if (!getCurrentDir()) return
    writeCurrent(filename, content, false)
  })
}
