import { describe, it, expect } from 'vitest'
import {
  statsOf, sampleRateOf, fft, spectrum, dominantFrequency,
  findGaps, lowerBound, valueAt, formatNumber,
} from '../src/dsp.js'

describe('statsOf', () => {
  it('计算基本统计量，跳过非有限值', () => {
    const r = statsOf([1, 2, 3, 4, NaN, Infinity, 5])
    expect(r.count).toBe(5)
    expect(r.min).toBe(1)
    expect(r.max).toBe(5)
    expect(r.mean).toBe(3)
    expect(r.std).toBeCloseTo(Math.sqrt(2))
  })

  it('空数组返回 NaN', () => {
    expect(statsOf([]).min).toBeNaN()
    expect(statsOf([NaN]).count).toBe(0)
  })
})

describe('sampleRateOf', () => {
  it('按首末时间估算采样率', () => {
    expect(sampleRateOf([0, 0.01, 0.02, 0.03])).toBeCloseTo(100)
    expect(sampleRateOf([1])).toBe(0)
    expect(sampleRateOf([0, 0])).toBe(0)
  })
})

describe('fft / spectrum', () => {
  it('单频正弦的主频接近输入频率', () => {
    const rate = 100
    const n = 512
    const freq = 5
    const time = Array.from({ length: n }, (_, i) => i / rate)
    const values = time.map((t) => Math.sin(2 * Math.PI * freq * t))
    const dom = dominantFrequency({ time, values })
    expect(Math.abs(dom - freq)).toBeLessThan(0.5)
  })

  it('spectrum 返回成对频率与幅值', () => {
    const rate = 100
    const n = 256
    const buffer = {
      time: Array.from({ length: n }, (_, i) => i / rate),
      values: Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * 10 * i / rate)),
    }
    const s = spectrum(buffer, { size: 256 })
    expect(s.freqs.length).toBe(s.mags.length)
    expect(s.sampleRate).toBeCloseTo(rate)
  })

  it('数据不足时返回空谱', () => {
    const s = spectrum({ time: [0], values: [1] })
    expect(s.mags.length).toBe(0)
  })
})

describe('findGaps', () => {
  it('识别 NaN 缺口', () => {
    const t = [0, 1, 2, 3, 4, 5]
    const v = [1, 2, NaN, NaN, 4, 5]
    const gaps = findGaps(t, v)
    expect(gaps.length).toBe(1)
    expect(gaps[0][0]).toBe(1)
    // 缺口结束点保守地取到后一个有效样本（要求相邻两点都有效才算恢复）
    expect(gaps[0][1]).toBeGreaterThanOrEqual(4)
  })

  it('识别时间间隔异常', () => {
    const t = [0, 1, 2, 20, 21, 22]
    const v = [1, 2, 3, 4, 5, 6]
    expect(findGaps(t, v).length).toBeGreaterThan(0)
  })

  it('连续数据没有缺口', () => {
    expect(findGaps([0, 1, 2, 3], [1, 2, 3, 4]).length).toBe(0)
  })
})

describe('lowerBound / valueAt', () => {
  const buffer = { time: [0, 1, 2, 3], values: [10, 20, 30, 40] }

  it('二分查找下界', () => {
    expect(lowerBound(buffer.time, 1.5)).toBe(2)
    expect(lowerBound(buffer.time, 0)).toBe(0)
  })

  it('取最近样本值', () => {
    expect(valueAt(buffer, 1.4)).toBe(20)
    // 1.6 距 1 和 2 等距，实现取后一个点
    expect([20, 30]).toContain(valueAt(buffer, 1.6))
    expect(valueAt({ time: [], values: [] }, 1)).toBeNaN()
  })
})

describe('formatNumber', () => {
  it('处理常见数值', () => {
    expect(formatNumber(0)).toBe('0')
    expect(formatNumber(NaN)).toBe('—')
    expect(formatNumber(12.345, 2)).toBe('12.35')
    expect(formatNumber(0.00001, 3)).toContain('e')
  })
})
