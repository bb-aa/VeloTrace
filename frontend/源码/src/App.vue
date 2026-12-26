<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  PAGES, TITLES, meta, refreshStats, restoreSession, totalSamples,
  setExportHook,
} from './store'
import { setRecordHook as setSerialRecordHook } from './serial'
import * as tcp from './tcp'
import {
  captureStatus, flushBeforeClose, recordLiveLine, stopLiveCapture, installExportHook,
} from './vehicle-fs'
import { getPersisted, isPersistenceAvailable, listPersisted, persistCurrent } from './persistence'
import HomeView from './views/HomeView.vue'
import SerialView from './views/SerialView.vue'
import Attitude3DView from './views/Attitude3DView.vue'
import ArchiveView from './views/ArchiveView.vue'
import CompareView from './views/CompareView.vue'
import VideoView from './views/VideoView.vue'
import TrajectoryView from './views/TrajectoryView.vue'
import AnalysisView from './views/AnalysisView.vue'
import SpecialtyView from './views/SpecialtyView.vue'
import ReportsView from './views/ReportsView.vue'
import AssetsView from './views/AssetsView.vue'
import ImportView from './views/ImportView.vue'
import PlaceholderView from './views/PlaceholderView.vue'

const VIEWS = {
  home: HomeView,
  devices: SerialView,
  attitude3d: Attitude3DView,
  vehicles: ArchiveView,
  compare: CompareView,
  video: VideoView,
  trajectory: TrajectoryView,
  analysis: AnalysisView,
  specialty: SpecialtyView,
  reports: ReportsView,
  assets: AssetsView,
  import: ImportView,
}

const THEME_LABELS = { light: '日间', dark: '竞技', system: '跟随' }

const CONTEXT_FIELDS = [
  { key: 'company', label: '企业', stretch: 2 },
  { key: 'project', label: '测试项目', stretch: 2 },
  { key: 'vehicle', label: '车辆', stretch: 1 },
  { key: 'configuration', label: '配置', stretch: 1 },
  { key: 'session', label: '会话编号', stretch: 1 },
]

// 支持 ?theme=dark 直接进暗色，方便投屏演示和截图
const themeMode = ref(
  new URLSearchParams(window.location.search).get('theme')
  || localStorage.getItem('eesix.theme')
  || 'dark',
)
const systemDark = ref(window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true)
const sampleCount = ref(0)
const clock = ref(0)
let unbindBeforeClose = null
const diagnostic = computed(() => {
  const serial = meta.serial
  const age = serial.lastSampleAt ? Math.max(0, clock.value - serial.lastSampleAt) / 1000 : null
  const byteAge = serial.lastByteAt ? (clock.value - serial.lastByteAt) / 1000 : Infinity
  const waiting = (clock.value - serial.startedAt) / 1000 < 2
  let state = '未连接'
  if (serial.status === 'retrying') state = '重连中'
  else if (serial.status === 'listening') state = '监听中'
  else if (serial.status === 'connecting') state = '连接中'
  else if (serial.status === 'error') state = '连接异常'
  else if (serial.status === 'connected') {
    if (age !== null && age < 2) state = '数据更新中'
    else if (waiting) state = '等待首帧'
    else state = byteAge < 2 ? '收到字节，暂无有效样本' : '连接仍在，已停流'
  }
  return { state, age }
})

// 会话自动保存与恢复
const recoverable = ref(null)
const autoSaveOn = ref(isPersistenceAvailable())
const saveNotice = ref('')
let autoSaveTimer = null
let lastAutoSaveAt = 0

const currentView = computed(() => VIEWS[meta.page] || PlaceholderView)
const pageTitle = computed(() => TITLES[meta.page] || meta.page)
const effectiveTheme = computed(() => (
  themeMode.value === 'system' ? (systemDark.value ? 'dark' : 'light') : themeMode.value
))

