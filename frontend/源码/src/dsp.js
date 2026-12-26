/** 纯数值工具：统计、FFT、缺口检测。 */

export function statsOf(values) {
  let min = Infinity
  let max = -Infinity
  let sum = 0
  let n = 0
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) continue
    if (v < min) min = v
    if (v > max) max = v
    sum += v
    n++
  }
  if (!n) return { count: 0, min: NaN, max: NaN, mean: NaN, std: NaN }
  const mean = sum / n
  let acc = 0
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) continue
    acc += (v - mean) ** 2
  }
  return { count: n, min, max, mean, std: Math.sqrt(acc / n) }
}

export function sampleRateOf(time) {
  if (time.length < 2) return 0
  const span = time[time.length - 1] - time[0]
  return span > 0 ? (time.length - 1) / span : 0
}

/** 迭代式 radix-2 FFT，原地修改 */
export function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len
    const wRe = Math.cos(angle)
    const wIm = Math.sin(angle)
    const half = len >> 1
    for (let i = 0; i < n; i += len) {
      let curRe = 1
      let curIm = 0
      for (let j = 0; j < half; j++) {
        const aRe = re[i + j]
        const aIm = im[i + j]
        const bRe = re[i + j + half]
        const bIm = im[i + j + half]
        const vRe = bRe * curRe - bIm * curIm
        const vIm = bRe * curIm + bIm * curRe
        re[i + j] = aRe + vRe
        im[i + j] = aIm + vIm
        re[i + j + half] = aRe - vRe
        im[i + j + half] = aIm - vIm
        const nextRe = curRe * wRe - curIm * wIm
        curIm = curRe * wIm + curIm * wRe
        curRe = nextRe
      }
    }
  }
}

function nextPow2(n) {
  let p = 1
  while (p < n) p <<= 1
  return p
}

/**
 * 计算幅值谱。取最后 size 个有效点，去均值 + Hann 窗。
 * @returns {{freqs:Float64Array, mags:Float64Array, sampleRate:number}}
 */
export function spectrum(buffer, { size = 1024 } = {}) {
  const { time, values } = buffer
  const sampleRate = sampleRateOf(time)
  if (!sampleRate || values.length < 8) {
    return { freqs: new Float64Array(0), mags: new Float64Array(0), sampleRate: 0 }
  }
  const n = nextPow2(Math.min(size, values.length))
  const start = Math.max(0, values.length - n)
  const slice = []
  for (let i = start; i < values.length; i++) {
    const v = values[i]
    if (Number.isFinite(v)) slice.push(v)
  }
  if (slice.length < 8) {
    return { freqs: new Float64Array(0), mags: new Float64Array(0), sampleRate: 0 }
  }

  let mean = 0
  for (const v of slice) mean += v
  mean /= slice.length

  const re = new Float64Array(n)
  const im = new Float64Array(n)
  const used = Math.min(n, slice.length)
  for (let i = 0; i < used; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (used - 1 || 1))
    re[i] = (slice[i] - mean) * w
  }
  fft(re, im)

  const half = n >> 1
  const freqs = new Float64Array(half)
  const mags = new Float64Array(half)
  for (let k = 0; k < half; k++) {
    freqs[k] = (k * sampleRate) / n
    mags[k] = (2 * Math.hypot(re[k], im[k])) / used
  }
  return { freqs, mags, sampleRate }
}

/** 主频：跳过直流分量后的最大幅值点 */
export function dominantFrequency(buffer) {
  const { freqs, mags, sampleRate } = spectrum(buffer)
  if (!mags.length || !sampleRate) return 0
  let best = 2
  for (let k = 2; k < mags.length; k++) {
    if (mags[k] > mags[best]) best = k
  }
  return freqs[best] || 0
}

/** 找出数据缺口：NaN 段，或采样间隔超过中位数的 6 倍 */
export function findGaps(time, values, { maxRatio = 6 } = {}) {
  const gaps = []
  if (time.length < 3) return gaps
  const deltas = []
  for (let i = 1; i < Math.min(time.length, 2000); i++) {
    const d = time[i] - time[i - 1]
    if (d > 0) deltas.push(d)
  }
  deltas.sort((a, b) => a - b)
  const median = deltas[Math.floor(deltas.length / 2)] || 0
  const limit = median * maxRatio

  let start = -1
  for (let i = 1; i < time.length; i++) {
    const broken = !Number.isFinite(values[i]) || !Number.isFinite(values[i - 1])
      || (limit > 0 && time[i] - time[i - 1] > limit)
    if (broken && start < 0) start = time[i - 1]
    if (!broken && start >= 0) {
      gaps.push([start, time[i - 1]])
      start = -1
    }
  }
  if (start >= 0) gaps.push([start, time[time.length - 1]])
  return gaps
}

/** 在有序时间轴上二分查找第一个 >= t 的下标 */
export function lowerBound(time, t) {
  let lo = 0
  let hi = time.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (time[mid] < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 取距离 t 最近的样本值 */
export function valueAt(buffer, t) {
  if (!buffer?.time.length) return NaN
  const i = lowerBound(buffer.time, t)
  const candidates = [i - 1, i].filter((k) => k >= 0 && k < buffer.time.length)
  let best = -1
  let bestDist = Infinity
  for (const k of candidates) {
    const dist = Math.abs(buffer.time[k] - t)
    if (dist < bestDist) { bestDist = dist; best = k }
  }
  return best >= 0 ? buffer.values[best] : NaN
}

export function formatNumber(value, digits = 2) {
  if (!Number.isFinite(value)) return '—'
  if (value === 0) return '0'
  const abs = Math.abs(value)
  if (abs >= 1000) return value.toFixed(0)
  if (abs < 0.001) return value.toExponential(2)
  return value.toFixed(digits)
}
