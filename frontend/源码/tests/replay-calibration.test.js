
import { expect, it, vi } from 'vitest'
import { importCsv } from '../src/csv'
import { meta, buffers } from '../src/store'
import { parseSnapshotCsv } from '../src/archive'
import { saveTravelCalibration, calibrationForVehicle, calibratedTravel } from '../src/travel-calibration'
import { ingestEpathBatch, resetParser, resetEpathClock, setEpathChannels, setRecordHook } from '../src/serial'

it('keeps the entire imported time range with legacy units and missing values', async () => {
  const csv = 'time,线性位移\n' + Array.from({ length: 120001 }, (_, i) => i + ',' + (i === 60 ? '' : '15')).join('\n')
  await importCsv({ name: 'ride.csv', text: async () => csv })
  const channel = meta.channels[0]
  const raw = buffers.get(channel.id)
  expect(channel.unit).toBe('mm')
  expect(raw.time).toHaveLength(120001)
  expect(raw.time[0]).toBe(0)
  expect(raw.time.at(-1)).toBe(120000)
  expect(raw.values[60]).toBeNaN()
  expect(parseSnapshotCsv('time,线性位移 (mm),校准位移 (mm)\n0,1,2', 'ride.csv').channels.map(ch => ch.unit)).toEqual(['mm','mm'])
})

it('uses measured points for a vehicle and records raw plus calibrated travel', () => {
  const data = new Map([['eesix.currentVehicleDir', 'calibration-test-bike']])
  vi.stubGlobal('localStorage', { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key,value) })
  const hook = vi.fn()
  try {
    expect(() => saveTravelCalibration('calibration-test-bike', 0.01, 0.01, 20)).toThrow()
    saveTravelCalibration('calibration-test-bike', 0.025, 0.005, 20)
    expect(calibratedTravel(0.015, calibrationForVehicle())).toBeCloseTo(10)
    expect(calibrationForVehicle('other-bike')).toBeNull()
    resetParser()
    resetEpathClock()
    setEpathChannels(['横滚角','俯仰角','偏航角','加速度X','加速度Y','加速度Z','角速度X','角速度Y','角速度Z','温度','应变片','线性位移'])
    setRecordHook(hook)
    ingestEpathBatch([[0, [...Array(11).fill(0), 0.015]]])
    const [row, header] = hook.mock.calls[0]
    const values = row.split(',').map(Number)
    expect(values[12]).toBe(0.015)
    expect(values[13]).toBeCloseTo(10)
    expect(header).toMatch(/线性位移 \(mm\),校准位移 \(mm\)$/)
  } finally {
    setRecordHook(null)
    vi.unstubAllGlobals()
  }
})

