import { describe, it, expect } from 'vitest'
import { parseLine, hexToBytes } from '../src/serial.js'

describe('parseLine - CSV', () => {
  const config = { protocol: 'csv', delimiter: ',', useFirstAsTime: false }

  it('解析数值行', () => {
    const r = parseLine('12.34,56.78,90.12', config)
    expect(r.values).toEqual([12.34, 56.78, 90.12])
  })

  it('首列作为时间', () => {
    const r = parseLine('1.5,12.3,45.6', { ...config, useFirstAsTime: true })
    expect(r.time).toBe(1.5)
    expect(r.values).toEqual([12.3, 45.6])
  })

  it('空行返回 null；纯文本在无通道时被当作表头', () => {
    expect(parseLine('   ', config)).toBeNull()
    // 设计行为：首行文字且尚无通道时，识别为表头
    const r = parseLine('hello,world', config)
    expect(r === null || Array.isArray(r.header)).toBe(true)
  })

  it('分号分隔符', () => {
    const r = parseLine('1;2;3', { ...config, delimiter: ';' })
    expect(r.values).toEqual([1, 2, 3])
  })
})

describe('parseLine - 键值对', () => {
  const config = { protocol: 'kv' }

  it('支持等号与分号', () => {
    const r = parseLine('roll=12.3;pitch=-4.7', config)
    expect(r.named).toEqual({ roll: 12.3, pitch: -4.7 })
  })

  it('支持冒号', () => {
    const r = parseLine('temp:36.8', config)
    expect(r.named.temp).toBe(36.8)
  })

  it('忽略非数值字段', () => {
    expect(parseLine('name=abc', config)).toBeNull()
  })
})

describe('parseLine - JSON', () => {
  const config = { protocol: 'json' }

  it('提取数值字段', () => {
    const r = parseLine('{"ax":0.12,"ay":-0.3,"label":"x"}', config)
    expect(r.named).toEqual({ ax: 0.12, ay: -0.3 })
  })

  it('非法 JSON 返回 null', () => {
    expect(parseLine('{bad}', config)).toBeNull()
  })
})

describe('parseLine - raw', () => {
  it('原始报文不建通道', () => {
    expect(parseLine('anything', { protocol: 'raw' })).toBeNull()
  })
})

describe('hexToBytes', () => {
  it('转换 HEX 字符串', () => {
    expect(Array.from(hexToBytes('01 03 00 00'))).toEqual([1, 3, 0, 0])
    expect(Array.from(hexToBytes('0xFF'))).toEqual([255])
    expect(Array.from(hexToBytes('a'))).toEqual([10])
  })

  it('非法字符抛错', () => {
    expect(() => hexToBytes('zz')).toThrow()
  })
})
