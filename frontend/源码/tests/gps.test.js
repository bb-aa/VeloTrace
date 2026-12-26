import { it, expect } from 'vitest'
import { fix, receiveGps, gpsState, resetGps, trail } from '../src/gps'
function nmea(text) {
  let crc = 0
  for (const c of text) crc ^= c.charCodeAt(0)
  return '$' + text + '*' + crc.toString(16).padStart(2, '0')
}
it('moves the vehicle from RMC and GGA, rejects bad fixes and clears session', () => {
  resetGps()
  receiveGps(nmea('GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W'))
  expect(fix.value.lat).toBeCloseTo(48.1173)
  expect(fix.value.speed).toBeCloseTo(41.4848)
  expect(fix.value.heading).toBe(84.4)
  receiveGps(nmea('GNGGA,123520,4807.040,N,01131.010,E,1,08,0.9,545.4,M,46.9,M,,'))
  expect(trail.length).toBe(2)
  expect(fix.value.lon).toBeCloseTo(11.51683,5)
  receiveGps(nmea('GPRMC,123521,V,4807.001,N,01131.000,E,0,0,230394,,'))
  expect(gpsState.value).toBe('定位无效')
  receiveGps('$GNGGA,120000,3000.000,N,12000.000,E,1*FF')
  expect(trail.length).toBe(2)
  resetGps()
  expect(fix.value).toBeNull()
  expect(trail).toHaveLength(0)
})
