import { describe, it, expect } from 'vitest'
import { assessChannel, assessSession } from '../src/quality.js'

function makeBuffer(time, values) {
  return { time, values }
}

describe('assessChannel', () => {
  it('干净的正弦数据评分为优', () => {
    const n = 500
    const time = Array.from({ length: n }, (_, i) => i * 0.01)
    const values = time.map((t) => Math.sin(t))
    const r = assessChannel(makeBuffer(time, values))
    expect(r.score).toBeGreaterThanOrEqual(90)
    expect(r.grade).toBe('优')
    expect(r.issues.length).toBe(0)
  })

  it('大量缺口拉低分数', () => {
    const n = 100
    const time = Array.from({ length: n }, (_, i) => i)
    const values = Array.from({ length: n }, (_, i) => (i % 3 === 0 ? NaN : i))
    const r = assessChannel(makeBuffer(time, values))
    expect(r.score).toBeLessThan(60)
    expect(r.issues.some((s) => s.includes('无效点'))).toBe(true)
  })

  it('采样抖动被检测', () => {
    const time = [0, 1, 2, 3, 4, 10, 11, 12]
    const values = time.map(() => 1)
    const r = assessChannel(makeBuffer(time, values))
    expect(r.jitter).toBeGreaterThan(0)
  })

  it('空缓冲区返回 null', () => {
    expect(assessChannel(makeBuffer([], []))).toBeNull()
  })
})

describe('assessSession', () => {
  it('汇总多通道评分', () => {
    const t = Array.from({ length: 200 }, (_, i) => i * 0.01)
    const channels = [
      { id: 'a', name: '通道A', unit: 'g' },
      { id: 'b', name: '通道B', unit: '°' },
    ]
    const buffers = new Map([
      ['a', makeBuffer(t, t.map((x) => Math.sin(x)))],
      ['b', makeBuffer(t, t.map((x) => Math.cos(x)))],
    ])
    const r = assessSession(channels, buffers)
    expect(r.items.length).toBe(2)
    expect(r.score).toBeGreaterThanOrEqual(90)
  })

  it('空会话返回 null', () => {
    expect(assessSession([], new Map())).toBeNull()
  })
})
