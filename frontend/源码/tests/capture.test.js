
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ingestEpathBatch, resetEpathClock, resetParser, setEpathChannels, setRecordHook } from '../src/serial'
import { startLiveSession } from '../src/store'
import { captureStatus, flushCapture, recordLiveLine, startLiveCapture, stopLiveCapture, setCurrentDir } from '../src/vehicle-fs'

let writes
let selectedDir
let write
let paths

beforeEach(() => {
  writes = []
  paths = new Map()
  selectedDir = ''
  write = vi.fn(async (request) => {
    writes.push(request)
    const path = request.dir + '/' + request.filename
    const existing = paths.get(path) || ''
    expect(request.captureOffset).toBeLessThanOrEqual(Buffer.byteLength(existing))
    const next = Buffer.concat([Buffer.from(existing).subarray(0, request.captureOffset), Buffer.from(request.content)])
    paths.set(path, next.toString())
    return { path, bytes: next.length }
  })
  vi.stubGlobal('window', { vehicleFs: { available: true, write } })
  vi.stubGlobal('localStorage', { getItem: () => selectedDir })
  vi.stubGlobal('crypto', { randomUUID: () => 'abcd1234-0000-0000-0000-000000000000' })
  startLiveSession('tcp')
  resetParser()
  resetEpathClock()
  setEpathChannels(['横滚角', '俯仰角'])
  setRecordHook(recordLiveLine)
})

afterEach(async () => {
  await flushCapture()
  stopLiveCapture()
  await flushCapture()
  setRecordHook(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('continuous capture', () => {
  it('persists every ePath frame at full precision, with CSV header, and keeps text separate', async () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    startLiveCapture()
    ingestEpathBatch([[10, [1.23456789, NaN]], [20010, [2, 3]]])
    resetEpathClock(true)
    now += 2000
    ingestEpathBatch([[42, [4, 5]], [20042, [6, 7]]])
    recordLiveLine('#GNSS,1,2')
    expect(await flushCapture()).toBe(true)
    const csv = writes.find((entry) => entry.filename.endsWith('.csv'))
    const log = writes.find((entry) => entry.filename.endsWith('.log'))
    expect(csv.dir).toBe('.')
    expect(csv.content).toBe('time,横滚角,俯仰角\r\n0,1.23456789,\r\n0.02,2,3\r\n2.02,4,5\r\n2.04,6,7\r\n')
    expect(log.content).toBe('#EPATH_RESUMED,0.02,2.02\r\n#GNSS,1,2\r\n')
    expect(captureStatus.written).toBe(6)
  })

  it('retries at the confirmed offset after a lost write response', async () => {
    const persist = write.getMockImplementation()
    startLiveCapture()
    recordLiveLine('old')
    await flushCapture()
    write.mockImplementationOnce(async (request) => {
      await persist(request)
      throw Error('temporary disk response failure')
    })
    recordLiveLine('new')
    expect(await flushCapture()).toBe(false)
    expect(captureStatus.error).toContain('temporary')
    expect(await flushCapture()).toBe(true)
    expect([...paths.values()]).toEqual(['old\r\nnew\r\n'])
    expect(captureStatus.error).toBe('')
  })

  it('drains a stopped session while pinning its original vehicle directory', async () => {
    let release
    const wait = new Promise(resolve => { release = resolve })
    const persist = write.getMockImplementation()
    write.mockImplementationOnce(async (request) => { await wait; return persist(request) })
    selectedDir = 'original vehicle'
    startLiveCapture()
    recordLiveLine('first')
    const drained = flushCapture()
    recordLiveLine('tail')
    selectedDir = 'another vehicle'
    stopLiveCapture()
    expect(write).toHaveBeenCalledTimes(1)
    release()
    expect(await drained).toBe(true)
    expect(writes.map(({ dir }) => dir)).toEqual(['original vehicle', 'original vehicle'])
    expect([...paths.values()]).toEqual(['first\r\ntail\r\n'])
  })

  it('routes new samples to the selected vehicle without moving previously queued samples', async () => {
    selectedDir = 'vehicle-a'
    startLiveCapture()
    recordLiveLine('0,1', 'time,roll')
    setCurrentDir('vehicle-b', { switchCapture: true })
    recordLiveLine('1,2', 'time,roll')
    expect(await flushCapture()).toBe(true)
    expect(writes.map(({ dir, content }) => [dir, content])).toEqual([
      ['vehicle-a', 'time,roll\r\n0,1\r\n'],
      ['vehicle-b', 'time,roll\r\n1,2\r\n'],
    ])
  })
})

 
it('saves only samples received between start and stop', async () => {
  recordLiveLine('before')
  startLiveCapture()
  recordLiveLine('recorded')
  stopLiveCapture()
  expect(captureStatus.saving).toBe(true)
  recordLiveLine('after')
  expect(await flushCapture()).toBe(true)
  expect(captureStatus.saving).toBe(false)
  expect(captureStatus.written).toBe(1)
  expect([...paths.values()]).toEqual(['recorded\r\n'])
})
