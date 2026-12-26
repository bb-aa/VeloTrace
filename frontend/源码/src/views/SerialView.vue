<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import {
  meta, buffers, tick, clearChannels, exportCsv, refreshStats,
} from '../store'
import {
  BAUD_RATES, PROTOCOLS, connect, demoStreamRunning, disconnect, isSupported,
  send, setLineHook, startDemoStream, stopDemoStream,
} from '../serial'
import * as tcp from '../tcp'
import { captureStatus, getCurrentDir } from '../vehicle-fs'
import { calibrationForVehicle, saveTravelCalibration, clearTravelCalibration } from '../travel-calibration'
import { formatNumber, sampleRateOf } from '../dsp'
import ChartCanvas from '../components/ChartCanvas.vue'
import AttitudeGauge from '../components/AttitudeGauge.vue'

/* 姿态传感器数据：从缓冲区读最新值，按通道名匹配（兼容中文名与常见英文别名） */
const ATTITUDE_ALIASES = {
  roll: ['横滚角', 'roll', 'rollangle', 'phi'],
  pitch: ['俯仰角', 'pitch', 'theta'],
  yaw: ['偏航角', 'yaw', 'heading', 'psi'],
  ax: ['加速度x', 'ax', 'accelx', 'accx'],
  ay: ['加速度y', 'ay', 'accely', 'accy'],
  az: ['加速度z', 'az', 'accelz', 'accz'],
  gx: ['角速度x', 'gx', 'gyrox', 'gyx'],
  gy: ['角速度y', 'gy', 'gyroy', 'gyy'],
  gz: ['角速度z', 'gz', 'gyroz', 'gyz'],
  temp: ['imu温度', '温度', 'temperature', 'temp'],
}

const attitude = reactive({
  roll: NaN, pitch: NaN, yaw: NaN,
  ax: NaN, ay: NaN, az: NaN,
  gx: NaN, gy: NaN, gz: NaN,
  temp: NaN,
})

function latestByAliases(aliases) {
  const names = aliases.map((name) => name.toLowerCase().replace(/\s+/g, ''))
  const channel = meta.channels.find((c) => names.includes(c.name.toLowerCase().replace(/\s+/g, '')))
  if (!channel) return NaN
  const buffer = buffers.get(channel.id)
  return buffer?.values.length ? buffer.values[buffer.values.length - 1] : NaN
}

function refreshAttitude() {
  for (const [key, aliases] of Object.entries(ATTITUDE_ALIASES)) {
    attitude[key] = latestByAliases(aliases)
  }
}

const hasImu = computed(() => Number.isFinite(attitude.roll) || Number.isFinite(attitude.pitch))
const imuValue = (value, digits = 2) => (Number.isFinite(value) ? formatNumber(value, digits) : '—')

const config = reactive({
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
  flowControl: 'none',
  protocol: 'csv',
  delimiter: ',',
  useFirstAsTime: false,
  bufferSize: 4096,
})

// 接入方式：serial = 串口，tcp = WiFi/TCP
// 默认落在 WiFi/TCP 页并预填设备地址，与外发版保持一致（联网即可连接）
const access = ref('tcp')
const tcpConfig = reactive({
  mode: 'client',
  host: '192.168.4.1',
  port: 8080,
})
const tcpAvailable = tcp.isSupported()

const calibrationDir = getCurrentDir()
const calibration = shallowRef(calibrationForVehicle(calibrationDir))
const zeroReading = ref(null)
const referenceReading = ref(null)
const referenceMm = ref('')
const calibrationNotice = ref('')
const rawTravel = computed(() => {
  tick.value
  const channel = meta.channels.find((item) => item.name === '线性位移')
  return buffers.get(channel?.id)?.values.at(-1)
})
function captureTravel(target) {
  if (meta.serial.status !== 'connected' || !meta.serial.lastSampleAt ||
      performance.now() - meta.serial.lastSampleAt > 1500 || !Number.isFinite(rawTravel.value)) {
    calibrationNotice.value = '当前没有新的位移读数。'
    return
  }
  if (target === 'zero') zeroReading.value = rawTravel.value
  else referenceReading.value = rawTravel.value
  calibrationNotice.value = ''
}
function saveCalibration() {
  try {
    saveTravelCalibration(calibrationDir, zeroReading.value, referenceReading.value, Number(referenceMm.value))
    calibration.value = calibrationForVehicle(calibrationDir)
    calibrationNotice.value = '已保存。随后收到的数据会显示「校准位移」。'
  } catch (error) {
    calibrationNotice.value = error.message
  }
}
function resetCalibration() {
  clearTravelCalibration(calibrationDir)
  calibration.value = null
  zeroReading.value = referenceReading.value = null
  referenceMm.value = ''
  calibrationNotice.value = '已清除位移校准。'
}



