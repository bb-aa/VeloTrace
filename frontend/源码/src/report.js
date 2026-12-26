/**
 * 分析报告生成：通道指标 + 自动发现 + 建议 + 技师/骑手侧解读。
 * 输出 HTML（可下载 / 打印）与 Markdown 两份。
 */
import { buffers, meta, sessionDuration, totalSamples } from './store'
import { dominantFrequency, findGaps, sampleRateOf, statsOf } from './dsp'
import { assessSession } from './quality'
import { localInsights } from './ai'

const UNIT_LABEL = { mm: 'mm', '°': '°', '°C': '°C', m: 'm', 'm/s': 'm/s', g: 'g', V: 'V', A: 'A' }
const POSITION_RE = /GPS|经度|纬度|latitude|longitude|\blat\b|\blon\b/i

function fmt(value, digits = 3) {
  if (!Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (abs !== 0 && abs < 0.001) return value.toExponential(2)
  if (abs >= 10000) return value.toFixed(0)
  return value.toFixed(digits)
}

/** 抽稀出 N 个点画迷你波形（报告内嵌 SVG，不依赖 Canvas） */
function sparkOf(values, count = 48) {
  const n = values.length
  if (n < 2) return []
  const step = Math.max(1, Math.floor(n / count))
  const out = []
  for (let i = 0; i < n && out.length < count; i += step) {
    const v = values[i]
    if (Number.isFinite(v)) out.push(v)
  }
  return out
}

/** 前后半段对比：均值与峰峰值的变化率，用于「趋势」洞察 */
function trendOf(values) {
  const n = values.length
  if (n < 40) return null
  const mid = Math.floor(n / 2)
  const first = values.slice(0, mid).filter(Number.isFinite)
  const second = values.slice(mid).filter(Number.isFinite)
  if (first.length < 10 || second.length < 10) return null
  const a = statsOf(first)
  const b = statsOf(second)
  const meanShift = a.mean !== 0 ? (b.mean - a.mean) / Math.abs(a.mean) * 100 : 0
  const firstPeak = a.max - a.min
  const peakShift = firstPeak !== 0 ? ((b.max - b.min) - firstPeak) / firstPeak * 100 : 0
  return { meanShift, peakShift, firstMean: a.mean, secondMean: b.mean }
}

function collect() {
  const channels = meta.channels.map((channel) => {
    const buffer = buffers.get(channel.id)
    const time = buffer?.time ?? []
    const values = buffer?.values ?? []
    const stat = statsOf(values)
    const rate = sampleRateOf(time)
    const gaps = time.length ? findGaps(time, values) : []
    return {
      name: channel.name,
      unit: channel.unit,
      count: time.length,
      rate,
      min: stat.min,
      max: stat.max,
      mean: stat.mean,
      std: stat.std,
      peakToPeak: stat.max - stat.min,
      freq: time.length > 32 ? dominantFrequency(buffer) : 0,
      gaps: gaps.length,
      span: time.length ? time[time.length - 1] - time[0] : 0,
      last: values.length ? values[values.length - 1] : NaN,
      trend: trendOf(values),
      spark: sparkOf(values),
    }
  })
  return channels
}

function buildFindings(channels, duration) {
  const findings = []
  const active = channels.filter((c) => c.count > 1)
  if (!active.length) {
    findings.push({ level: '提示', text: '当前会话没有可用采样点，报告只包含概要信息。' })
    return findings
  }

  const missing = active.filter((c) => c.gaps > 0)
  if (missing.length) {
    findings.push({
      level: '注意',
      text: `${missing.map((c) => c.name).join('、')} 存在 ${missing.reduce((sum, c) => sum + c.gaps, 0)} 段数据缺口，逐点比对前需要先补齐或对齐。`,
    })
  }

  const rates = [...new Set(active.map((c) => Math.round(c.rate * 10) / 10))].filter((r) => r > 0)
  if (rates.length > 1) {
    const high = Math.max(...rates)
    const low = Math.min(...rates)
    const lowNames = active.filter((c) => Math.round(c.rate * 10) / 10 === low).map((c) => c.name)
    findings.push({
      level: '提示',
      text: `${lowNames.join('、')} 采样率为 ${low} Hz，低于最高通道的 ${high} Hz，与高频通道做频域对比前需先重采样对齐。`,
    })
  }

  const flat = active.filter((c) => c.std === 0)
  if (flat.length) {
    findings.push({
      level: '注意',
      text: `${flat.map((c) => c.name).join('、')} 全程无变化（标准差为 0），可能未接传感器或通道配置有误。`,
    })
  }

  const slow = active.filter((c) => !POSITION_RE.test(c.name)
    && c.freq > 0 && c.freq < 0.5 && c.peakToPeak > 0)
  if (slow.length) {
    findings.push({
      level: '提示',
      text: `${slow.map((c) => `${c.name} 主频 ${c.freq.toFixed(2)} Hz`).join('、')}，属慢速起伏工况，可作为该路段的响应基线。`,
    })
  }

  const fast = active.filter((c) => c.freq >= 20)
  if (fast.length) {
    findings.push({
      level: '提示',
      text: `${fast.map((c) => c.name).join('、')} 主频达到 ${Math.max(...fast.map((c) => c.freq)).toFixed(1)} Hz，需确认采样率是否满足 2.5 倍以上的抗混叠要求。`,
    })
  }

  if (duration > 0) {
    const expected = active.reduce((sum, c) => sum + c.rate * duration, 0)
    const actual = active.reduce((sum, c) => sum + c.count, 0)
    if (expected > 0 && actual < expected * 0.9) {
      findings.push({
        level: '注意',
        text: `按采样率推算应有约 ${Math.round(expected)} 点，实际 ${actual} 点，采集过程中可能存在丢帧。`,
      })
    }
  }

  if (!findings.length) {
    findings.push({ level: '提示', text: '各通道采样连续、量程正常，未发现异常。' })
  }
  return findings
}

function buildAdvice(channels, findings, duration) {
  const advice = []
  const active = channels.filter((c) => c.count > 1)
  const slow = active.filter((c) => !POSITION_RE.test(c.name) && c.freq > 0 && c.freq < 0.5)
  const gapChannels = active.filter((c) => c.gaps > 0)

  if (gapChannels.length) {
    advice.push({
      title: '先补齐缺口再做逐点分析',
      body: `缺口段的相邻两点不能直接相减，否则会算出虚假的跳变。建议用线性插值补齐后在报告中标注，或直接把缺口段排除在统计之外。`,
      basis: `${gapChannels.map((c) => c.name).join('、')} 存在缺口`,
    })
  }
  if (slow.length) {
    advice.push({
      title: '按低频工况解读，不要套用高频结论',
      body: `主频低于 0.5 Hz 说明激励来自路面起伏而不是细碎振动，此时峰峰值比主频更能反映行程是否够用。`,
      basis: slow.map((c) => `${c.name} 主频=${c.freq.toFixed(3)} Hz`).join('，'),
    })
  }
  advice.push({
    title: '把本次会话登记为基线样本',
    body: `数据质量满足分析要求时，可作为同路况、同配置的基线；建议重复 2–3 次比较主频与峰峰值的离散度，离散度超过 10% 时先排查装配差异。`,
    basis: `共 ${active.length} 个通道，时长 ${duration.toFixed(1)} s`,
  })
  if (active.some((c) => c.rate > 0 && c.rate < 20)) {
    advice.push({
      title: '提高采样率以覆盖高频成分',
      body: `当前最低采样率不足以可靠分辨 10 Hz 以上的振动，若关注减振器高频衰减或轮胎激励，建议把该通道提高到 500 Hz 以上。`,
      basis: `最低采样率 ${Math.min(...active.map((c) => c.rate || Infinity)).toFixed(0)} Hz`,
    })
  }
  advice.push({
    title: '统一采样率后再做多通道对比',
    body: `把低频通道插值到高频时间网格，或直接比较主频而非逐点相减；不要用不同采样率的通道直接求相关系数。`,
    basis: findings.find((f) => f.text.includes('采样率'))?.text || '多通道采样率不一致',
  })
  return advice
}

function buildTechnician(channels) {
  const travel = channels.find((c) => /悬挂|行程|travel/i.test(c.name))
  const pitch = channels.find((c) => /俯仰|pitch|姿态/i.test(c.name))
  const notes = []

  if (travel) {
    const mid = (travel.min + travel.max) / 2
    notes.push(`行程通道峰峰值 ${fmt(travel.peakToPeak, 1)} ${travel.unit || ''}，均值 ${fmt(travel.mean, 1)}，工作区间大致在中段；当前设定可作为基准，后续一次只改一个变量（预载 / 压缩 / 回弹 / 胎压）做对比。`)
    if (travel.freq && travel.freq < 0.5) {
      notes.push(`主频 ${travel.freq.toFixed(2)} Hz 偏低、属大幅低频起伏。若落地后仍有余振，应加大回弹阻尼抑制晃动，而不是继续加硬压缩阻尼。`)
    }
    if (Number.isFinite(travel.min) && Number.isFinite(travel.max) && travel.min < 5) {
      notes.push(`最低点已接近 ${fmt(travel.min, 1)}，接近触底；建议增加预载或提高弹簧刚度，避免大冲击时打底。`)
    }
    if (mid > 0 && travel.peakToPeak > 0 && travel.std / (travel.peakToPeak || 1) > 0.3) {
      notes.push('波形分布偏向两侧，行程利用充分；暂不建议压缩总行程，先观察连续起伏路段的打底情况。')
    }
  }

  if (pitch) {
    notes.push(`俯仰角变化 ${fmt(pitch.peakToPeak, 1)}°，${pitch.peakToPeak < 10 ? '车身姿态稳定，前后配平暂不需要大改' : '俯仰幅度偏大，建议复核前后阻尼配比与重心位置'}。`)
  }

  if (!notes.length) {
    notes.push('当前通道中没有悬挂或姿态量，技师侧建议需补充对应传感器后再生成。')
  }
  return notes
}

function buildRider(channels) {
  const travel = channels.find((c) => /悬挂|行程|travel/i.test(c.name))
  const notes = []
  if (travel) {
    if (travel.freq && travel.freq < 0.5) {
      notes.push('车身上下晃悠的节奏偏慢，落地后还会多晃一两下，需要靠身体主动稳定。')
    } else if (travel.freq >= 2) {
      notes.push('细碎振动传递比较直接，长时间骑行手部容易疲劳，建议先检查胎压与压缩阻尼。')
    }
    if (travel.peakToPeak > 0 && travel.peakToPeak < 15) {
      notes.push('悬挂动作幅度不大，过常规起伏时冲击被吸收得比较干净，不会有突兀的顶手感。')
    } else if (travel.peakToPeak >= 25) {
      notes.push('行程动用较多，大起伏时能明显感到车身下沉再回弹，属于偏舒适的设定。')
    }
  }
  notes.push('以上感受基于当前采集工况推断，实际体感还受路面、胎压与骑手体重影响。')
  return notes
}

function summaryRows(channels, duration) {
  return [
    ['会话编号', meta.fields.session || '—'],
    ['车辆', meta.fields.vehicle || '—'],
    ['测试项目', meta.fields.project || '—'],
    ['配置版本', meta.fields.configuration || '—'],
    ['数据来源', meta.source === 'serial'
      ? (meta.serial.transport === 'tcp' ? 'WiFi/TCP 实采' : '串口实采')
      : meta.source === 'imported' ? '本地导入' : '模拟数据'],
    ['通道数量', String(channels.length)],
    ['会话时长', `${duration.toFixed(1)} 秒`],
    ['样本总数', totalSamples().toLocaleString()],
  ]
}

/** 趋势类发现：前后半段均值/幅值明显变化时单独提示 */
function buildTrendFindings(channels) {
  const out = []
  for (const c of channels) {
    const t = c.trend
    if (!t || POSITION_RE.test(c.name)) continue
    if (Math.abs(t.meanShift) >= 20) {
      out.push({
        level: '注意',
        text: `${c.name} 后半段均值相对前半段${t.meanShift > 0 ? '上升' : '下降'} ${Math.abs(t.meanShift).toFixed(0)}%，工况并非稳态，分段统计比整体均值更有意义。`,
      })
    }
    if (Math.abs(t.peakShift) >= 30) {
      out.push({
        level: '提示',
        text: `${c.name} 后半段峰峰值变化 ${t.peakShift > 0 ? '+' : ''}${t.peakShift.toFixed(0)}%，路面激励强度在会话内发生了明显改变。`,
      })
    }
  }
  return out
}

export function buildReport() {
  const channels = collect()
  const duration = sessionDuration()
  const findings = [...buildFindings(channels, duration), ...buildTrendFindings(channels)]
  const advice = buildAdvice(channels, findings, duration)
  const technician = buildTechnician(channels)
  const rider = buildRider(channels)
  const rows = summaryRows(channels, duration)
  const quality = assessSession(meta.channels, buffers)
  const generatedAt = new Date().toLocaleString('zh-CN', { hour12: false })
  const report = { channels, duration, findings, advice, technician, rider, rows, quality, generatedAt }
  // 本地数据解读：结论全部来自本次会话的统计事实，不依赖网络
  report.insights = localInsights(report)
  return report
}

/* ------------------------------------------------------------------ */
/* 输出                                                                */
/* ------------------------------------------------------------------ */

const CELL = 'padding:7px 10px;border-bottom:1px solid #e3ebf1;font-size:13px;color:#26394a;'
const CSS = `
  * { box-sizing:border-box; }
  body { background:#e8eef3; margin:0; padding:24px; font-family:'Microsoft YaHei UI','Noto Sans CJK SC',-apple-system,sans-serif; color:#1c2b39; }
  .sheet { max-width:1000px; margin:0 auto; background:#fff; border-radius:14px; overflow:hidden; box-shadow:0 18px 50px rgba(20,40,60,.16); }
  .hero { background:linear-gradient(135deg,#14202c 0%,#1d3242 62%,#244456 100%); color:#fff; padding:22px 34px 20px; position:relative; }
  .hero::after { content:''; position:absolute; right:-40px; top:-60px; width:220px; height:220px; border:1px solid rgba(204,255,0,.18); border-radius:50%; }
  .brand { font-size:11px; letter-spacing:2px; color:#9fb6c6; margin-bottom:4px; }
  .hero h1 { font-size:23px; margin:0 0 6px; font-weight:700; letter-spacing:.5px; }
  .hero .meta-row { display:flex; flex-wrap:wrap; gap:6px 18px; font-size:11.5px; color:#b9cbd8; }
  .hero .meta-row b { color:#dff0fb; font-weight:600; }
  .tagline { margin-top:12px; padding:10px 15px; background:#0d1620; border-left:3px solid #ccff00; border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.55; color:#e8f4d0; max-width:860px; }
  .body { padding:18px 34px 28px; }
  .kpis { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:0 0 14px; }
  .kpi { background:#fbfdfe; border:1px solid #dce6ee; border-radius:9px; padding:11px 13px; }
  .kpi .label { font-size:11px; color:#6c8294; }
  .kpi .value { font-size:23px; font-weight:800; color:#162534; line-height:1.2; font-variant-numeric:tabular-nums; }
  .kpi .value.accent { color:#5c7a00; }
  .kpi .unit { font-size:12px; color:#8a9aa8; margin-left:3px; font-weight:500; }
  .kpi .detail { font-size:11.5px; color:#8a9aa8; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  h2 { font-size:16px; margin:26px 0 12px; padding-left:12px; border-left:4px solid #ccff00; color:#1b2c3b; letter-spacing:.3px; }
  h2:first-child { margin-top:0; }
  h2 .idx { display:inline-block; background:#1b2c3b; color:#ccff00; font-size:11px; border-radius:4px; padding:2px 6px; margin-right:8px; vertical-align:1px; }
  table { width:100%; border-collapse:collapse; background:#fbfdfe; border-radius:8px; overflow:hidden; }
  thead th { background:#eef4f8; color:#4a6072; font-size:12px; text-align:left; padding:9px 10px; font-weight:600; white-space:nowrap; }
  tbody tr:hover { background:#f4f9fb; }
  .grid2 { display:grid; grid-template-columns:repeat(2,1fr); gap:12px; }
  .card { border:1px solid #dfe8ef; border-radius:9px; padding:13px 15px; background:#fff; }
  .card .ct { font-size:13.5px; font-weight:700; color:#24384a; margin-bottom:5px; }
  .card .cb { font-size:12.5px; color:#53697c; line-height:1.65; }
  .lvl { display:inline-block; font-size:11px; border-radius:4px; padding:1px 7px; margin-right:7px; font-weight:700; }
  .lvl-注意,.lvl-高 { background:#fff0e8; color:#c2521a; }
  .lvl-提示,.lvl-中 { background:#fff8e0; color:#9a7514; }
  .lvl-结论,.lvl-低,.lvl-说明 { background:#eef7e2; color:#557a12; }
  .risk { display:flex; gap:10px; align-items:flex-start; padding:10px 0; border-bottom:1px dashed #e3ebf1; font-size:13px; line-height:1.55; }
  .risk:last-child { border-bottom:0; }
  .action { display:flex; gap:12px; padding:12px 0; border-bottom:1px solid #edf2f6; }
  .action:last-child { border-bottom:0; }
  .action .num { flex:none; width:26px; height:26px; border-radius:50%; background:#1b2c3b; color:#ccff00; font-size:13px; font-weight:700; display:flex; align-items:center; justify-content:center; }
  .action .at { font-size:13.5px; font-weight:700; color:#24384a; }
  .action .ab { font-size:12.5px; color:#5a6f81; line-height:1.6; margin-top:3px; }
  .action .basis { font-size:11.5px; color:#93a4b2; margin-top:4px; }
  .spark-row { display:flex; align-items:center; gap:12px; padding:9px 0; border-bottom:1px solid #edf2f6; }
  .spark-row:last-child { border-bottom:0; }
  .spark-name { width:150px; flex:none; font-size:12.5px; color:#2b4052; font-weight:600; }
  .spark-name small { display:block; color:#8a9aa8; font-weight:400; font-size:11px; }
  .spark-svg { flex:1; min-width:0; }
  .spark-val { width:110px; flex:none; text-align:right; font-size:12px; color:#5a6f81; font-variant-numeric:tabular-nums; }
  .spark-val b { color:#1b2c3b; }
  .footer { margin-top:24px; padding-top:14px; border-top:1px solid #e3ebf1; font-size:11.5px; color:#94a5b3; display:flex; justify-content:space-between; }
  .pill { display:inline-block; background:#eef4f8; color:#51697c; border-radius:999px; padding:3px 10px; font-size:11px; margin:0 4px 4px 0; }
  @media print { body{background:#fff;padding:0;} .sheet{box-shadow:none;border-radius:0;} .hero{-webkit-print-color-adjust:exact;print-color-adjust:exact;} h2{break-after:avoid;} }
`

function sparkSvg(values, color = '#5c8a00') {
  if (!values?.length) return '<span style="color:#9aa">无数据</span>'
  const w = 260
  const h = 34
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1) * w).toFixed(1)},${(h - 3 - (v - min) / span * (h - 6)).toFixed(1)}`).join(' ')
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="34" preserveAspectRatio="none" style="display:block;">
    <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
  </svg>`
}

