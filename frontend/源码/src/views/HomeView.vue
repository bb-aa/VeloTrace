<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { meta, tick } from '../store'
import { listVehicles } from '../archive'
import { demoStreamRunning } from '../serial'
import {
  captureStatus, fsAvailable, getCurrentDir, setCurrentDir, listDirs, openFolder,
  startLiveCapture, stopLiveCapture,
} from '../vehicle-fs'

const emit = defineEmits(['navigate'])
const notice = ref('')
const records = ref([])
const selectedDir = ref(getCurrentDir())
const vehicles = listVehicles().filter((vehicle) => vehicle.dir)
const connected = computed(() => meta.serial.status === 'connected' && !demoStreamRunning())
const busy = computed(() => captureStatus.active || captureStatus.saving)
const canStart = computed(() => connected.value && fsAvailable() && !busy.value)
const vehicleName = computed(() => vehicles.find((vehicle) => vehicle.dir === selectedDir.value)?.name || selectedDir.value || '未选车辆')
const recordingPath = computed(() => {
  const dir = (captureStatus.active || captureStatus.saving ? captureStatus.dir : selectedDir.value) || '.'
  return captureStatus.path || (dir === '.' ? '车辆信息' : '车辆信息/' + dir)
})
const dataAge = computed(() => {
  tick.value
  return meta.serial.lastSampleAt ? Math.max(0, (performance.now() - meta.serial.lastSampleAt) / 1000) : null
})
const dataLive = computed(() => connected.value && dataAge.value !== null && dataAge.value < 2)
const deviceState = computed(() => {
  if (connected.value) return '已连接'
  const status = meta.serial.status
  if (status === 'retrying') return '重连中'
  if (status === 'connecting') return '连接中'
  if (status === 'listening') return '等待设备连入'
  if (status === 'error') return '连接异常'
  return '未连接'
})
const duration = computed(() => {
  tick.value
  if (captureStatus.startedAt === null) return '00:00'
  const seconds = Math.floor(Math.max(0, (captureStatus.endedAt ?? performance.now()) - captureStatus.startedAt) / 1000)
  return [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':')
})
const recordingState = computed(() => {
  if (captureStatus.error) return '写入失败，正在重试'
  if (captureStatus.saving) return '正在保存'
  if (captureStatus.active) return dataLive.value ? '记录中' : '记录中 · 等待数据'
  if (captureStatus.startedAt === null) return '未开始'
  return captureStatus.written ? '已保存' : '未采到数据'
})

function selectVehicle() {
  const vehicle = vehicles.find((item) => item.dir === selectedDir.value)
  setCurrentDir(selectedDir.value, { switchCapture: true })
  meta.fields.vehicle = vehicle?.name || selectedDir.value || '—'
  meta.fields.configuration = vehicle?.owner || '—'
}

async function openRecord(dir, filename) {
  notice.value = ''
  try {
    await openFolder(dir, filename)
  } catch (error) {
    notice.value = '无法打开记录：' + error.message
  }
}

async function refreshRecords() {
  try {
    const { dirs, rootFiles = [] } = await listDirs()
    const folders = [{ name: '.', files: rootFiles }, ...dirs]
    records.value = folders.flatMap((folder) => {
      const names = new Set(folder.files)
      return folder.files
        .filter((name) => /^实时数据-.*\.(csv|log)$/i.test(name) &&
          (!name.endsWith('.log') || !names.has(name.replace(/\.log$/, '.csv'))))
        .map((name) => ({
          name,
          dir: folder.name,
          vehicle: vehicles.find((vehicle) => vehicle.dir === folder.name)?.name ||
            (folder.name === '.' ? '未归档车辆' : folder.name),
          timestamp: name.match(/(\d{8}-\d{6})/)?.[1] || '',
        }))
    }).sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 6)
  } catch (error) {
    notice.value = '读取记录失败：' + error.message
  }
}
function formatRecordTime(record) {
  const value = record.timestamp
  return value ? value.slice(4, 6) + '/' + value.slice(6, 8) + ' ' +
    value.slice(9, 11) + ':' + value.slice(11, 13) + ':' + value.slice(13, 15) : '—'
}
onMounted(refreshRecords)
watch(busy, (active) => { if (!active) refreshRecords() })
</script>

