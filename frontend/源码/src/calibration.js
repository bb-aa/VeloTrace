/**
 * 姿态校准：让虚拟模型与真实设备的姿态对齐。
 *
 * 不同 IMU 的轴向/符号约定可能不同（例如实物向左倾，模型却向右倾），
 * 这里提供每个轴的「反转」和「零点偏移」，用户校准一次后保存到本地，
 * 之后每次接入同一设备都按这套参数换算，模型动作即可与实物一致。
 *
 * 换算：displayed = (raw - zero) * (invert ? -1 : 1)
 */
const KEY = 'eesix.attitudeCalibration'

const DEFAULT = {
  roll: { invert: false, zero: 0 },
  pitch: { invert: false, zero: 0 },
  yaw: { invert: false, zero: 0 },
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

export function loadCalibration() {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return clone(DEFAULT)
    const saved = JSON.parse(raw)
    const out = clone(DEFAULT)
    for (const axis of ['roll', 'pitch', 'yaw']) {
      if (saved[axis]) {
        out[axis].invert = !!saved[axis].invert
        out[axis].zero = Number.isFinite(saved[axis].zero) ? saved[axis].zero : 0
      }
    }
    return out
  } catch {
    return clone(DEFAULT)
  }
}

export function saveCalibration(cal) {
  try { localStorage.setItem(KEY, JSON.stringify(cal)) } catch { /* 隐私模式忽略 */ }
}

/** 把原始姿态角按校准参数换算成显示角 */
export function applyCalibration(imu, cal) {
  const out = {}
  for (const axis of ['roll', 'pitch', 'yaw']) {
    const raw = imu[axis]
    const c = cal[axis] || DEFAULT[axis]
    out[axis] = Number.isFinite(raw) ? (raw - c.zero) * (c.invert ? -1 : 1) : raw
  }
  return out
}

/** 把当前姿态设为零点（当前角度之后显示为 0，即从实物当前姿态开始对齐） */
export function setZeroFromCurrent(imu, cal) {
  for (const axis of ['roll', 'pitch', 'yaw']) {
    const raw = imu[axis]
    if (!Number.isFinite(raw)) continue
    cal[axis].zero = raw
  }
  return cal
}

export function resetCalibration() {
  const cal = clone(DEFAULT)
  saveCalibration(cal)
  return cal
}