function switchAccess(next) {
  if (access.value === next) return
  if (meta.serial.status === 'connected' || meta.serial.status === 'listening') doDisconnect()
  access.value = next
  errorText.value = ''
  notice.value = next === 'tcp' ? '已切换到 WiFi / TCP 接入' : '已切换到串口接入'
}

const mode = ref('stack')
const windowSec = ref(10)
const showMonitor = ref(true)
const cursor = ref(NaN)
const hover = ref(NaN)
const busy = ref(false)
const notice = ref('')
const errorText = ref('')

const logs = ref([])
const paused = ref(false)
const logBox = ref(null)
const stickToBottom = ref(true)

const sendText = ref('')
const sendHex = ref(false)
const appendNewline = ref(true)
const shortcuts = ref(loadShortcuts())

let pending = []
let flushTimer = null

const connected = computed(() => meta.serial.status === 'connected' || meta.serial.status === 'listening')
const statusText = computed(() => ({
  idle: '未连接',
  connecting: '正在连接…',
  listening: '监听中',
  connected: '已连接',
  error: '连接失败',
}[meta.serial.status] || '未连接'))
const statusClass = computed(() => ({
  connected: 'good', listening: 'warning', connecting: 'warning', error: 'error',
}[meta.serial.status] || 'neutral'))


const hoverValues = computed(() => {
  if (!Number.isFinite(hover.value)) return null
  const t = hover.value
  return meta.channels.map((channel) => {
    const buffer = buffers.get(channel.id)
    if (!buffer?.time.length) return { channel, value: NaN }
    let index = buffer.time.length - 1
    // 二分找最近点
    let lo = 0
    let hi = buffer.time.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (buffer.time[mid] < t) lo = mid + 1
      else hi = mid - 1
    }
    const candidates = [hi, lo].filter((k) => k >= 0 && k < buffer.time.length)
    let best = index
    let bestDist = Infinity
    for (const k of candidates) {
      const dist = Math.abs(buffer.time[k] - t)
      if (dist < bestDist) { bestDist = dist; best = k }
    }
    return { channel, value: buffer.values[best] }
  })
})

function loadShortcuts() {
  try {
    const raw = localStorage.getItem('eesix.shortcuts')
    return raw ? JSON.parse(raw) : ['AT', 'VER?', 'START']
  } catch {
    return []
  }
}

function saveShortcuts() {
  localStorage.setItem('eesix.shortcuts', JSON.stringify(shortcuts.value.slice(0, 8)))
}

function pushShortcut() {
  const text = sendText.value.trim()
  if (!text || shortcuts.value.includes(text)) return
  shortcuts.value = [...shortcuts.value, text].slice(0, 8)
  saveShortcuts()
}

function dropShortcut(index) {
  shortcuts.value = shortcuts.value.filter((_, i) => i !== index)
  saveShortcuts()
}

function appendLog(line) {
  if (paused.value) return
  pending.push({ time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), text: line })
}

function flushLogs() {
  if (!pending.length) return
  const batch = pending.splice(0, 400)
  logs.value = logs.value.concat(batch).slice(-400)
  if (stickToBottom.value) {
    nextTick(() => {
      if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight
    })
  }
}

function onLogScroll() {
  const box = logBox.value
  if (!box) return
  stickToBottom.value = box.scrollHeight - box.scrollTop - box.clientHeight < 24
}

async function doConnect() {
  busy.value = true
  errorText.value = ''
  notice.value = ''
  try {
    if (demoStreamRunning()) stopDemoStream()
    if (access.value === 'tcp') {
      await tcp.connect({ ...tcpConfig })
      notice.value = tcpConfig.mode === 'server'
        ? `TCP 服务端已监听 :${tcpConfig.port}，等待设备连入`
        : `已连接 TCP ${tcpConfig.host}:${tcpConfig.port}`
    } else {
      await connect({ ...config })
      notice.value = `已打开串口 · ${meta.serial.baudRate} bps`
    }
  } catch (error) {
    errorText.value = error.message
  } finally {
    busy.value = false
  }
}

