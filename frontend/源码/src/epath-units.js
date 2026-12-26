export const EPATH_UNITS = Object.freeze({
  横滚角: '°', 俯仰角: '°', 偏航角: '°',
  加速度X: 'g', 加速度Y: 'g', 加速度Z: 'g',
  角速度X: '°/s', 角速度Y: '°/s', 角速度Z: '°/s',
  温度: '°C', 应变片: '净码', 线性位移: 'mm', 校准位移: 'mm', 合加速度: 'g',
  roll: '°', pitch: '°', yaw: '°',
  ax: 'g', ay: 'g', az: 'g',
  gx: '°/s', gy: '°/s', gz: '°/s',
  temp: '°C',
})

export function unitForChannel(name) {
  return Object.hasOwn(EPATH_UNITS, name) ? EPATH_UNITS[name] : ''
}

