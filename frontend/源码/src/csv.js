/** CSV / 文本导入：把导出的宽表或设备日志重新读回分析页。 */
import { addChannel, buffers, clearChannels, meta, refreshStats } from './store'
import { unitForChannel } from './epath-units'

const TIME_HEADER = /^(time|t|time_s|timestamp|时间|秒)/i

function detectDelimiter(line) {
  const candidates = [',', ';', '\t']
  let best = ','
  let bestCount = 0
  for (const candidate of candidates) {
    const count = line.split(candidate).length - 1
    if (count > bestCount) { best = candidate; bestCount = count }
  }
  return best
}

function isNumeric(token) {
  const text = String(token).trim()
  return text !== '' && Number.isFinite(Number(text))
}

/**
 * @param {File} file
 * @param {{assumedRate?:number}} options 无时间列时的估算采样率
 */
export async function importCsv(file, { assumedRate = 100 } = {}) {
  const text = await file.text()
  const rawLines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (rawLines.length < 2) throw new Error('文件内容不足两行，无法解析')

  const delimiter = detectDelimiter(rawLines[0])
  const split = (line) => line.split(delimiter).map((cell) => cell.trim())

  const first = split(rawLines[0])
  const hasHeader = first.some((cell) => cell !== '' && !isNumeric(cell))
  const header = hasHeader ? first : first.map((_, i) => `CH${i + 1}`)
  const bodyStart = hasHeader ? 1 : 0

  // 时间列：表头命中，或首列单调递增且量级像秒
  let timeIndex = header.findIndex((name) => TIME_HEADER.test(name))
  if (timeIndex < 0) {
    const firstValue = Number(split(rawLines[bodyStart])[0])
    const lastValue = Number(split(rawLines[rawLines.length - 1])[0])
    if (Number.isFinite(firstValue) && Number.isFinite(lastValue)
      && lastValue > firstValue && lastValue < 1e7) {
      timeIndex = 0
    }
  }

  const valueIndexes = header.map((_, i) => i).filter((i) => i !== timeIndex)
  const names = valueIndexes.map((i) => header[i].replace(/[()（）]/g, '').trim() || `CH${i + 1}`)

  clearChannels()
  meta.source = 'imported'
  meta.fields = {
    company: '本地文件',
    project: '导入会话',
    vehicle: '—',
    configuration: '—',
    session: file.name.replace(/\.[^.]+$/, '').slice(0, 24),
  }

  const channels = valueIndexes.map((headerIndex) => {
    const raw = header[headerIndex]
    const unitMatch = raw.match(/[（(]([^）)]+)[）)]/)
    const name = raw.replace(/[（(][^）)]*[）)]/g, '').trim() || `CH${headerIndex + 1}`
    return addChannel(name, unitMatch ? unitMatch[1] : unitForChannel(name))
  })

  const targetBuffers = channels.map((channel) => buffers.get(channel.id))
  let rows = 0
  let fallbackTime = 0
  const step = assumedRate > 0 ? 1 / assumedRate : 0.01

  for (let i = bodyStart; i < rawLines.length; i++) {
    const cells = split(rawLines[i])
    if (!cells.length) continue
    const time = timeIndex >= 0 ? Number(cells[timeIndex]) : fallbackTime
    if ((timeIndex >= 0 && cells[timeIndex] === '') || !Number.isFinite(time)) continue
    fallbackTime += step
    let pushed = false
    valueIndexes.forEach((cellIndex, k) => {
      const value = cells[cellIndex]?.trim() ? Number(cells[cellIndex]) : NaN
      targetBuffers[k].time.push(time)
      targetBuffers[k].values.push(Number.isFinite(value) ? value : NaN)
      pushed = true
    })
    if (pushed) rows++
  }

  // 缺口：任一通道出现非有限值
  meta.gap = meta.channels.some((channel) => {
    const buffer = buffers.get(channel.id)
    if (!buffer) return false
    for (let i = 0; i < buffer.values.length; i++) {
      if (!Number.isFinite(buffer.values[i])) return true
    }
    return false
  })
  refreshStats(true)
  return { rows, channels: channels.length, hasTime: timeIndex >= 0, delimiter, fileName: file.name }
}