async function doDisconnect() {
  busy.value = true
  try {
    if (demoStreamRunning()) stopDemoStream()
    if (access.value === 'tcp') {
      await tcp.disconnect()
      notice.value = 'TCP 连接已关闭'
    } else {
      await disconnect()
      notice.value = '串口已关闭'
    }
  } finally {
    busy.value = false
  }
}

function doDemo() {
  errorText.value = ''
  if (demoStreamRunning()) {
    stopDemoStream()
    notice.value = '演示数据流已停止'
  } else {
    startDemoStream()
    notice.value = '演示数据流运行中 · 100 Hz'
  }
}

async function doSend(text = sendText.value) {
  if (!text) return
  errorText.value = ''
  try {
    const bytes = access.value === 'tcp'
      ? await tcp.send(text, { hex: sendHex.value, appendNewline: appendNewline.value })
      : await send(text, { hex: sendHex.value, appendNewline: appendNewline.value })
    if (bytes) {
      logs.value = logs.value.concat([{
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        text: `→ ${text}`,
        out: true,
      }]).slice(-400)
    }
  } catch (error) {
    errorText.value = error.message
  }
}

function doExport() {
  const rows = exportCsv()
  notice.value = rows ? `已导出 ${rows} 行 CSV` : '当前没有可导出的采样'
}

function doClear() {
  clearChannels()
  logs.value = []
  cursor.value = NaN
  notice.value = '已清空当前会话'
  refreshStats(true)
}

function onSeek(t) {
  cursor.value = t
}

function onZoom({ direction, at }) {
  const current = windowSec.value || 30
  const factor = direction > 0 ? 1.35 : 1 / 1.35
  windowSec.value = Math.min(600, Math.max(0.5, current * factor))
  if (Number.isFinite(at)) cursor.value = at
}

function resetZoom() {
  windowSec.value = 10
  cursor.value = NaN
}

watch(logs, () => { flushLogs() })

onMounted(() => {
  const lineSink = (line) => appendLog(line)
  setLineHook(lineSink)
  if (tcpAvailable) tcp.setLineHook(lineSink)
  flushTimer = setInterval(() => {
    flushLogs()
    refreshAttitude()
  }, 200)
  refreshAttitude()
  refreshStats(true)
  // ?demo=1 直接跑演示数据流，用于无硬件时演示和验收
  if (new URLSearchParams(window.location.search).get('demo') === '1') {
    startDemoStream()
    notice.value = '演示数据流运行中 · 100 Hz'
  }
})

