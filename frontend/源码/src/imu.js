/**
 * 姿态传感器数据读取：按通道名匹配 IMU 字段，从非响应式缓冲区取最新值。
 * 设备页与三维页共用同一套别名规则。
 */
import { meta, buffers } from './store'

export const IMU_FIELDS = [
  { key: 'roll', label: '横滚角', unit: '°', aliases: ['横滚角', 'roll', 'rollangle', 'phi'], digits: 1 },
  { key: 'pitch', label: '俯仰角', unit: '°', aliases: ['俯仰角', 'pitch', 'theta'], digits: 1 },
  { key: 'yaw', label: '偏航角', unit: '°', aliases: ['偏航角', 'yaw', 'heading', 'psi'], digits: 1 },
  { key: 'ax', label: '加速度 X', unit: 'g', aliases: ['加速度x', 'ax', 'accelx', 'accx'], digits: 3 },
  { key: 'ay', label: '加速度 Y', unit: 'g', aliases: ['加速度y', 'ay', 'accely', 'accy'], digits: 3 },
  { key: 'az', label: '加速度 Z', unit: 'g', aliases: ['加速度z', 'az', 'accelz', 'accz'], digits: 3 },
  { key: 'gx', label: '角速度 X', unit: '°/s', aliases: ['角速度x', 'gx', 'gyrox', 'gyx'], digits: 1 },
  { key: 'gy', label: '角速度 Y', unit: '°/s', aliases: ['角速度y', 'gy', 'gyroy', 'gyy'], digits: 1 },
  { key: 'gz', label: '角速度 Z', unit: '°/s', aliases: ['角速度z', 'gz', 'gyroz', 'gyz'], digits: 1 },
  { key: 'temp', label: 'IMU 温度', unit: '°C', aliases: ['imu温度', '温度', 'temperature', 'temp'], digits: 1 },
]

function latestByAliases(aliases) {
  const names = aliases.map((name) => name.toLowerCase().replace(/\s+/g, ''))
  const channel = meta.channels.find((c) => names.includes(c.name.toLowerCase().replace(/\s+/g, '')))
  if (!channel) return NaN
  const buffer = buffers.get(channel.id)
  return buffer?.values.length ? buffer.values[buffer.values.length - 1] : NaN
}

/** 把当前所有 IMU 字段的最新值写入 target（普通对象或 reactive 对象） */
export function readImu(target) {
  for (const field of IMU_FIELDS) target[field.key] = latestByAliases(field.aliases)
  return target
}

export function hasImuData(imu) {
  return Number.isFinite(imu.roll) || Number.isFinite(imu.pitch) || Number.isFinite(imu.yaw)
}