const live = computed(() => meta.serial.status === 'connected')
const qualityBadge = computed(() => {
  if (meta.source === 'serial') {
    return live.value
      ? { cls: 'origin', text: '实采' }
      : { cls: '', text: '待采集' }
  }
  return { cls: 'origin', text: '模拟' }
})
const dotClass = computed(() => {
  if (meta.serial.status === 'connected') return 'dot-live'
  if (meta.serial.status === 'connecting') return 'dot-live busy'
  if (meta.serial.status === 'error') return 'dot-live error'
  return 'dot-live idle'
})

function applyFontScale() {
  const scale = Math.min(1.6, Math.max(1, window.innerWidth / 1280))
  document.documentElement.style.setProperty('--fs', scale.toFixed(3))
}

function cycleTheme() {
  const order = ['dark', 'light', 'system']
  themeMode.value = order[(order.indexOf(themeMode.value) + 1) % order.length]
  localStorage.setItem('eesix.theme', themeMode.value)
}

function go(key) {
  meta.page = key
  if (window.location.hash.replace(/^#\/?/, '') !== key) {
    window.history.replaceState(null, '', `#${key}`)
  }
}

let statsTimer = null
let media = null

async function checkRecoverable() {
  if (!isPersistenceAvailable()) return
  try {
    const records = await listPersisted()
    // 只提示最近 24 小时内、自动保存的会话
    const recent = records.find((r) => r.auto && Date.now() - new Date(r.savedAt.replace(' ', 'T')).getTime() < 86400000)
    if (recent) recoverable.value = recent
  } catch { /* 忽略损坏的存档 */ }
}

async function restoreAndDismiss(record) {
  if (!record) return
  try {
    const full = await getPersisted(record.id)
    if (full) {
      restoreSession(full)
      saveNotice.value = `已恢复会话「${full.name}」`
    }
  } catch {
    saveNotice.value = '恢复失败，存档可能已损坏'
  }
  recoverable.value = null
}

async function doAutoSave() {
  if (!autoSaveOn.value || meta.source !== 'serial') return
  if (totalSamples() < 10 || Date.now() - lastAutoSaveAt < 30000) return
  try {
    const saved = await persistCurrent({ auto: true })
    if (saved) lastAutoSaveAt = Date.now()
  } catch { /* 磁盘满等情况静默跳过，不影响采集 */ }
}

watch(effectiveTheme, (value) => {
  document.documentElement.dataset.theme = value
  meta.effectiveTheme = value
}, { immediate: true })

// 采集断开时把剩余报文刷入车辆文件夹
watch(() => meta.serial.status, (status, previous) => {
  // TCP 错误后可能立即转入自动重连，保留同一个采集文件。
  if (status === 'idle' && ['connected', 'retrying', 'listening', 'error'].includes(previous)) stopLiveCapture()
  if (status === 'error' && meta.serial.transport === 'serial') stopLiveCapture()
})

onMounted(() => {
  // 全局建立 TCP/IPC 订阅：设备数据流不随页面切换而中断，
  // 这样在三维姿态等页面也能持续收到实时姿态。
  tcp.bind()
  // 重启软件后自动重连上次设备（带重试，等硬件旧连接释放）

  // 车辆文件夹：注册实时落盘 / 导出归档钩子（串口与 TCP 共用同一行钩子）
  setSerialRecordHook(recordLiveLine)
  installExportHook(setExportHook)
  unbindBeforeClose = window.vehicleFs?.onBeforeClose?.(flushBeforeClose)
  tcp.autoReconnect().catch(() => {})

  applyFontScale()
  window.addEventListener('resize', applyFontScale)
  statsTimer = setInterval(() => {
    refreshStats()
    sampleCount.value = totalSamples()
    clock.value = performance.now()
  }, 250)
  media = window.matchMedia?.('(prefers-color-scheme: dark)')
  media?.addEventListener?.('change', (event) => { systemDark.value = event.matches })
  checkRecoverable()
  autoSaveTimer = setInterval(doAutoSave, 10000)
})

onBeforeUnmount(() => {
  unbindBeforeClose?.()
  stopLiveCapture()
  window.removeEventListener('resize', applyFontScale)
  if (statsTimer) clearInterval(statsTimer)
  if (autoSaveTimer) clearInterval(autoSaveTimer)
  media?.removeEventListener?.('change', () => {})
})
</script>

<template>
  <div class="shell">
    <header class="app-header">
      <div class="brand">
        <span class="brand-mark" />
        <div class="brand-text">
          <span class="app-name">车辆测试与工程分析</span>
        </div>
      </div>

      <span class="spacer" />

      <div class="header-controls">
        <span class="live-pill" :class="{ on: live }">
          <i :class="dotClass" />
          <span>{{ live ? '实时' : '待机' }}</span>
        </span>
        <span class="badge" :class="qualityBadge.cls">{{ qualityBadge.text }}</span>
        <button
          class="theme-btn"
          :title="`外观：${THEME_LABELS[themeMode]}（点击切换）`"
          @click="cycleTheme"
        >{{ THEME_LABELS[themeMode] }}</button>
      </div>
    </header>

    <div v-if="recoverable || saveNotice" class="restore-bar panel">
      <template v-if="recoverable">
        <span class="badge warning">发现存档</span>
        <span>上次自动保存的会话「{{ recoverable.name }}」· {{ recoverable.channels.length }} 通道</span>
        <span class="spacer" />
        <button class="primary" @click="restoreAndDismiss(recoverable)">恢复会话</button>
        <button @click="recoverable = null">忽略</button>
      </template>
      <template v-else>
        <span>{{ saveNotice }}</span>
        <span class="spacer" />
        <button @click="saveNotice = ''">知道了</button>
      </template>
    </div>

    <div class="body">
      <nav class="rail">
        <span class="rail-label tag">导航</span>
        <button
          v-for="page in PAGES"
          :key="page.key"
          class="rail-btn"
          :class="{ checked: meta.page === page.key }"
          :title="page.label"
          @click="go(page.key)"
        >{{ page.label }}</button>
      </nav>

      <main class="workspace">
        <h1 class="page-title">{{ pageTitle }}</h1>

        <section class="context panel cut">
          <div
            v-for="field in CONTEXT_FIELDS"
            :key="field.key"
            class="ctx-field"
            :style="{ flexGrow: field.stretch }"
          >
            <span class="ctx-label">{{ field.label }}</span>
            <span class="ctx-value ellipsis" :title="meta.fields[field.key] || '—'">
              {{ meta.fields[field.key] || '—' }}
            </span>
          </div>
          <div class="ctx-field" style="flex-grow: 1">
            <span class="ctx-label">校验状态</span>
            <span class="ctx-value">
              <span class="badge" :class="qualityBadge.cls">{{ qualityBadge.text }}</span>
            </span>
          </div>
        </section>

        <div class="page-body">
          <component :is="currentView" :page="meta.page" @navigate="go" />
        </div>
      </main>
    </div>

    <footer class="app-footer">
      <span class="foot-mark" />
      <span>离线资料库</span>
      <span class="sep">/</span>
      <span>当前会话 {{ meta.fields.session || '等待选择' }}</span>
      <span class="sep">/</span>
      <span>{{ meta.channels.length }} 通道 · {{ sampleCount.toLocaleString() }} 样本</span>
      <span class="spacer" />
      <span class="mono" :title="meta.serial.error || meta.serial.portLabel">
        {{ diagnostic.state }}
        <template v-if="live"> · {{ meta.serial.rate.toFixed(1) }} Hz</template>
        <template v-if="diagnostic.age !== null"> · 末样 {{ diagnostic.age.toFixed(1) }} s 前</template>
        <template v-if="meta.serial.bytesIn"> · ↓ {{ (meta.serial.bytesIn / 1024).toFixed(1) }} KB</template>
        <template v-if="meta.serial.transport === 'tcp' && (meta.serial.frames || meta.serial.crcFail)">
          · 有效帧 {{ meta.serial.frames }} · CRC 失败 {{ meta.serial.crcFail }}
        </template>
      </span>
      <span v-if="captureStatus.error" class="badge error" :title="captureStatus.error">落盘失败，重试中</span>
      <span v-else-if="captureStatus.active" class="badge" :title="captureStatus.path">
        原始落盘 {{ captureStatus.written.toLocaleString() }} 行
      </span>
    </footer>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: transparent;
}