onBeforeUnmount(() => {
  setLineHook(null)
  if (tcpAvailable) {
    // 只注销本页的日志显示钩子；IPC 订阅与连接保持在 App 层，
    // 切到三维姿态等页面时数据流不能中断，否则姿态会卡住。
    tcp.setLineHook(null)
  }
  if (flushTimer) clearInterval(flushTimer)
})
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">设备接入</span>
      <span class="divider-v" />
      <div class="seg">
        <button :class="{ active: access === 'serial' }" @click="switchAccess('serial')">串口</button>
        <button :class="{ active: access === 'tcp' }" @click="switchAccess('tcp')">WiFi / TCP</button>
      </div>
      <span class="spacer" />
      <button class="primary" :disabled="busy || connected || (access === 'serial' ? !isSupported() : !tcpAvailable)" @click="doConnect">
        {{ access === 'tcp' ? '建立 TCP 连接' : '连接串口' }}
      </button>
      <button :disabled="busy || !connected" @click="doDisconnect">断开</button>
      <button :class="{ active: demoStreamRunning() }" @click="doDemo">
        {{ demoStreamRunning() ? '停止演示流' : '演示数据流' }}
      </button>
      <button @click="doExport">导出 CSV</button>
      <button @click="doClear">清空</button>
    </div>

    <div v-if="access === 'serial' && !isSupported()" class="alert panel">
      <span class="heading">当前环境不支持 Web Serial</span>
      <span class="muted small">
        请使用 Chrome / Edge 打开，或使用本项目打包的桌面版（Windows .exe / Ubuntu 桌面版）。
        Firefox、Safari 不提供串口能力。
      </span>
    </div>

    <div v-if="access === 'tcp' && !tcpAvailable" class="alert panel">
      <span class="heading">当前环境不支持 TCP 接入</span>
      <span class="muted small">
        TCP socket 在浏览器渲染进程里不可用，请使用本项目打包的桌面版（Windows .exe / Ubuntu 桌面版）。
      </span>
    </div>

    <div v-if="errorText" class="alert error panel">
      <span class="heading">连接错误</span>
      <span class="small">{{ errorText }}</span>
    </div>

    <details v-if="access === 'tcp'" class="panel travel-calibration">
      <summary>悬挂位移校准 · {{ calibration ? '已校准' : '未校准' }}</summary>
      <p class="hint">车辆 {{ calibrationDir || '未选择，请先到车辆档案选车' }} · 设备位移读数 {{ Number.isFinite(rawTravel) ? rawTravel.toFixed(5) : '—' }} mm</p>
      <p v-if="captureStatus.active || captureStatus.saving" class="hint">结束记录后可修改校准。</p>
      <fieldset :disabled="!calibrationDir || captureStatus.active || captureStatus.saving">
        <p class="hint">先在参考零位采点，再压缩一段用尺量过的行程并采第二点。</p>
        <button @click="captureTravel('zero')">采集零位</button>
        <span>{{ zeroReading?.toFixed(5) ?? '—' }}</span>
        <button @click="captureTravel('reference')">采集压缩位置</button>
        <span>{{ referenceReading?.toFixed(5) ?? '—' }}</span>
        <label>实测压缩 <input v-model="referenceMm" type="number" min="0" step="any" /> mm</label>
        <button @click="saveCalibration">保存校准</button>
        <button v-if="calibration" @click="resetCalibration">清除校准</button>
      </fieldset>
      <p v-if="calibrationNotice" class="hint" role="status">{{ calibrationNotice }}</p>
    </details>

    <div class="body">
      <aside class="side panel">
        <div class="side-head">
          <span class="heading">端口状态</span>
          <span class="badge" :class="statusClass">{{ statusText }}</span>
        </div>
        <dl class="kv">
          <dt>设备</dt><dd class="ellipsis" :title="meta.serial.portLabel">{{ meta.serial.portLabel }}</dd>
          <dt>{{ access === 'tcp' ? '模式' : '波特率' }}</dt>
          <dd class="mono">{{ access === 'tcp' ? (tcpConfig.mode === 'server' ? '服务端' : '客户端') : meta.serial.baudRate }}</dd>
          <dt>{{ access === 'tcp' ? '通道' : '标识' }}</dt><dd class="mono ellipsis" :title="meta.serial.usb">{{ meta.serial.usb || '—' }}</dd>
          <dt>接收</dt><dd class="mono">{{ meta.serial.bytesIn.toLocaleString() }} B</dd>
          <dt>发送</dt><dd class="mono">{{ meta.serial.bytesOut.toLocaleString() }} B</dd>
          <dt>行率</dt><dd class="mono">{{ meta.serial.rate.toFixed(1) }}</dd>
          <dt>总行数</dt><dd class="mono">{{ meta.serial.lines.toLocaleString() }}</dd>
          <dt>有效帧</dt><dd class="mono">{{ meta.serial.frames.toLocaleString() }}</dd>
          <dt>校验失败</dt><dd class="mono">{{ meta.serial.crcFail.toLocaleString() }}</dd>
        </dl>

        <div class="divider" />
        <span class="heading section">{{ access === 'tcp' ? 'TCP 连接参数' : '串口连接参数' }}</span>

        <template v-if="access === 'tcp'">
          <label class="field">
            <span>模式</span>
            <select v-model="tcpConfig.mode" :disabled="connected">
              <option value="client">客户端（连接设备）</option>
              <option value="server">服务端（等待设备）</option>
            </select>
          </label>
          <div class="grid2">
            <label class="field">
              <span>主机</span>
              <input v-model="tcpConfig.host" class="mini-input mono" :disabled="connected || tcpConfig.mode === 'server'" placeholder="127.0.0.1">
            </label>
            <label class="field">
              <span>端口</span>
              <input v-model.number="tcpConfig.port" class="mini-input mono" type="number" min="1" max="65535" :disabled="connected">
            </label>
          </div>
          <p class="hint">
            {{ tcpConfig.mode === 'server'
              ? '本机监听该端口，设备作为客户端连入；适合设备主动上报。'
              : '作为客户端连接设备的 IP 与端口；适合设备端监听。' }}
          </p>
        </template>

        <template v-else>
          <label class="field">
            <span>波特率</span>
            <select v-model.number="config.baudRate">
              <option v-for="rate in BAUD_RATES" :key="rate" :value="rate">{{ rate }}</option>
            </select>
          </label>
          <div class="grid2">
            <label class="field">
              <span>数据位</span>
              <select v-model.number="config.dataBits">
                <option :value="8">8</option>
                <option :value="7">7</option>
                <option :value="6">6</option>
                <option :value="5">5</option>
              </select>
            </label>
            <label class="field">
              <span>停止位</span>
              <select v-model.number="config.stopBits">
                <option :value="1">1</option>
                <option :value="2">2</option>
              </select>
            </label>
            <label class="field">
              <span>校验</span>
              <select v-model="config.parity">
                <option value="none">无</option>
                <option value="even">偶</option>
                <option value="odd">奇</option>
              </select>
            </label>
            <label class="field">
              <span>流控</span>
              <select v-model="config.flowControl">
                <option value="none">无</option>
                <option value="hardware">硬件</option>
              </select>
            </label>
          </div>
        </template>

        <div class="divider" />
        <span class="heading section">数据解析</span>
        <label class="field">
          <span>协议</span>
          <select v-model="config.protocol">
            <option v-for="item in PROTOCOLS" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </label>
        <div v-if="config.protocol === 'csv'" class="grid2">
          <label class="field">
            <span>分隔符</span>
            <select v-model="config.delimiter">
              <option value=",">逗号 ,</option>
              <option value=";">分号 ;</option>
              <option value="\t">制表符</option>
              <option value=" ">空格</option>
            </select>
          </label>
          <label class="field checkbox">
            <span>首列为时间</span>
            <input v-model="config.useFirstAsTime" type="checkbox">
          </label>
        </div>
        <p class="hint">
          {{ PROTOCOLS.find((p) => p.id === config.protocol)?.sample }}
        </p>

      </aside>

      <div class="main">
        <div class="imu-panel panel">
          <div class="imu-head">
            <span class="heading">姿态传感器 · IMU 实时数据</span>
            <span class="badge" :class="hasImu ? 'good' : 'neutral'">
              {{ hasImu ? '在线' : '无数据' }}
            </span>
            <span class="spacer" />
            <span class="muted small">横滚 / 俯仰 / 偏航 · 三轴加速度 · 三轴角速度</span>
          </div>
          <div class="imu-body">
            <div class="gauge-box">
              <AttitudeGauge
                :pitch="attitude.pitch"
                :roll="attitude.roll"
                :heading="attitude.yaw"
                :theme-key="meta.effectiveTheme"
              />
            </div>
            <div class="angle-readouts">
              <div class="angle-card">
                <span class="angle-label">横滚角</span>
                <b class="angle-value">{{ imuValue(attitude.roll, 1) }}<i>°</i></b>
                <span class="angle-bar"><i :style="{ width: `${Math.min(100, Math.abs(attitude.roll) / 45 * 100)}%` }" /></span>
              </div>
              <div class="angle-card accent">
                <span class="angle-label">俯仰角</span>
                <b class="angle-value">{{ imuValue(attitude.pitch, 1) }}<i>°</i></b>
                <span class="angle-bar"><i :style="{ width: `${Math.min(100, Math.abs(attitude.pitch) / 45 * 100)}%` }" /></span>
              </div>
              <div class="angle-card blue">
                <span class="angle-label">偏航角</span>
                <b class="angle-value">{{ imuValue(attitude.yaw, 1) }}<i>°</i></b>
                <span class="angle-bar"><i :style="{ width: `${Math.min(100, (attitude.yaw % 360) / 360 * 100)}%` }" /></span>
              </div>
            </div>
            <div class="axis-grid">
              <div class="axis-group">
                <span class="axis-title">加速度 <small>g</small></span>
                <div class="axis-row"><span>X</span><b class="mono">{{ imuValue(attitude.ax, 3) }}</b></div>
                <div class="axis-row"><span>Y</span><b class="mono">{{ imuValue(attitude.ay, 3) }}</b></div>
                <div class="axis-row"><span>Z</span><b class="mono">{{ imuValue(attitude.az, 3) }}</b></div>
              </div>
              <div class="axis-group">
                <span class="axis-title">角速度 <small>°/s</small></span>
                <div class="axis-row"><span>X</span><b class="mono">{{ imuValue(attitude.gx, 1) }}</b></div>
                <div class="axis-row"><span>Y</span><b class="mono">{{ imuValue(attitude.gy, 1) }}</b></div>
                <div class="axis-row"><span>Z</span><b class="mono">{{ imuValue(attitude.gz, 1) }}</b></div>
              </div>
              <div class="axis-group temp-group">
                <span class="axis-title">温度 <small>°C</small></span>
                <b class="temp-value mono">{{ imuValue(attitude.temp, 1) }}<i>°C</i></b>
                <span class="muted small">板载传感器</span>
              </div>
            </div>
          </div>
          <p v-if="!hasImu" class="hint imu-hint">
            未检测到姿态通道。点击「演示数据流」看模拟 IMU 数据，或让设备按 CSV / 键值对 / JSON 输出
            <span class="mono">roll, pitch, yaw, ax, ay, az, gx, gy, gz, temp</span>。
          </p>
        </div>

        <div class="chart-wrap panel">
          <div class="chart-head">
            <span class="heading">实时波形</span>
            <span class="muted small">{{ windowSec }} 秒窗口</span>
            <span class="spacer" />
            <button :class="{ active: showMonitor }" title="显示 / 隐藏报文区" @click="showMonitor = !showMonitor">
              报文
            </button>
            <span class="divider-v" />
            <button :class="{ active: mode === 'stack' }" @click="mode = 'stack'">分轨</button>
            <button :class="{ active: mode === 'overlay' }" @click="mode = 'overlay'">叠加</button>
            <span class="divider-v" />
            <button v-for="span in [5, 10, 30, 60]" :key="span"
                    :class="{ active: windowSec === span }" @click="windowSec = span">
              {{ span }}s
            </button>
            <button @click="resetZoom">复位</button>
          </div>
          <div class="chart-box">
            <ChartCanvas
              :tracks="meta.channels"
              :mode="mode"
              :window-sec="windowSec"
              :cursor="cursor"
              :theme-key="meta.effectiveTheme"
              @seek="onSeek"
              @zoom="onZoom"
              @reset="resetZoom"
              @hover="(t) => hover = t"
            />
          </div>
          <div v-if="hoverValues" class="readout">
            <span class="muted small">t = {{ hover.toFixed(3) }} s</span>
            <span v-for="item in hoverValues" :key="item.channel.id" class="readout-item">
              <i class="swatch" :style="{ background: `var(${item.channel.color})` }" />
              {{ item.channel.name }}
              <b class="mono">{{ formatNumber(item.value, 2) }}</b>
              <span class="muted">{{ item.channel.unit }}</span>
            </span>
          </div>
        </div>

        <div v-show="showMonitor" class="monitor panel">
          <div class="monitor-head">
            <span class="heading">报文监视</span>
            <span class="muted small">{{ logs.length }} 条（保留最近 400 条）</span>
            <span class="spacer" />
            <button :class="{ active: paused }" @click="paused = !paused">
              {{ paused ? '继续' : '暂停' }}
            </button>
            <button @click="logs = []">清屏</button>
          </div>

          <div ref="logBox" class="log" @scroll="onLogScroll">
            <div v-for="(line, index) in logs" :key="index" class="log-line" :class="{ out: line.out }">
              <span class="log-time mono">{{ line.time }}</span>
              <span class="log-text mono">{{ line.text }}</span>
            </div>
            <p v-if="!logs.length" class="hint pad">
              等待数据… 建立串口 / TCP 连接或启动演示数据流后，原始报文会逐行显示在这里。
            </p>
          </div>

          <div class="sender">
            <input
              v-model="sendText"
              class="send-input mono"
              placeholder="发送内容，例如 AT 或 01 03 00 00"
              @keydown.enter="doSend()"
            >
            <label class="check-inline"><input v-model="sendHex" type="checkbox"> HEX</label>
            <label class="check-inline"><input v-model="appendNewline" type="checkbox"> 追加 CRLF</label>
            <button class="primary" :disabled="!connected" @click="doSend()">发送</button>
            <button :disabled="!sendText.trim()" @click="pushShortcut">存为快捷</button>
          </div>
          <div class="shortcuts">
            <span class="muted small">快捷指令</span>
            <button v-for="(item, index) in shortcuts" :key="item" class="chip"
                    :disabled="!connected" @click="doSend(item)">
              {{ item }}
              <span class="chip-x" @click.stop="dropShortcut(index)">×</span>
            </button>
            <span v-if="!shortcuts.length" class="muted small">无</span>
          </div>
        </div>
      </div>
    </div>

    <p v-if="notice" class="notice muted small">{{ notice }}</p>
  </div>
