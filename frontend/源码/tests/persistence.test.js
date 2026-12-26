import 'fake-indexeddb/auto'
import { beforeEach, describe, it, expect } from 'vitest'
import { meta, buffers } from '../src/store'
import {
  persistCurrent, listPersisted, getPersisted, clearPersisted,
  prunePersisted, storageStats, deletePersisted,
} from '../src/persistence'

function seed(n = 200) {
  meta.channels.splice(0)
  buffers.clear()
  meta.channels.push({ id: 't1', name: '行程', unit: 'mm', color: '#fff' })
  meta.channels.push({ id: 't2', name: '俯仰', unit: '°', color: '#0f0' })
  buffers.set('t1', {
    time: Array.from({ length: n }, (_, i) => 1700000000 + i * 0.01),
    values: Array.from({ length: n }, (_, i) => 34 + Math.sin(i * 0.05)),
  })
  buffers.set('t2', {
    time: Array.from({ length: n }, (_, i) => 1700000000 + i * 0.01),
    values: Array.from({ length: n }, (_, i) => Math.sin(i * 0.05) * 4),
  })
}

async function rawPut(record) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('eesix-data', 2)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  await new Promise((resolve, reject) => {
    const tx = db.transaction('sessions', 'readwrite')
    tx.objectStore('sessions').put(record)
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

describe('压缩存档与环形缓冲', () => {
  beforeEach(async () => {
    await clearPersisted()
    meta.fields.session = 'SIM-001'
    seed()
  })

  it('保存后列表是轻量的，完整读取能还原全部采样', async () => {
    const info = await persistCurrent({ auto: true })
    const list = await listPersisted()
    expect(list).toHaveLength(1)
    expect(list[0].channels[0].time).toBeUndefined()
    expect(list[0].format).toBe('EVZ2')
    expect(info.storedBytes).toBeLessThan(info.rawBytes)

    const full = await getPersisted(info.id)
    expect(full.channels).toHaveLength(2)
    expect(full.channels[0].time).toHaveLength(200)
    expect(full.channels[1].values[50]).toBeCloseTo(Math.sin(2.5) * 4, 4)
  })

  it('同一会话的自动保存互相覆盖，手动保存另存一份', async () => {
    await persistCurrent({ auto: true })
    seed()
    await persistCurrent({ auto: true })
    expect(await listPersisted()).toHaveLength(1)

    await persistCurrent({ auto: false, name: '手动存档' })
    const all = await listPersisted()
    expect(all).toHaveLength(2)
    expect(all.some((r) => !r.auto && r.name === '手动存档')).toBe(true)
  })

  it('超过条数上限时按时间淘汰最旧的自动存档', async () => {
    for (let i = 0; i < 26; i++) {
      meta.fields.session = `SIM-${String(i).padStart(3, '0')}`
      seed(40)
      await persistCurrent({ auto: true })
    }
    expect(await listPersisted()).toHaveLength(24)
    const stats = await storageStats()
    expect(stats.count).toBe(24)
    expect(stats.autoCount).toBe(24)
  })

  it('总容量超限时淘汰旧存档，释放空间', async () => {
    for (let i = 0; i < 6; i++) {
      meta.fields.session = `BIG-${i}`
      seed(400)
      await persistCurrent({ auto: true })
    }
    const before = await storageStats()
    const removed = await prunePersisted({ maxBytes: Math.floor(before.storedBytes / 2) })
    const after = await storageStats()
    expect(removed).toBeGreaterThan(0)
    expect(after.storedBytes).toBeLessThanOrEqual(Math.floor(before.storedBytes / 2))
    expect(after.count).toBeLessThan(before.count)
  })

  it('兼容 v1 未压缩存档', async () => {
    await rawPut({
      id: 'OLD1', name: '旧版存档', auto: false, savedAt: '2026/1/1 00:00:00', savedMs: 1,
      channels: [{ name: '旧通道', unit: 'mm', color: '#fff', time: [1, 2, 3], values: [7, 8, 9] }],
    })
    const list = await listPersisted()
    expect(list[0].channels[0].time).toBeUndefined()
    const full = await getPersisted('OLD1')
    expect(full.channels[0].values[2]).toBe(9)
    expect(full.channels[0].time[2]).toBe(3)
  })

  it('删除与清空同时清理元信息和波形', async () => {
    const a = await persistCurrent({ auto: true })
    expect(await getPersisted(a.id)).not.toBeNull()
    await deletePersisted(a.id)
    expect(await getPersisted(a.id)).toBeNull()
  })
})
