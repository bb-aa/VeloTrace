import { getCurrentDir } from './vehicle-fs'

const KEY = 'eesix.travelCalibration.'
const cache = new Map()

export function calibrationForVehicle(dir = getCurrentDir()) {
  if (!dir) return null
  if (!cache.has(dir)) {
    let calibration = null
    try {
      const saved = JSON.parse(localStorage.getItem(KEY + dir))
      if (saved && [saved.zero, saved.reference, saved.millimeters].every(Number.isFinite) &&
          saved.reference !== saved.zero && saved.millimeters > 0) calibration = saved
    } catch { /* 没有可用的校准记录 */ }
    cache.set(dir, calibration)
  }
  return cache.get(dir)
}

export function saveTravelCalibration(dir, zero, reference, millimeters) {
  if (!dir) throw new Error('请先选择车辆。')
  if (![zero, reference, millimeters].every(Number.isFinite) || millimeters <= 0) {
    throw new Error('请采集两个参考点并填写实测行程。')
  }
  if (Math.abs(reference - zero) < 0.001) throw new Error('两次读数太接近，请压缩一段明确的行程后重新采集。')
  const calibration = { zero, reference, millimeters }
  localStorage.setItem(KEY + dir, JSON.stringify(calibration))
  cache.set(dir, calibration)
}

export function clearTravelCalibration(dir) {
  localStorage.removeItem(KEY + dir)
  cache.set(dir, null)
}

export function calibratedTravel(value, calibration) {
  if (!calibration || !Number.isFinite(value)) return NaN
  return (value - calibration.zero) * calibration.millimeters / (calibration.reference - calibration.zero)
}