</template>

<style scoped>
.travel-calibration { padding: .45rem .65rem; flex: none; }
.travel-calibration summary { cursor: pointer; }
.travel-calibration fieldset { border: 0; padding: 0; display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
.travel-calibration input { width: 5rem; }
.page {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5625rem;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.25rem 0.5625rem;
  flex: none;
  flex-wrap: wrap;
}
.toolbar button { font-size: 0.9375rem; padding: 0.25rem 0.5rem; }
.seg { display: inline-flex; border: 1px solid var(--line); border-radius: var(--radius-sm); overflow: hidden; }
.seg button { border: none; border-radius: 0; }
.seg button + button { border-left: 1px solid var(--line); }

.mini-input {
  flex: 1;
  min-width: 0;
  padding: 0.1875rem 0.375rem;
  background: var(--plot);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.mini-input:disabled { opacity: 0.55; }

.alert {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  padding: 0.5rem 0.75rem;
  flex: none;
}
.alert.error { border-color: var(--error); }
.alert.error .heading { color: var(--error); }

.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 20rem minmax(0, 1fr);
  gap: 0.5625rem;
}

.side {
  padding: 0.5rem 0.625rem 0.75rem;
  overflow-y: auto;
  min-height: 0;
}
.side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.375rem;
  margin-bottom: 0.375rem;
}
.section { display: block; margin: 0.375rem 0 0.3125rem; }
.divider { height: 1px; background: var(--line); margin: 0.5rem 0 0.1875rem; }

