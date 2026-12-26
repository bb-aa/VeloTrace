/**
 * 数据质量评估：给每个通道和整场会话打一个可解释的分数。
 * 检查项：缺口率、采样率抖动、值饱和（长时间贴住极值）、点数不足。
 */
import { statsOf, findGaps, sampleRateOf } from './dsp'

function clamp01(v) {
  return Math.max(0, Math.min(1, v))
}

/** 单通道质量分析 */
export function assessChannel(buffer) {
  if (!buffer?.time.length) return null
  const { time, values } = buffer
  const n = values.length
  const gaps = findGaps(time, values)
  const stat = statsOf(values)

  // 缺口率：非有限值的比例 + 时间断段占比
  let invalid = 0
  for (const v of values) if (!Number.isFinite(v)) invalid++
  const span = time[n - 1] - time[0]
  let gapTime = 0
  for (const [a, b] of gaps) gapTime += b - a
  const gapRate = span > 0 ? clamp01(gapTime / span) : 0
  const invalidRate = invalid / n

  // 采样率抖动：相邻间隔的标准差 / 均值
  const deltas = []
  for (let i = 1; i < Math.min(n, 3000); i++) {
    const d = time[i] - time[i - 1]
    if (d > 0 && Number.isFinite(d)) deltas.push(d)
  }
  let jitter = 0
  if (deltas.length > 2) {
    const mean = deltas.reduce((s, d) => s + d, 0) / deltas.length
    if (mean > 0) {
      const variance = deltas.reduce((s, d) => s + (d - mean) ** 2, 0) / deltas.length
      jitter = Math.sqrt(variance) / mean
    }
  }

  // 饱和检测：超过 2% 的点精确等于最大或最小值，视为疑似削顶
  let atExtreme = 0
  const eps = Math.max(1e-9, (stat.max - stat.min) * 1e-6)
  for (const v of values) {
    if (Math.abs(v - stat.max) < eps || Math.abs(v - stat.min) < eps) atExtreme++
  }
  const saturation = atExtreme / n

  // 评分：满分 100，各项按权重扣分
  let score = 100
  score -= gapRate * 45
  score -= invalidRate * 35
  score -= Math.min(1, jitter) * 15
  score -= Math.max(0, saturation - 0.02) * 40
  if (n < 32) score -= 20
  score = Math.round(Math.max(0, Math.min(100, score)))

  const issues = []
  if (gapRate > 0.02) issues.push(`时间缺口 ${(gapRate * 100).toFixed(1)}%`)
  if (invalidRate > 0.01) issues.push(`无效点 ${(invalidRate * 100).toFixed(1)}%`)
  if (jitter > 0.1) issues.push(`采样抖动 ${(jitter * 100).toFixed(0)}%`)
  if (saturation > 0.02) issues.push(`疑似削顶 ${(saturation * 100).toFixed(1)}%`)
  if (n < 32) issues.push('样本不足 32 点')

  return {
    score,
    grade: score >= 90 ? '优' : score >= 75 ? '良' : score >= 60 ? '中' : '差',
    points: n,
    rate: sampleRateOf(time),
    gapRate,
    jitter,
    saturation,
    issues,
  }
}

/** 整场会话：各通道质量的加权汇总 */
export function assessSession(channels, buffers) {
  const items = channels.map((channel) => ({
    name: channel.name,
    unit: channel.unit,
    ...assessChannel(buffers.get(channel.id)),
  })).filter((item) => item.score !== undefined)
  if (!items.length) return null
  const total = items.reduce((s, item) => s + item.score, 0)
  const score = Math.round(total / items.length)
  const allIssues = items.flatMap((item) => item.issues.map((text) => `${item.name}：${text}`))
  return {
    score,
    grade: score >= 90 ? '优' : score >= 75 ? '良' : score >= 60 ? '中' : '差',
    items,
    issues: allIssues,
  }
}