/* ---------------- 顶栏 ---------------- */
.app-header {
  position: relative;
  display: flex;
  align-items: center;
  gap: 1rem;
  height: 4.25rem;
  padding: 0 1.375rem 0 1.125rem;
  background: linear-gradient(180deg, var(--surface), var(--bg));
  border-bottom: 1px solid var(--line);
  flex: none;
}
/* 顶栏底部的荧光速度线 */
.app-header::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  background: linear-gradient(90deg, var(--accent) 0%, var(--accent-3) 18%, transparent 42%);
  opacity: 0.85;
}

.brand { display: flex; align-items: center; gap: 0.75rem; }
.brand-mark {
  width: 2.1rem;
  height: 2.1rem;
  flex: none;
  background: linear-gradient(135deg, var(--accent) 0%, var(--accent-3) 100%);
  clip-path: polygon(0 0, 100% 0, 74% 100%, 0 100%);
  box-shadow: 0 0 24px rgba(204, 255, 0, 0.35);
}
.brand-text { display: flex; flex-direction: column; gap: 0.05rem; }
.app-name {
  font-size: 1.6rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.01em;
}
.brand-sub {
  font-size: 0.6875rem;
  letter-spacing: 0.22em;
  color: var(--dim-2);
  font-weight: 600;
}