.kv {
  display: grid;
  grid-template-columns: 3.6rem minmax(0, 1fr) 3.6rem minmax(0, 1fr);
  gap: 0.125rem 0.375rem;
  margin: 0;
  font-size: 0.9375rem;
}
.kv dt { color: var(--dim); white-space: nowrap; }
.kv dd { margin: 0; font-weight: bold; min-width: 0; }
/* 接收 / 发送、行率 / 总行数 这些窄项不需要跨列 */
.kv dd.wide { grid-column: span 1; }

.field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.1875rem;
  font-size: 0.9375rem;
}
.field > span { color: var(--dim); white-space: nowrap; }
.field select { flex: 1; min-width: 0; padding: 0.1875rem 0.375rem; }
.field.checkbox { justify-content: flex-start; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0 0.5rem; }

.hint {
  color: var(--dim);
  font-size: 0.875rem;
  margin: 0.25rem 0;
}
.hint.pad { padding: 0.5rem 0.625rem; }

.swatch {
  width: 0.625rem;
  height: 0.625rem;
  flex: none;
  display: inline-block;
  border: 1px solid var(--line);
}

.main {
  display: grid;
  grid-template-rows: auto minmax(9rem, 1fr) auto;
  gap: 0.5625rem;
  min-height: 0;
  min-width: 0;
}

