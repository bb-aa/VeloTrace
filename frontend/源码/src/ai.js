/**
 * 报告数据解读层（纯本地，不依赖网络）。
 *
 * 只做一件事：把 report.js 采集到的数据事实组织成「结论 + 证据 + 建议」。
 * 每条结论都带数值依据，避免空泛套话；所有内容随实时数据每次重算。
 */
function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

function fmt(v, digits = 1) {
  if (!Number.isFinite(v)) return '—'
  if (Math.abs(v) >= 10000) return Math.round(v).toLocaleString()
  if (Math.abs(v) > 0 && Math.abs(v) < 0.001) return v.toExponential(2)
  return v.toFixed(digits)
}

const POSITION_RE = /GPS|经度|纬度|latitude|longitude|\blat\b|\blon\b/i

/**
 * 根据报告事实生成结构化解读。
 * @returns {{headline:string, verdict:string, grade:string, score:number,
 *            highlights:Array, findings:Array, risks:Array, actions:Array, tags:string[]}}
 */
export function localInsights(report) {
  const { channels, duration, quality } = report
  const active = channels.filter((c) => c.count > 1)
  const motion = active.filter((c) => !POSITION_RE.test(c.name))
  const position = active.filter((c) => POSITION_RE.test(c.name))

  const dataScore = quality?.score ?? 100
  const grade = dataScore >= 90 ? '优' : dataScore >= 75 ? '良' : dataScore >= 60 ? '中' : '差'

  const travel = motion.find((c) => /悬挂|行程|travel/i.test(c.name))
  const pitch = motion.find((c) => /俯仰|pitch|姿态/i.test(c.name))
  const dominant = motion.filter((c) => c.freq > 0).sort((a, b) => b.freq - a.freq)[0]
  const widest = motion.slice().sort((a, b) => b.peakToPeak - a.peakToPeak)[0]

  const tags = []
  if (dominant) tags.push(dominant.freq < 0.5 ? '低频起伏主导' : dominant.freq < 5 ? '中频路面激励' : '高频振动主导')
  if (travel) tags.push(travel.peakToPeak < 15 ? '行程保守' : travel.peakToPeak < 30 ? '行程适中' : '行程动用充分')
  if (motion.length && !motion.some((c) => c.gaps > 0) && dataScore >= 90) tags.push('数据连续')

  let headline
  if (!active.length) {
    headline = '当前无可用采样，报告仅含概要信息'
  } else if (grade === '差') {
    headline = '数据质量偏低，建议先补采再做结论性分析'
  } else if (travel && travel.min < 5) {
    headline = `悬挂接近触底（最低 ${fmt(travel.min)}），优先排查预载与弹簧刚度`
  } else if (dominant && dominant.freq >= 20) {
    headline = `检测到 ${fmt(dominant.freq)} Hz 高频振动，建议复核胎压与阻尼高频衰减`
  } else if (travel && travel.freq && travel.freq < 0.5) {
    headline = `低频起伏工况，悬挂行程动用 ${fmt(travel.peakToPeak)} mm，整体工作在有效区间`
  } else if (motion.length) {
    headline = `${motion.length} 路运动通道采集完整，峰峰值最大 ${fmt(widest?.peakToPeak ?? 0)} ${widest?.unit || ''}`
  } else {
    headline = `${active.length} 路位置通道记录完整，建议接入运动传感器以支撑调校结论`
  }

  let conditionScore = 70
  if (travel) {
    conditionScore += travel.min >= 8 ? 10 : -12
    conditionScore += travel.peakToPeak >= 8 && travel.peakToPeak <= 35 ? 10 : -5
  }
  if (dominant && dominant.freq < 20) conditionScore += 8
  if (dataScore >= 90) conditionScore += 5
  conditionScore = clamp(Math.round(conditionScore), 0, 100)
  const verdict = conditionScore >= 85
    ? '工况健康，数据可直接用于调校对比'
    : conditionScore >= 70
      ? '工况正常，存在可优化项'
      : '工况需关注，建议先排除异常再下结论'

  const highlights = [
    { label: '数据质量', value: String(dataScore), unit: '/ 100', detail: `等级 ${grade} · ${quality?.items?.length || 0} 通道` },
    { label: '有效采样', value: active.reduce((s, c) => s + c.count, 0).toLocaleString(), unit: '点', detail: `时长 ${fmt(duration)} s` },
    { label: '主导频率', value: dominant ? fmt(dominant.freq, 2) : '—', unit: dominant ? 'Hz' : '', detail: dominant ? dominant.name : '无运动通道' },
    { label: '最大峰峰', value: widest ? fmt(widest.peakToPeak, 1) : '—', unit: widest?.unit || '', detail: widest ? widest.name : '—' },
  ]

  const findings = []
  if (travel) {
    findings.push({
      level: travel.min < 5 ? '注意' : '结论',
      text: `行程范围 ${fmt(travel.min)} ~ ${fmt(travel.max)} ${travel.unit || ''}，峰峰值 ${fmt(travel.peakToPeak)} mm；${travel.min < 5 ? '下止点余量不足，存在打底风险' : '上下止点均有余量，可维持当前设定作为基线'}。`,
    })
  }
  if (pitch) {
    findings.push({
      level: pitch.peakToPeak >= 10 ? '注意' : '结论',
      text: `俯仰角波动 ${fmt(pitch.peakToPeak)}°，${pitch.peakToPeak >= 10 ? '幅度偏大，建议复核前后阻尼配比与重心分布' : '车身俯仰稳定，前后配平暂不需要大改'}。`,
    })
  }
  if (position.length) {
    findings.push({
      level: '说明',
      text: `${position.map((c) => c.name).join('、')} 属位置量，单向变化是正常特征，未计入漂移与峰峰值异常判定。`,
    })
  }
  const gapChannels = active.filter((c) => c.gaps > 0)
  if (gapChannels.length) {
    findings.push({
      level: '注意',
      text: `${gapChannels.map((c) => c.name).join('、')} 存在 ${gapChannels.reduce((s, c) => s + c.gaps, 0)} 段缺口，逐点比对前需先对齐或插值。`,
    })
  }
  const flat = motion.filter((c) => c.std === 0)
  if (flat.length) findings.push({ level: '注意', text: `${flat.map((c) => c.name).join('、')} 全程无变化，可能传感器未接入或通道映射有误。` })
  if (!findings.length) findings.push({ level: '结论', text: '各通道采样连续、量程正常，未发现需要立即处理的异常。' })

  const risks = []
  if (travel && travel.min < 5) risks.push({ level: '高', text: `悬挂最低点 ${fmt(travel.min)} mm，冲击工况下可能打底。` })
  if (dominant && dominant.freq >= 20) risks.push({ level: '中', text: `${dominant.name} 主频 ${fmt(dominant.freq)} Hz，接近常见路面激励上限，需确认抗混叠。` })
  if (gapChannels.length) risks.push({ level: '中', text: `${gapChannels.length} 路数据不连续，频域结论可能失真。` })
  if (dataScore < 75) risks.push({ level: '中', text: `数据质量 ${dataScore} 分，存在影响结论可靠性的因素。` })
  if (!risks.length) risks.push({ level: '低', text: '未发现影响结论可靠性的明显风险。' })

  const actions = []
  if (travel && travel.min < 5) {
    actions.push({ title: '先增加预载或提高弹簧刚度', body: '下止点余量不足时，加硬阻尼无法解决触底，反而会放大冲击；应优先恢复行程余量。', basis: `最低点 ${fmt(travel.min)} mm` })
  } else if (travel && travel.freq && travel.freq < 0.5) {
    actions.push({ title: '优先调整回弹阻尼抑制余振', body: '大幅低频起伏后若仍多晃一两下，说明回弹不足；一次只改一个档位，重复同一路段对比。', basis: `主频 ${fmt(travel.freq, 2)} Hz` })
  }
  if (dominant && dominant.freq >= 10) {
    actions.push({ title: '检查胎压与高频阻尼', body: '细碎振动传递直接通常与胎压偏高或压缩阻尼过强有关，先恢复厂家基准值再复测。', basis: `${dominant.name} 主频 ${fmt(dominant.freq)} Hz` })
  }
  if (travel) {
    actions.push({ title: '把本次登记为基线样本', body: '同一路况、同一配置重复 2–3 次，比较峰峰值与主频离散度；超过 10% 时先排查装配差异。', basis: `行程峰峰值 ${fmt(travel.peakToPeak)} mm · ${fmt(duration)} s` })
  }
  if (!actions.length) {
    actions.push({ title: '补充运动传感器后再做调校结论', body: '当前通道不足以支撑悬挂或姿态判断，建议接入行程与姿态传感器后重新采集。', basis: `${active.length} 路有效通道` })
  }

  return { headline, verdict, conditionScore, grade, dataScore, highlights, findings, risks, actions, tags }
}