.header-controls { display: flex; align-items: center; gap: 0.5rem; }

.live-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.2rem 0.65rem;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-pill);
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--dim);
}
.live-pill.on {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(204, 255, 0, 0.08);
}

.theme-btn { font-size: 0.875rem; padding: 0.25rem 0.7rem; }

.restore-bar {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.375rem 0.75rem;
  flex: none;
  font-size: 0.9375rem;
  border-color: var(--warn);
}
.restore-bar button { font-size: 0.875rem; padding: 0.2rem 0.55rem; }

/* ---------------- 主体 ---------------- */
.body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.rail {
  width: 6.75rem;
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  padding: 0.75rem 0.5rem 0.5rem;
  background: linear-gradient(180deg, var(--surface), var(--bg) 60%);
  border-right: 1px solid var(--line);
  overflow-y: auto;
}
.rail-label {
  padding: 0 0.25rem 0.4rem;
  text-align: center;
}

.workspace {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 1rem 1.375rem 0.875rem 1.25rem;
  min-height: 0;
}

/* ---------------- 上下文数据条 ---------------- */
.context {
  display: flex;
  align-items: stretch;
  gap: 0;
  padding: 0.5rem 0.25rem;
  flex: none;
  overflow: hidden;
}
.ctx-field {
  min-width: 0;
  flex-basis: 0;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  padding: 0 1rem;
  justify-content: center;
}
.ctx-field + .ctx-field { border-left: 1px solid var(--line); }
.ctx-label {
  font-size: 0.6875rem;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--dim-2);
  font-weight: 600;
}
.ctx-value {
  font-size: 1.05rem;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.context .badge {
  padding: 0.05rem 0.55rem;
  font-size: 0.75rem;
  letter-spacing: 0.08em;
}

.page-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* ---------------- 页脚 ---------------- */
.app-footer {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  min-height: 1.85rem;
  padding: 0.25rem 1.125rem;
  background: var(--surface);
  border-top: 1px solid var(--line);
  color: var(--dim);
  font-size: 0.8125rem;
  letter-spacing: 0.03em;
  flex: none;
}
.foot-mark {
  width: 0.3rem;
  height: 0.9rem;
  border-radius: 999px;
  background: var(--accent);
  box-shadow: 0 0 10px var(--accent);
  flex: none;
}
.sep { color: var(--dim-2); opacity: 0.6; }

@media (max-width: 1000px) {
  .app-name { font-size: 1.25rem; }
  .brand-sub { display: none; }
  .rail { width: 4.75rem; }
}
</style>