/* 姿态传感器面板 */
.imu-panel { padding: 0.375rem 0.625rem 0.5rem; flex: none; }
.imu-head {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding-bottom: 0.25rem;
}
.imu-body {
  display: grid;
  grid-template-columns: 8.5rem minmax(13rem, 1fr) minmax(15rem, 0.9fr);
  gap: 0.75rem;
  align-items: stretch;
}
.gauge-box {
  height: 8.5rem;
  display: flex;
  align-items: center;
  justify-content: center;
}
.angle-readouts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.5rem; }
.angle-card {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.25rem;
  padding: 0.5rem 0.625rem;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent-2);
  min-width: 0;
}
.angle-card.accent { border-left-color: var(--accent); }
.angle-card.blue { border-left-color: var(--accent-3); }
.angle-label { color: var(--dim); font-size: 0.8125rem; letter-spacing: 0.04em; white-space: nowrap; }
.angle-value {
  font-size: 1.85rem;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--accent-2);
  white-space: nowrap;
}
.angle-card.accent .angle-value { color: var(--accent); }
.angle-card.blue .angle-value { color: var(--accent-3); }
.angle-value i { font-size: 0.9rem; font-style: normal; color: var(--dim); margin-left: 0.125rem; }
.angle-bar { display: block; height: 3px; border-radius: 99px; background: var(--surface-3); overflow: hidden; }
.angle-bar i { display: block; height: 100%; border-radius: 99px; background: currentColor; opacity: 0.65; }

