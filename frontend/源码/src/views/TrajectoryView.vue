<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { fix, gpsState, trail } from '../gps'
import { meta } from '../store'

const host = ref(null)
const follow = ref(true)
const offline = ref(false)
const now = ref(Date.now())
const live = computed(() => meta.serial.status === 'connected' && gpsState.value === '已定位' &&
  fix.value && now.value - fix.value.at < 5000)
const status = computed(() => {
  if (meta.serial.status !== 'connected') return '设备未连接'
  if (gpsState.value !== '已定位') return gpsState.value
  return live.value ? '已定位' : '定位已超时'
})
let map, route, marker, observer, timer, onlineLayer, offlineLayer, fallbackTimer
let tileLoaded = false

// 离线经纬度网格底图：无外网时自动启用。瓦片坐标与在线 OSM 一致（WGS-84 / Web Mercator），
// 因此车辆标记、轨迹线与真实经纬度严格对齐，不产生坐标系偏移，且完全不依赖网络。
function createOfflineLayer() {
  const OfflineGrid = L.GridLayer.extend({
    createTile(coords) {
      const size = this.getTileSize()
      const tile = document.createElement('canvas')
      tile.width = size.x
      tile.height = size.y
      const ctx = tile.getContext('2d')
      const n = Math.pow(2, coords.z)
      const lonLeft = coords.x / n * 360 - 180
      const latTop = Math.atan(Math.sinh(Math.PI * (1 - 2 * coords.y / n))) * 180 / Math.PI

      ctx.fillStyle = '#e9eff5'
      ctx.fillRect(0, 0, tile.width, tile.height)
      // 每瓦片 4x4 细网格
      ctx.strokeStyle = '#cfdbe7'
      ctx.lineWidth = 1
      const step = tile.width / 4
      for (let i = 1; i < 4; i++) {
        ctx.beginPath(); ctx.moveTo(i * step, 0); ctx.lineTo(i * step, tile.height); ctx.stroke()
        ctx.beginPath(); ctx.moveTo(0, i * step); ctx.lineTo(tile.width, i * step); ctx.stroke()
      }
      // 瓦片边界线
      ctx.strokeStyle = '#aebfd0'
      ctx.strokeRect(0.5, 0.5, tile.width - 1, tile.height - 1)
      // 放大到一定级别后标注左上角经纬度
      if (coords.z >= 10) {
        ctx.fillStyle = '#5b6b7c'
        ctx.font = '10px monospace'
        ctx.fillText(`${latTop.toFixed(4)}°, ${lonLeft.toFixed(4)}°`, 6, 14)
      }
      return tile
    }
  })
  return new OfflineGrid({ maxZoom: 19 })
}

function switchToOffline() {
  if (offline.value) return
  offline.value = true
  clearTimeout(fallbackTimer)
  onlineLayer?.remove()
  if (!offlineLayer) offlineLayer = createOfflineLayer().addTo(map)
}
function refresh() {
  if (!map) return
  const point = fix.value
  route.setLatLngs(trail)
  if (!point) {
    marker?.remove()
    marker = null
    return
  }
  const position = [point.lat, point.lon]
  if (!marker) {
    const icon = L.divIcon({ className: 'vehicle-marker', iconSize: [44,44],
      html: '<div class="car-body"><i></i></div>' })
    marker = L.marker(position, { icon, title: '车辆位置', keyboard: false }).addTo(map)
    if (follow.value) map.setView(position, 17, { animate: false })
  } else {
    marker.setLatLng(position)
    if (follow.value) map.panInside(position, { padding: [110,110], animate: false })
  }
  marker.getElement().querySelector('.car-body').style.transform = 'rotate(' + (point.heading ?? 0) + 'deg)'
  marker.setOpacity(live.value ? 1 : 0.5)
}
function locate() {
  follow.value = true
  if (fix.value) map.setView([fix.value.lat, fix.value.lon], Math.max(16, map.getZoom()))
}
onMounted(() => {
  map = L.map(host.value, { attributionControl: false }).setView([35,105], 4)
  L.control.attribution({ prefix: false }).addTo(map)
  onlineLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors'
  }).on('tileerror', switchToOffline).on('tileload', () => { tileLoaded = true }).addTo(map)
  // 无外网时 OSM 连接会挂起数秒才报错；超时 3.5s 仍未加载到瓦片即自动切离线网格
  fallbackTimer = setTimeout(() => { if (!tileLoaded) switchToOffline() }, 3500)
  route = L.polyline([], { color: '#0070db', weight: 5, opacity: 0.85 }).addTo(map)
  map.on('dragstart', () => follow.value = false)
  observer = new ResizeObserver(() => map.invalidateSize())
  observer.observe(host.value)
  timer = setInterval(() => now.value = Date.now(), 500)
  refresh()
})
watch([fix, live], refresh)
onBeforeUnmount(() => {
  clearInterval(timer)
  clearTimeout(fallbackTimer)
  observer?.disconnect()
  map?.remove()
})
</script>

<template>
  <div class="gps-page">
    <div class="gps-bar panel">
      <strong>GPS 定位</strong>
      <span class="badge" :class="live ? 'good' : 'neutral'">{{ status }}</span>
      <span v-if="fix" class="mono">{{ live ? '' : '上次定位 ' }}{{ fix.lat.toFixed(6) }}, {{ fix.lon.toFixed(6) }}</span>
      <strong v-if="live && fix.speed !== null">{{ fix.speed.toFixed(1) }} km/h</strong>
      <span class="spacer" />
      <button :class="{ active: follow }" @click="follow ? follow = false : locate()">跟随车辆</button>
      <button :disabled="!fix" @click="locate">回到车辆</button>
    </div>
    <div class="map-frame panel">
      <div ref="host" class="gps-map" />
      <span v-if="offline" class="map-message">离线网格底图（无外网，坐标与轨迹正常显示）</span>
    </div>
  </div>
</template>

<style scoped>
.gps-page { flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column; gap: .55rem; }
.gps-bar { display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; padding: .45rem .75rem; }
.map-frame { flex: 1; position: relative; min-height: 0; overflow: hidden; isolation: isolate; }
.gps-map { position: absolute; inset: 0; background: #dae3eb; }
.map-message { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); background: #162335; color: white; padding: .5rem 1rem; border-radius: 6px; z-index: 1100; }
.gps-map :deep(.vehicle-marker) { display: grid; place-items: center; background: #0070db35; border-radius: 50%; }
.gps-map :deep(.car-body) { width: 20px; height: 34px; border: 2px solid white; border-radius: 8px 8px 5px 5px; background: #0876ed; box-shadow: 0 1px 5px #1239; position: relative; }
.gps-map :deep(.car-body i) { position: absolute; inset: 6px 2px 4px; border-top: 6px solid #132d45; border-bottom: 4px solid #132d45; border-radius: 3px; }
.gps-map :deep(.car-body::before) { content: ''; position: absolute; top: -10px; left: 50%; transform: translateX(-50%); border: 5px solid transparent; border-top: 0; border-bottom: 6px solid #0068ca; }
</style>

