import { describe, it, expect } from 'vitest'
import { encodeWaveform, decodeWaveform, uniformStep, estimateRawBytes } from '../src/waveform'

function makeChannels(n = 2000, jitter = false) {
  return Array.from({ length: 3 }, (_, k) => ({
    name: `通道${k}`,
    unit: 'mm',
    color: '#ccff00',
    time: Array.from({ length: n }, (_, i) => 1700000000 + i * 0.01 + (jitter ? Math.sin(i) * 0.003 : 0)),
    values: Array.from({ length: n }, (_, i) => 34 + 11 * Math.sin(i * 0.02 + k)),
  }))
}

describe('波形列式压缩 EVZ2', () => {
  it('等间隔采样判定正确，带抖动时不误判', () => {
    const [regular] = makeChannels(100)
    const [irregular] = makeChannels(100, true)
    expect(uniformStep(regular.time)).toBeCloseTo(0.01, 6)
    expect(uniformStep(irregular.time)).toBe(0)
  })

  it('往返还原通道名、单位、颜色、时间与数值', async () => {
    const channels = makeChannels()
    channels[1].values[10] = NaN
    const packed = await encodeWaveform(channels)
    const back = await decodeWaveform(packed)
    expect(back).toHaveLength(3)
    expect(back[0]).toMatchObject({ name: '通道0', unit: 'mm', color: '#ccff00' })
    expect(back[0].time).toHaveLength(2000)
    expect(back[0].time[1999]).toBeCloseTo(channels[0].time[1999], 3)
    expect(back[0].values[123]).toBeCloseTo(channels[0].values[123], 4)
    expect(Number.isNaN(back[1].values[10])).toBe(true)
  })

  it('非等间隔通道也完整还原时间轴', async () => {
    const channels = makeChannels(500, true)
    const packed = await encodeWaveform(channels)
    const back = await decodeWaveform(packed)
    for (let i = 0; i < 500; i++) {
      expect(back[0].time[i]).toBeCloseTo(channels[0].time[i], 6)
    }
  })

  it('压缩后小于列式原始数据，且远小于 CSV 文本', async () => {
    const channels = makeChannels(6000)
    const packed = await encodeWaveform(channels)
    const csvBytes = channels.reduce((sum, c) => sum + c.time.length * 32, 0)
    expect(packed.storedBytes).toBeLessThan(packed.rawBytes)
    expect(packed.storedBytes).toBeLessThan(csvBytes / 4)
    expect(packed.format).toBe('EVZ2')
  })

  it('估算原始字节数与输出一致（等间隔时间列省略）', async () => {
    const channels = makeChannels(1000)
    const packed = await encodeWaveform(channels)
    expect(packed.rawBytes).toBe(estimateRawBytes(channels))
  })

  it('空输入返回 null，损坏数据抛出错误', async () => {
    expect(await encodeWaveform([])).toBeNull()
    await expect(decodeWaveform({ bytes: new Uint8Array([1, 2, 3]), compressed: false }))
      .rejects.toThrow('存档格式不正确')
  })
})
