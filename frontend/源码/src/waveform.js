/**
 * 波形列式压缩编解码（本地存档格式 EVZ2，兼容旧版 EVZ1）。
 *
 * 思路与 Parquet 相同：按列连续存放同类数值，让 gzip 利用时间序列的
 * 等差规律和相邻采样的小幅波动。两个关键优化：
 *   1. 固定采样率时不存时间列，只记 start + step，时间轴无损重建（省约 2/3 空间）；
 *   2. 采样值用 float32 列连续存放，缺测值保留为 NaN。
 *
 * 布局（压缩前）：
 *   [4B] 魔数 'EVZ2'
 *   [4B] JSON 头长度
 *   [NB] JSON 头：{ v, t0, channels:[{name,unit,color,n,start,step}] }
 *   逐通道：[4B] 点数 + [4B] 标志 + (非等间隔时 [n*8B] 相对时间 float64) + [n*4B] 采样值 float32
 *
 * step > 0 表示等间隔（时间列省略），step = 0 表示存了完整时间列。
 * t0 为全局起点，start 为该通道相对 t0 的偏移，避免大绝对时间戳占用有效位。
 */
const MAGIC_V2 = 0x45565a32 // 'EVZ2'
const MAGIC_V1 = 0x45565a31 // 'EVZ1'
const DATA_OFFSET = 8

function concat(parts, total) {
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** 检测等间隔采样；允许浮点累加误差， tolerance 取步长的百万分之一 */
export function uniformStep(time) {
  const n = time.length
  if (n < 3) return 0
  const step = time[1] - time[0]
  if (!Number.isFinite(step) || step <= 0) return 0
  // 大时间戳（如 1.7e9 秒）下 float64 累加误差约 1e-7，需放宽；
  // 真实采样抖动通常在步长的 10% 以上，0.1% 的阈值不会误判。
  const tolerance = Math.max(1e-9, Math.abs(step) * 1e-3)
  for (let i = 2; i < n; i++) {
    if (!Number.isFinite(time[i]) || Math.abs(time[i] - time[i - 1] - step) > tolerance) return 0
  }
  return step
}

async function deflate(bytes) {
  if (typeof CompressionStream === 'undefined') return { bytes, compressed: false }
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))
  const packed = new Uint8Array(await new Response(stream).arrayBuffer())
  // 压缩后反而更大（极短数据）就存原始字节
  if (packed.byteLength >= bytes.byteLength) return { bytes, compressed: false }
  return { bytes: packed, compressed: true }
}

