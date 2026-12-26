/**
 * 通道显示名：设备报文里的英文缩写统一成中文。
 *
 * ePath 帧的通道名沿用了硬件侧的 roll/pitch/gy/gz 这类缩写，
 * 早期直接画在曲线标题和图例上，看起来像没翻译的占位符。
 * 这里集中做一层映射，图表、通道面板、CSV 表头共用同一份中文名。
 * 未知通道（用户自己导入的 CSV 表头）原样返回，不影响自定义数据。
 */
const CHANNEL_LABELS = {
  roll: '横滚角',
  pitch: '俯仰角',
  yaw: '偏航角',
  ax: '加速度X',
  ay: '加速度Y',
  az: '加速度Z',
  gx: '角速度X',
  gy: '角速度Y',
  gz: '角速度Z',
  temp: '温度',
  imu温度: '温度',
  temperature: '温度',
  strain: '应变片',
  travel: '线性位移',
}

export function channelLabel(name) {
  const key = String(name ?? '').trim()
  return CHANNEL_LABELS[key.toLowerCase()] || key
}
