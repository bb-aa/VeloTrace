import { shallowRef } from 'vue'

export const fix = shallowRef(null)
export const trail = []
export const gpsState = shallowRef('等待定位报文')

export function resetGps() {
  trail.length = 0
  fix.value = null
  gpsState.value = '等待定位报文'
}

function degrees(raw, direction, latitude) {
  if (!(latitude ? /^[NS]$/ : /^[EW]$/).test(direction) ||
      !(latitude ? /^\d{4}(\.\d+)?$/ : /^\d{5}(\.\d+)?$/).test(raw)) return NaN
  const whole = Math.floor(Number(raw) / 100)
  const minutes = Number(raw) - whole * 100
  if (minutes >= 60) return NaN
  return (whole + minutes / 60) * (/[SW]/.test(direction) ? -1 : 1)
}

export function parseGps(line) {
  const match = /^\$[A-Z]{2}(RMC|GGA),([^*]+)\*([\da-f]{2})$/i.exec(line)
  if (!match) return null
  let check = 0
  for (const char of line.slice(1, -3)) check ^= char.charCodeAt(0)
  if (check !== parseInt(match[3], 16)) return null
  const fields = match[2].split(',')
  const rmc = match[1] === 'RMC'
  if (rmc ? fields[1] !== 'A' : !/^[1-5]$/.test(fields[5])) return null
  const i = rmc ? 2 : 1
  const lat = degrees(fields[i], fields[i+1], true)
  const lon = degrees(fields[i+2], fields[i+3], false)
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null
  const knots = rmc && fields[6] ? Number(fields[6]) : NaN
  const course = rmc && fields[7] ? Number(fields[7]) : NaN
  return { lat, lon, speed: Number.isFinite(knots) && knots >= 0 ? knots * 1.852 : null,
    heading: course >= 0 && course <= 360 ? course : null }
}

export function receiveGps(line) {
  const text = line.trim()
  if (!/^\$..(?:GGA|RMC),|^#GNSS,/.test(text)) return false
  if (text.startsWith('#GNSS,')) {
    if (!fix.value) gpsState.value = '收到 GNSS，等待标准定位报文'
    return true
  }
  const point = parseGps(text)
  if (!point) {
    gpsState.value = '定位无效'
    return true
  }
  const previous = fix.value
  const now = Date.now()
  if (previous && now - previous.at < 5000) {
    if (point.speed === null && now - previous.speedAt < 3000) {
      point.speed = previous.speed
      point.speedAt = previous.speedAt
    }
    if (point.heading === null) {
      const x = (point.lon - previous.lon) * Math.cos(point.lat * Math.PI / 180)
      const y = point.lat - previous.lat
      point.heading = Math.hypot(x,y) > 0.00001
        ? (Math.atan2(x,y) * 180 / Math.PI + 360) % 360 : previous.heading
    }
  }
  if (!previous || previous.lat !== point.lat || previous.lon !== point.lon) {
    if (trail.length >= 12000) trail.splice(0, 1000)
    trail.push([point.lat, point.lon])
  }
  fix.value = { speedAt: now, ...point, at: now }
  gpsState.value = '已定位'
  return true
}

