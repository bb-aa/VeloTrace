/**
 * 会话持久化层：IndexedDB 边采边存。
 *
 * v2 起波形按列压缩存放（EVZ2），元信息与二进制分 store：
 * - sessions：轻量元信息，列表页只读它，不加载波形
 * - blobs：压缩后的波形字节，恢复会话时才解码
 *
 * 环形缓冲策略：
 * - 同一会话的自动保存互相覆盖（按 dedupeKey），长时间采集不堆积副本
 * - 自动存档最多 MAX_RECORDS 条，总占用最多 MAX_BYTES，超出按时间从旧到新淘汰
 * - 手动存档不受条数限制，但在容量淘汰时同样按时间参与
 * - 兼容 v1 未压缩存档（无 format 字段时直接读 channels）
 */
import { meta, buffers } from './store'
import { encodeWaveform, decodeWaveform } from './waveform'

const DB_NAME = 'eesix-data'
const SESSIONS = 'sessions'
const BLOBS = 'blobs'
const VERSION = 2
const MAX_POINTS = 20000
const MAX_RECORDS = 24
const MAX_BYTES = 256 * 1024 * 1024

let dbPromise = null

export function isPersistenceAvailable() {
  return typeof indexedDB !== 'undefined'
}

function open() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      const tx = request.transaction
      const sessions = db.objectStoreNames.contains(SESSIONS)
        ? tx.objectStore(SESSIONS)
        : db.createObjectStore(SESSIONS, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS, { keyPath: 'id' })
      if (!sessions.indexNames.contains('dedupeKey')) {
        sessions.createIndex('dedupeKey', 'dedupeKey', { unique: false })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return dbPromise
}

function tx(stores, mode, fn) {
  const names = Array.isArray(stores) ? stores : [stores]
  return open().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(names, mode)
    const handles = names.map((name) => transaction.objectStore(name))
    let result
    try {
      result = fn(...handles)
    } catch (error) {
      reject(error)
      return
    }
    transaction.oncomplete = () => {
      // IDBRequest 在事务完成时 result 已就绪；不存在时为 undefined，
      // 不能用 ?? 回退成 request 对象本身
      resolve(result && typeof result === 'object' && 'result' in result ? result.result : result)
    }
    transaction.onerror = () => reject(transaction.error)
  }))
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

let saveSeq = 0
function stamp() {
  // 仅用毫秒时间戳时，同一毫秒内的多次保存会生成相同 id 互相覆盖
  saveSeq = (saveSeq + 1) % 46656
  return `${Date.now().toString(36)}${saveSeq.toString(36).padStart(3, '0')}`.toUpperCase()
}

function dedupeKeyOf() {
  const f = meta.fields
  return [f.company, f.project, f.vehicle, f.session].join('|')
}

function sortNewest(a, b) {
  const byTime = (b.savedMs || 0) - (a.savedMs || 0)
  return byTime || String(b.savedAt || '').localeCompare(String(a.savedAt || ''))
}

/** 旧版存档没有 storedBytes，按 JS 数组的结构化克隆开销估算 */
function legacyBytes(record) {
  return (record.channels || []).reduce((sum, c) => sum + (c.time?.length || 0) * 16, 0)
}

function bytesOf(record) {
  return record.storedBytes || legacyBytes(record)
}

/** 找到同一会话已有的自动存档，用于覆盖而不是堆积 */
async function findAutoId(key) {
  if (!key) return null
  const found = await tx(SESSIONS, 'readonly', (store) => store.index('dedupeKey').get(key))
  return found?.id || null
}

/** 环形淘汰：先按条数，再按总容量；返回被删记录数 */
export async function prunePersisted({ maxRecords = MAX_RECORDS, maxBytes = MAX_BYTES } = {}) {
  const all = await listPersisted()
  const autos = all.filter((r) => r.auto).sort(sortNewest)
  const manual = all.filter((r) => !r.auto).sort(sortNewest)
  const kept = [...autos.slice(0, maxRecords), ...manual]
  const removeIds = new Set(autos.slice(maxRecords).map((r) => r.id))

  let total = kept.reduce((sum, r) => sum + bytesOf(r), 0)
  for (const record of kept.sort((a, b) => (a.savedMs || 0) - (b.savedMs || 0))) {
    if (total <= maxBytes) break
    removeIds.add(record.id)
    total -= bytesOf(record)
  }
  for (const id of removeIds) await deletePersisted(id)
  return removeIds.size
}