/** 工况概览里的一行描述；位置量不做峰峰值/主频解读 */
function overviewLine(channel) {
  const label = channel.unit ? `${channel.name}（${channel.unit}）` : channel.name
  const rate = channel.rate ? `${channel.rate.toFixed(1)} Hz` : '未知'
  if (POSITION_RE.test(channel.name)) {
    return `${label}：${channel.count} 点，采样率 ${rate}，属位置量，全程单向变化属正常特征，未计入漂移统计。`
  }
  const extra = channel.freq
    ? `，峰峰值 ${fmt(channel.peakToPeak, 2)}，主频约 ${channel.freq.toFixed(2)} Hz`
    : `，峰峰值 ${fmt(channel.peakToPeak, 2)}`
  return `${label}：${channel.count} 点，采样率 ${rate}${extra}。`
}

export function reportHtml(report) {
  const { channels, findings, advice, technician, rider, rows, generatedAt, duration, insights, quality } = report
  const ai = insights || localInsights(report)
  const session = rows.reduce((acc, [k, v]) => ({ ...acc, [k]: v }), {})

  const summaryTable = rows
    .map(([k, v]) => `<tr><td style="${CELL}font-weight:600;width:34%;">${k}</td><td style="${CELL}">${v}</td></tr>`)
    .join('')

  const metricHead = ['通道', '采样率', '点数', '均值', '最小', '最大', '峰峰值', '主频', '缺口']
    .map((h) => `<th>${h}</th>`).join('')

  const metricRows = channels.map((c) => `<tr>
    <td><b>${c.name}</b> <span style="color:#8a9aa8;">${c.unit || ''}</span></td>
    <td>${c.rate ? `${c.rate.toFixed(1)} Hz` : '—'}</td>
    <td>${c.count.toLocaleString()}</td>
    <td>${fmt(c.mean)}</td><td>${fmt(c.min)}</td><td>${fmt(c.max)}</td>
    <td>${fmt(c.peakToPeak)}</td>
    <td>${c.freq ? `${c.freq.toFixed(2)} Hz` : '—'}</td>
    <td>${c.gaps ? `<span class="lvl lvl-注意">${c.gaps} 段</span>` : '—'}</td>
  </tr>`).join('')

  const sparkRows = channels.slice(0, 8).map((c) => `
    <div class="spark-row">
      <div class="spark-name">${c.name}<small>${c.unit || '—'} · ${c.count.toLocaleString()} 点</small></div>
      <div class="spark-svg">${sparkSvg(c.spark, c.color?.replace(/var\(--trace-\d\)/, '#5c8a00') || '#5c8a00')}</div>
      <div class="spark-val">末值 <b>${fmt(c.last, 2)}</b><br>均值 ${fmt(c.mean, 2)}</div>
    </div>`).join('') || '<div style="color:#8a9aa8;font-size:13px;">暂无通道波形。</div>'

  const tags = (ai.tags || []).map((t) => `<span class="pill">${t}</span>`).join('')
  const kpis = (ai.highlights || []).map((h, i) => `
    <div class="kpi">
      <div class="label">${h.label}</div>
      <div class="value ${i === 0 ? 'accent' : ''}">${h.value}<span class="unit">${h.unit || ''}</span></div>
      <div class="detail">${h.detail}</div>
    </div>`).join('')

  const findingCards = findings.map((f) => `
    <div class="card">
      <div class="ct"><span class="lvl lvl-${f.level}">${f.level}</span>${f.text.slice(0, 46)}${f.text.length > 46 ? '…' : ''}</div>
      <div class="cb">${f.text}</div>
    </div>`).join('')

  const riskRows = (ai.risks || []).map((r) => `
    <div class="risk"><span class="lvl lvl-${r.level}">${r.level}</span><span>${r.text}</span></div>`).join('')

  const actionRows = (ai.actions || []).map((a, i) => `
    <div class="action">
      <div class="num">${i + 1}</div>
      <div><div class="at">${a.title}</div><div class="ab">${a.body}</div><div class="basis">依据：${a.basis}</div></div>
    </div>`).join('')

  const techList = technician.map((t) => `<div class="card"><div class="cb">${t}</div></div>`).join('')
  const riderList = rider.map((t) => `<div class="card"><div class="cb">${t}</div></div>`).join('')
  const adviceList = advice.map((item) => `<div class="action">
    <div class="at">${item.title}</div><div class="ab">${item.body}<div class="basis">依据：${item.basis}</div></div>
  </div>`).join('')

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>车辆测试会话分析报告</title><style>${CSS}</style></head>
<body><div class="sheet">
  <div class="hero">
    <div class="brand">车辆测试 · 会话分析报告</div>
    <h1>车辆测试会话分析报告</h1>
    <div class="meta-row">
      <span>会话 <b>${session['会话编号'] || '—'}</b></span>
      <span>车辆 <b>${session['车辆'] || '—'}</b></span>
      <span>项目 <b>${session['测试项目'] || '—'}</b></span>
      <span>时长 <b>${Number(duration).toFixed(1)} s</b></span>
      <span>生成 <b>${generatedAt}</b></span>
    </div>
    <div class="tagline"><b>数据结论 · </b>${ai.headline || '根据实时数据生成的会话解读'}<br>
      <span style="font-size:12.5px;color:#b8c9a0;">${ai.verdict || ''}</span></div>
  </div>

  <div class="body">
    <div class="kpis">${kpis}</div>
    <div style="margin:-12px 0 20px;">${tags}</div>

    <h2><span class="idx">01</span>会话概要</h2>
    <table>${summaryTable}</table>

    <h2><span class="idx">02</span>实时波形速览</h2>
    ${sparkRows}

    <h2><span class="idx">03</span>通道指标</h2>
    <table><thead><tr>${metricHead}</tr></thead><tbody>${metricRows}</tbody></table>

    <h2><span class="idx">04</span>数据发现</h2>
    <div class="grid2">${findingCards || '<div class="card cb">暂无可解读的通道。</div>'}</div>

    <h2><span class="idx">05</span>风险与建议</h2>
    <div class="card" style="margin-bottom:12px;">${riskRows}</div>
    <div class="card">${actionRows || adviceList}</div>

    <h2><span class="idx">06</span>技师调控建议</h2>
    <div class="grid2">${techList}</div>

    <h2><span class="idx">07</span>骑手感受预判</h2>
    <div class="grid2">${riderList}</div>

    <div class="footer">
      <span>本报告随实时数据自动重算</span>
      <span>结论仅针对本次采集，未做标定复核</span>
    </div>
  </div>
</div></body></html>`
}

export function reportMarkdown(report) {
  const { channels, findings, advice, technician, rider, rows, generatedAt, insights } = report
  const ai = insights || localInsights(report)
  const lines = []
  lines.push('# 车辆测试会话分析报告')
  lines.push('')
  lines.push(`生成时间 ${generatedAt} · 本地数据解读`)
  lines.push('')
  lines.push(`**${ai.headline}**`)
  lines.push('')
  lines.push(ai.verdict)
  lines.push('')
  lines.push((ai.tags || []).map((t) => `\`${t}\``).join(' '))
  lines.push('')
  lines.push('## 数据速览')
  lines.push('')
  lines.push('| 指标 | 数值 | 说明 |')
  lines.push('| --- | --- | --- |')
  ai.highlights.forEach((h) => lines.push(`| ${h.label} | ${h.value} ${h.unit || ''} | ${h.detail} |`))
  lines.push('')
  lines.push('## 一、会话概要')
  lines.push('')
  lines.push('| 字段 | 内容 |')
  lines.push('| --- | --- |')
  rows.forEach(([k, v]) => lines.push(`| ${k} | ${v} |`))
  lines.push('')
  lines.push('## 二、工况概览')
  lines.push('')
  channels.slice(0, 6).forEach((c) => lines.push(`- ${overviewLine(c)}`))
  lines.push('')
  lines.push('## 三、通道指标')
  lines.push('')
  lines.push('| 通道 | 采样率 | 点数 | 均值 | 最小 | 最大 | 标准差 | 峰峰值 | 主频 | 缺口 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  channels.forEach((c) => {
    lines.push(`| ${c.name} ${c.unit || ''} | ${c.rate ? `${c.rate.toFixed(1)} Hz` : '—'} | ${c.count} | ${fmt(c.mean)} | ${fmt(c.min)} | ${fmt(c.max)} | ${fmt(c.std)} | ${fmt(c.peakToPeak)} | ${c.freq ? `${c.freq.toFixed(2)} Hz` : '—'} | ${c.gaps} 段 |`)
  })
  lines.push('')
  lines.push('## 四、自动发现')
  lines.push('')
  findings.forEach((f) => lines.push(`- **${f.level}**　${f.text}`))
  lines.push('')
  lines.push('## 五、风险与建议')
  lines.push('')
  ai.risks.forEach((r) => lines.push(`- [${r.level}] ${r.text}`))
  lines.push('')
  ai.actions.forEach((item, index) => {
    lines.push(`${index + 1}. **${item.title}**`)
    lines.push(`   ${item.body}`)
    lines.push(`   依据：${item.basis}`)
  })
  lines.push('')
  lines.push('### 通用建议')
  lines.push('')
  advice.forEach((item, index) => {
    lines.push(`${index + 1}. **${item.title}** — ${item.body}（依据：${item.basis}）`)
  })
  lines.push('')
  lines.push('## 六、技师调控建议')
  lines.push('')
  technician.forEach((t) => lines.push(`- ${t}`))
  lines.push('')
  lines.push('## 七、骑手感受预判')
  lines.push('')
  rider.forEach((t) => lines.push(`- ${t}`))
  lines.push('')
  lines.push('> 本报告基于当前会话数据自动生成，结论仅针对本次采集，未做标定复核。')
  return lines.join('\n')
}

export { UNIT_LABEL }