async function inflate(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前环境不支持解压流')
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * 编码多通道波形。
 * @param {Array<{name:string,unit?:string,color?:string,time:number[],values:number[]}>} channels
 * @returns {Promise<null|{bytes:Uint8Array,compressed:boolean,rawBytes:number,storedBytes:number,channelCount:number,format:string}>}
 */
export async function encodeWaveform(channels) {
  const valid = (channels || []).filter((c) => c.time?.length)
  if (!valid.length) return null

  let t0 = Infinity
  for (const channel of valid) t0 = Math.min(t0, channel.time[0])

  const headerText = new TextEncoder().encode(JSON.stringify({
    v: 2,
    t0,
    channels: valid.map((c) => ({
      name: c.name,
      unit: c.unit || '',
      color: c.color || '',
      n: c.time.length,
      start: c.time[0] - t0,
      step: uniformStep(c.time),
    })),
  }))

  const magicBuf = new ArrayBuffer(4)
  const lenBuf = new ArrayBuffer(4)
  new DataView(magicBuf).setUint32(0, MAGIC_V2, true)
  new DataView(lenBuf).setUint32(0, headerText.byteLength, true)

  const parts = [new Uint8Array(magicBuf), new Uint8Array(lenBuf), headerText]
  let rawBytes = DATA_OFFSET + headerText.byteLength
  const infos = JSON.parse(new TextDecoder().decode(headerText)).channels

  for (let k = 0; k < valid.length; k++) {
    const channel = valid[k]
    const step = infos[k].step
    const n = channel.time.length
    const block = new ArrayBuffer(8 + (step ? 0 : n * 8) + n * 4)
    const view = new DataView(block)
    view.setUint32(0, n, true)
    let offset = 8
    if (!step) {
      const times = new Float64Array(block, offset, n)
      for (let i = 0; i < n; i++) times[i] = channel.time[i] - t0
      offset += n * 8
    }
    const values = new Float32Array(block, offset, n)
    for (let i = 0; i < n; i++) {
      values[i] = Number.isFinite(channel.values[i]) ? channel.values[i] : NaN
    }
    parts.push(new Uint8Array(block))
    rawBytes += block.byteLength
  }

  const raw = concat(parts, rawBytes)
  const packed = await deflate(raw)
  return {
    bytes: packed.bytes,
    compressed: packed.compressed,
    rawBytes,
    storedBytes: packed.bytes.byteLength,
    channelCount: valid.length,
    format: 'EVZ2',
  }
}

/** 解码存档，还原成 { name, unit, color, time, values }[]（兼容 EVZ1） */
export async function decodeWaveform(payload) {
  if (!payload?.bytes) throw new Error('存档缺少波形数据')
  const raw = payload.compressed ? await inflate(payload.bytes) : payload.bytes
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  if (view.byteLength < DATA_OFFSET) throw new Error('存档格式不正确')
  const magic = view.getUint32(0, true)
  if (magic !== MAGIC_V2 && magic !== MAGIC_V1) throw new Error('存档格式不正确')

  const headerLen = view.getUint32(4, true)
  if (headerLen <= 0 || DATA_OFFSET + headerLen > view.byteLength) throw new Error('存档头部损坏')
  const header = JSON.parse(new TextDecoder().decode(raw.subarray(DATA_OFFSET, DATA_OFFSET + headerLen)))
  if (!Array.isArray(header.channels)) throw new Error('存档版本不支持')

  let offset = DATA_OFFSET + headerLen
  const channels = []
  for (const info of header.channels) {
    const n = view.getUint32(offset, true)
    offset += 8
    const hasTimeColumn = magic === MAGIC_V1 || !info.step
    const timeBytes = hasTimeColumn ? n * 8 : 0
    if (offset + timeBytes + n * 4 > view.byteLength) throw new Error('存档数据截断')

    const timeOffset = offset
    if (hasTimeColumn) offset += timeBytes
    const valueOffset = offset
    offset += n * 4

    const time = new Array(n)
    const outValues = new Array(n)
    const base = header.t0 + (info.start || 0)
    const step = info.step || 0
    for (let i = 0; i < n; i++) {
      // 用 DataView 逐点读：拼接流的偏移不保证 8 字节对齐，不能建 TypedArray 视图
      time[i] = hasTimeColumn
        ? header.t0 + view.getFloat64(timeOffset + i * 8, true)
        : base + i * step
      outValues[i] = view.getFloat32(valueOffset + i * 4, true)
    }
    channels.push({
      name: info.name,
      unit: info.unit || '',
      color: info.color || '',
      time,
      values: outValues,
    })
  }
  return channels
}

/** 估算未压缩的字节数，用于界面展示「省了多少空间」 */
export function estimateRawBytes(channels) {
  const valid = (channels || []).filter((c) => c.time?.length)
  let t0 = Infinity
  for (const c of valid) t0 = Math.min(t0, c.time[0])
  const header = {
    v: 2,
    t0,
    channels: valid.map((c) => ({
      name: c.name,
      unit: c.unit || '',
      color: c.color || '',
      n: c.time.length,
      start: c.time[0] - t0,
      step: uniformStep(c.time),
    })),
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header)).byteLength
  return DATA_OFFSET + headerBytes + valid.reduce(
    (sum, c) => sum + 8 + (uniformStep(c.time) ? 0 : c.time.length * 8) + c.time.length * 4,
    0,
  )
}