/** 把当前内存会话存成一条压缩存档，返回元信息 */
export async function persistCurrent({ auto = false, name } = {}) {
  if (!isPersistenceAvailable()) throw new Error('当前环境不支持 IndexedDB')
  const reduced = []
  let samples = 0
  for (const channel of meta.channels) {
    const buffer = buffers.get(channel.id)
    if (!buffer?.time.length) continue
    const r = thin(buffer.time, buffer.values)
    reduced.push({ name: channel.name, unit: channel.unit || '', color: channel.color, ...r })
    samples += buffer.time.length
  }
  if (!reduced.length) return null

  const packed = await encodeWaveform(reduced)
  if (!packed) return null

  const key = auto ? dedupeKeyOf() : ''
  const existingId = auto ? await findAutoId(key) : null
  const id = existingId || `${auto ? 'A' : 'M'}${stamp()}`
  const now = Date.now()
  const old = existingId ? await tx(SESSIONS, 'readonly', (store) => store.get(existingId)) : null
  const record = {
    id,
    name: name || meta.fields.session || '未命名会话',
    auto,
    dedupeKey: key,
    savedAt: new Date(now).toLocaleString('zh-CN', { hour12: false }),
    savedMs: now,
    firstSavedMs: old?.firstSavedMs || now,
    session: { ...meta.fields },
    source: meta.source,
    // 轻量描述：列表页只需通道名和数量，真正的波形在 blobs 里
    channels: reduced.map(({ name: n, unit, color }) => ({ name: n, unit, color })),
    channelCount: reduced.length,
    samples,
    format: packed.format,
    compressed: packed.compressed,
    rawBytes: packed.rawBytes,
    storedBytes: packed.storedBytes,
    uploaded: false, // 为后续上传队列预留
  }

  await tx([SESSIONS, BLOBS], 'readwrite', (sessions, blobs) => {
    sessions.put(record)
    blobs.put({ id, bytes: packed.bytes, compressed: packed.compressed })
  })
  const removed = await prunePersisted()
  return {
    id: record.id,
    name: record.name,
    channels: record.channelCount,
    samples,
    storedBytes: record.storedBytes,
    rawBytes: record.rawBytes,
    removed,
  }
}

/** 轻量列表：只读元信息，不加载压缩波形 */
export async function listPersisted() {
  if (!isPersistenceAvailable()) return []
  try {
    const all = await tx(SESSIONS, 'readonly', (store) => store.getAll())
    return (all || []).map((record) => {
      if (record.format) return record
      // v1 旧记录：剥掉大数组，只留描述，避免 UI 持有旧数据
      return {
        ...record,
        channels: (record.channels || []).map(({ name, unit, color }) => ({ name, unit, color })),
      }
    }).sort(sortNewest)
  } catch {
    return []
  }
}

/** 完整读取一条存档并解码波形；兼容 v1 未压缩格式 */
export async function getPersisted(id) {
  if (!isPersistenceAvailable()) return null
  const record = await tx(SESSIONS, 'readonly', (store) => store.get(id))
  if (!record) return null
  if (!record.format) {
    return {
      ...record,
      channels: (record.channels || []).map((c) => ({
        name: c.name,
        unit: c.unit || '',
        color: c.color || '',
        time: c.time || [],
        values: c.values || [],
      })),
    }
  }
  const blob = await tx(BLOBS, 'readonly', (store) => store.get(id))
  if (!blob) return null
  try {
    const channels = await decodeWaveform(blob)
    return { ...record, channels }
  } catch {
    return null
  }
}

export function deletePersisted(id) {
  if (!isPersistenceAvailable()) return Promise.resolve()
  return tx([SESSIONS, BLOBS], 'readwrite', (sessions, blobs) => {
    sessions.delete(id)
    blobs.delete(id)
  })
}

export function clearPersisted() {
  if (!isPersistenceAvailable()) return Promise.resolve()
  return tx([SESSIONS, BLOBS], 'readwrite', (sessions, blobs) => {
    sessions.clear()
    blobs.clear()
  })
}

/** 本地占用统计，供资产页展示压缩效果 */
export async function storageStats() {
  const all = await listPersisted()
  const storedBytes = all.reduce((sum, r) => sum + bytesOf(r), 0)
  const rawBytes = all.reduce((sum, r) => sum + (r.rawBytes || legacyBytes(r)), 0)
  return {
    count: all.length,
    autoCount: all.filter((r) => r.auto).length,
    storedBytes,
    rawBytes,
    ratio: storedBytes ? rawBytes / storedBytes : 1,
    limitBytes: MAX_BYTES,
  }
}