.axis-grid {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 0.375rem;
}
.axis-group {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  padding: 0.4rem 0.5rem;
  border-radius: var(--radius-sm);
  background: var(--plot);
  border: 1px solid var(--line);
  min-width: 0;
}
.axis-title { color: var(--dim); font-size: 0.8125rem; margin-bottom: 0.125rem; }
.axis-title small { color: var(--dim-2); }
.axis-row { display: flex; align-items: center; justify-content: space-between; gap: 0.375rem; font-size: 0.9375rem; }
.axis-row span { color: var(--dim); font-weight: 700; }
.axis-row b { font-variant-numeric: tabular-nums; }
.temp-group { align-items: center; justify-content: center; gap: 0.0625rem; }
.temp-value { font-size: 1.5rem; font-weight: 700; color: var(--warn); font-variant-numeric: tabular-nums; white-space: nowrap; }
.temp-value i { font-size: 0.8rem; font-style: normal; color: var(--dim); margin-left: 0.125rem; }
.axis-group .muted.small { white-space: nowrap; }
.imu-hint { margin-top: 0.375rem; }
.imu-hint .mono { color: var(--accent-3); }

@media (max-width: 1350px) {
  .imu-body { grid-template-columns: 7rem minmax(12rem, 1fr); }
  .axis-grid { grid-column: 1 / -1; grid-template-columns: 1fr 1fr 0.8fr; }
}
@media (max-width: 900px) {
  .imu-body { grid-template-columns: 1fr; }
  .gauge-box { height: 7.5rem; }
  .axis-grid { grid-column: auto; }
}

.chart-wrap { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.chart-head {
  display: flex;
  align-items: center;
  gap: 0.3125rem;
  padding: 0.25rem 0.5rem;
  border-bottom: 1px solid var(--line);
  flex: none;
  flex-wrap: wrap;
}
.chart-head button { font-size: 0.875rem; padding: 0.125rem 0.4375rem; }
.divider-v { width: 1px; height: 1rem; background: var(--line); margin: 0 0.1875rem; }
.chart-box { flex: 1; min-height: 0; }

.readout {
  display: flex;
  align-items: center;
  gap: 0.875rem;
  padding: 0.25rem 0.5rem;
  border-top: 1px solid var(--line);
  flex: none;
  flex-wrap: wrap;
  font-size: 0.9375rem;
}
.readout-item { display: inline-flex; align-items: center; gap: 0.25rem; }

.monitor {
  display: flex;
  flex-direction: column;
  height: 10.5rem;
  min-height: 0;
  overflow: hidden;
}
.monitor-head {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.25rem 0.5rem;
  border-bottom: 1px solid var(--line);
  flex: none;
}
.monitor-head button { font-size: 0.875rem; padding: 0.125rem 0.4375rem; }

.log {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: var(--plot);
  font-size: 0.875rem;
  padding: 0.125rem 0;
}
.log-line { display: flex; gap: 0.5rem; padding: 0 0.5rem; line-height: 1.5; }
.log-line:hover { background: var(--surface-2); }
.log-line.out .log-text { color: var(--accent); }
.log-time { color: var(--dim); flex: none; }
.log-text { white-space: pre-wrap; word-break: break-all; }

.sender {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.375rem 0.5rem;
  border-top: 1px solid var(--line);
  flex: none;
}
.send-input { flex: 1; min-width: 0; padding: 0.25rem 0.4375rem; font-size: 0.9375rem; }
.check-inline {
  display: inline-flex;
  align-items: center;
  gap: 0.1875rem;
  font-size: 0.875rem;
  color: var(--dim);
  white-space: nowrap;
}
.sender button { font-size: 0.9375rem; padding: 0.25rem 0.5rem; }

.shortcuts {
  display: flex;
  align-items: center;
  gap: 0.3125rem;
  padding: 0 0.5rem 0.375rem;
  flex: none;
  flex-wrap: wrap;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.8125rem;
  padding: 0.0625rem 0.375rem;
}
.chip-x { color: var(--dim); padding: 0 0.125rem; }
.chip-x:hover { color: var(--error); }

.notice { flex: none; }

@media (max-width: 1100px) {
  .body { grid-template-columns: 16rem minmax(0, 1fr); }
}
</style>