<template>
  <div class="workbench">
    <div class="title-row">
      <div>
        <h2>试验工作台</h2>
        <p class="muted">选择车辆、连接设备，然后开始记录。</p>
      </div>
      <button @click="emit('navigate', 'vehicles')">车辆档案</button>
    </div>

    <section class="summary">
      <div class="summary-card panel">
        <label for="workbench-vehicle">本次车辆</label>
        <select id="workbench-vehicle" v-model="selectedDir" :disabled="busy" @change="selectVehicle">
          <option value="">未选车辆</option>
          <option v-if="selectedDir && !vehicles.some((item) => item.dir === selectedDir)" :value="selectedDir">{{ vehicleName }}</option>
          <option v-for="vehicle in vehicles" :key="vehicle.dir" :value="vehicle.dir">{{ vehicle.name }}{{ vehicle.code ? ' · ' + vehicle.code : '' }}</option>
        </select>
        <small class="muted">{{ selectedDir ? '记录保存在此车辆目录' : '记录保存在「未归档车辆」' }}</small>
      </div>
      <div class="summary-card panel">
        <span class="muted">设备连接</span>
        <div class="summary-main">
          <strong>{{ deviceState }}</strong>
          <button @click="emit('navigate', 'devices')">{{ connected ? '查看设备' : '去连接' }}</button>
        </div>
        <small class="muted">{{ connected ? meta.serial.portLabel : (meta.serial.error || '连接车上传感器') }}</small>
      </div>
      <div class="summary-card panel">
        <span class="muted">实时数据</span>
        <strong :class="{ 'data-live': dataLive }">{{ dataLive ? '正在更新' : connected ? '等待数据' : '无实时数据' }}</strong>
        <small class="muted">
          {{ dataLive ? meta.serial.rate.toFixed(0) + ' 帧/秒 · ' + meta.channels.length + ' 个通道' :
            connected && dataAge !== null ? '最后一帧距今 ' + dataAge.toFixed(1) + ' 秒' : '由设备连接状态决定' }}
        </small>
      </div>
    </section>

    <section class="recording panel" aria-label="试验记录">
      <div class="recording-top">
        <h3>试验记录</h3>
        <span class="badge" :class="captureStatus.error ? 'error' : captureStatus.active || recordingState === '已保存' ? 'good' : 'neutral'" role="status">{{ recordingState }}</span>
      </div>
      <div class="recording-body">
        <div class="recording-stat"><span class="muted">记录时长</span><strong>{{ duration }}</strong></div>
        <div class="recording-stat"><span class="muted">已写入行数</span><strong>{{ captureStatus.written.toLocaleString() }}</strong></div>
        <div class="recording-actions">
          <button v-if="captureStatus.active" class="primary record-button" @click="stopLiveCapture">结束并保存</button>
          <button v-else class="primary record-button" :disabled="!canStart" @click="startLiveCapture(selectedDir || '.')">开始记录</button>
          <button v-if="!busy && captureStatus.filename" @click="openRecord(captureStatus.dir, captureStatus.filename)">查看本次记录</button>
        </div>
      </div>
      <div class="path"><span class="muted">保存位置</span> <span :title="captureStatus.path">{{ recordingPath }}</span></div>
      <div v-if="captureStatus.error" class="muted small" role="alert">{{ captureStatus.error }}</div>
    </section>

    <div class="lower">
      <section class="panel records">
        <div class="section-head">
          <h3>最近保存</h3>
          <button @click="emit('navigate', 'compare')">会话对比</button>
        </div>
        <div v-if="records.length" class="record-list">
          <div v-for="record in records" :key="record.dir + '/' + record.name" class="record-row">
            <span class="ellipsis" :title="record.name">{{ record.vehicle }} · {{ formatRecordTime(record) }}</span>
            <button @click="openRecord(record.dir, record.name)">打开文件</button>
          </div>
        </div>
        <p v-else class="muted small">完成一次记录后，文件会出现在这里。</p>
      </section>
      <section class="panel shortcuts">
        <h3>查看数据</h3>
        <div class="shortcut-grid">
          <button @click="emit('navigate', 'analysis')">数据曲线</button>
          <button @click="emit('navigate', 'attitude3d')">三维姿态</button>
          <button @click="emit('navigate', 'trajectory')">GPS 定位</button>
          <button @click="emit('navigate', 'import')">导入数据</button>
          <button @click="emit('navigate', 'specialty')">频谱分析</button>
          <button @click="emit('navigate', 'reports')">分析报告</button>
        </div>
      </section>
    </div>
    <p v-if="notice" class="muted small" role="status">{{ notice }}</p>
  </div>
</template>

<style scoped>
.workbench { flex: 1; min-height: 0; overflow-y: auto; display: grid; align-content: start; gap: .85rem; padding: .35rem .2rem 1rem; }
.title-row, .summary-main, .recording-top, .section-head, .record-row { display: flex; align-items: center; justify-content: space-between; gap: .65rem; }
h2, h3, p { margin: 0; }
h2 { font-size: 1.65rem; }
h3 { font-size: 1.05rem; }
.title-row p { margin-top: .25rem; }
.summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .7rem; }
.summary-card { display: grid; align-content: start; gap: .45rem; min-width: 0; padding: .75rem .85rem; }
.summary-card select { width: 100%; }
.summary-card strong { font-size: 1.12rem; }
.summary-card small { overflow-wrap: anywhere; }
.data-live { color: var(--accent); }
.recording { display: grid; gap: .7rem; padding: .85rem 1rem; }
.recording-top { justify-content: flex-start; }
.recording-body { display: flex; align-items: center; flex-wrap: wrap; gap: .8rem 2rem; }
.recording-stat { display: grid; gap: .15rem; }
.recording-stat strong { font-size: 1.8rem; line-height: 1.2; font-variant-numeric: tabular-nums; }
.recording-actions { margin-left: auto; display: flex; gap: .55rem; flex-wrap: wrap; }
.record-button { min-width: 9rem; padding: .52rem .8rem; font-weight: 700; }
.path { overflow-wrap: anywhere; font-size: .88rem; }
.path .muted { margin-right: .4rem; }
.lower { display: grid; grid-template-columns: 1.2fr 1fr; gap: .7rem; }
.records, .shortcuts { min-width: 0; padding: .7rem .85rem; display: grid; align-content: start; gap: .55rem; }
.record-row { padding: .25rem 0; border-bottom: 1px solid var(--line); }
.record-row:last-child { border-bottom: 0; }
.record-row button { flex: none; }
.shortcut-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .45rem; }
.shortcut-grid button { padding: .45rem; }
@media (max-width: 850px) {
  .summary { grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); }
  .lower { grid-template-columns: 1fr; }
  .recording-actions { margin-left: 0; }
}
</style>

