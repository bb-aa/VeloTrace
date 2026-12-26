<script setup>
/** 视频回放：导入本地视频，提供播放控制、时间轴标记与曲线会话时长对齐。 */
import { computed, onBeforeUnmount, ref } from 'vue'
import { buffers, meta, sessionDuration, tick } from '../store'
import { valueAt, formatNumber } from '../dsp'

const video = ref(null)
const videoUrl = ref('')
const fileName = ref('')
const currentTime = ref(0)
const duration = ref(0)
const paused = ref(true)
const speed = ref(1)
const markers = ref([])
const notice = ref('')
const dragging = ref(false)

const sessionLen = computed(() => sessionDuration())
const progress = computed(() => (duration.value > 0 ? (currentTime.value / duration.value) * 100 : 0))

/** 当前视频时刻对应的各通道采样值——把视频时间轴绑到曲线数据上 */
const channelReadout = computed(() => {
  tick.value
  return meta.channels.map((channel) => {
    const buffer = buffers.get(channel.id)
    return {
      channel,
      value: buffer ? valueAt(buffer, currentTime.value) : NaN,
    }
  })
})

function fmtTime(sec) {
  if (!Number.isFinite(sec)) return '00:00.0'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  const d = Math.floor((sec % 1) * 10)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${d}`
}

function onFile(event) {
  const file = event.target.files?.[0]
  if (!file) return
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  videoUrl.value = URL.createObjectURL(file)
  fileName.value = file.name
  currentTime.value = 0
  duration.value = 0
  notice.value = `已载入 ${file.name}`
}

function onLoaded() {
  if (!video.value) return
  duration.value = video.value.duration || 0
  video.value.playbackRate = speed.value
}

function onTimeUpdate() {
  if (video.value) currentTime.value = video.value.currentTime
}

function togglePlay() {
  if (!video.value) return
  if (video.value.paused) {
    video.value.play().catch(() => { notice.value = '浏览器阻止了播放，请再次点击' })
  } else {
    video.value.pause()
  }
}

function seek(t) {
  if (!video.value || !duration.value) return
  const clamped = Math.max(0, Math.min(duration.value, t))
  video.value.currentTime = clamped
  currentTime.value = clamped
}

function onSeekClick(event) {
  const rect = event.currentTarget.getBoundingClientRect()
  seek(((event.clientX - rect.left) / rect.width) * duration.value)
}

function step(delta) { seek(currentTime.value + delta) }

function changeSpeed() {
  const options = [0.25, 0.5, 1, 1.5, 2]
  speed.value = options[(options.indexOf(speed.value) + 1) % options.length]
  if (video.value) video.value.playbackRate = speed.value
}

function addMarker() {
  markers.value = [...markers.value, { time: currentTime.value, label: `标记 ${markers.value.length + 1}` }]
    .sort((a, b) => a.time - b.time)
  notice.value = `已在 ${fmtTime(currentTime.value)} 添加标记`
}

function removeMarker(index) {
  markers.value = markers.value.filter((_, i) => i !== index)
}

function clearVideo() {
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  videoUrl.value = ''
  fileName.value = ''
  currentTime.value = 0
  duration.value = 0
  markers.value = []
  notice.value = '已移除视频'
}

onBeforeUnmount(() => {
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
})
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">视频回放</span>
      <span class="badge neutral">{{ fileName || '未载入视频' }}</span>
      <span class="spacer" />
      <label class="file-btn">
        导入视频
        <input type="file" accept="video/*" @change="onFile">
      </label>
      <button :disabled="!videoUrl" @click="clearVideo">移除</button>
    </div>

    <div class="body">
      <div class="player panel">
        <div class="screen">
          <video
            v-if="videoUrl"
            ref="video"
            :src="videoUrl"
            @loadedmetadata="onLoaded"
            @timeupdate="onTimeUpdate"
            @play="paused = false"
            @pause="paused = true"
            @ended="paused = true"
            @click="togglePlay"
          />
          <div v-else class="placeholder">
            <div class="play-icon">▶</div>
            <p>点击右上角「导入视频」载入本地文件</p>
            <p class="muted small">支持浏览器可播放的格式（MP4 / WebM / OGG）</p>
          </div>
        </div>

        <div class="controls">
          <button :disabled="!videoUrl" class="primary" @click="togglePlay">{{ paused ? '播放' : '暂停' }}</button>
          <button :disabled="!videoUrl" @click="step(-1)">−1s</button>
          <button :disabled="!videoUrl" @click="step(1)">+1s</button>
          <button :disabled="!videoUrl" @click="changeSpeed">{{ speed }}×</button>
          <span class="time mono">{{ fmtTime(currentTime) }} / {{ fmtTime(duration) }}</span>
          <span class="spacer" />
          <button :disabled="!videoUrl" @click="addMarker">添加标记</button>
        </div>

        <div class="timeline" :class="{ disabled: !videoUrl }" @click="onSeekClick">
          <div class="track">
            <div class="fill" :style="{ width: `${progress}%` }" />
            <div v-if="sessionLen > 0 && duration > 0" class="session-end"
                 :style="{ left: `${Math.min(100, (sessionLen / duration) * 100)}%` }"
                 :title="`曲线会话结束 ${sessionLen.toFixed(1)}s`" />
            <div v-for="(m, i) in markers" :key="i" class="marker"
                 :style="{ left: `${(m.time / (duration || 1)) * 100}%` }" :title="m.label" />
          </div>
          <div class="ticks">
            <span>0s</span>
            <span>{{ (duration / 2).toFixed(1) }}s</span>
            <span>{{ duration.toFixed(1) }}s</span>
          </div>
        </div>
      </div>

      <aside class="side panel">
        <div class="side-head">
          <span class="heading">时间标记</span>
          <span class="muted small">{{ markers.length }} 个</span>
        </div>
        <div class="marker-list">
          <div v-for="(m, i) in markers" :key="i" class="marker-item">
            <span class="mono time">{{ fmtTime(m.time) }}</span>
            <span class="ellipsis">{{ m.label }}</span>
            <button class="mini" @click="seek(m.time)">跳转</button>
            <button class="mini danger" @click="removeMarker(i)">×</button>
          </div>
          <p v-if="!markers.length" class="hint">播放到关键位置点「添加标记」。</p>
        </div>

        <div class="divider" />
        <div class="side-head">
          <span class="heading">当前时刻读数</span>
          <span class="badge" :class="videoUrl ? 'good' : 'neutral'">{{ fmtTime(currentTime) }}</span>
        </div>
        <div class="readout-list">
          <div v-for="item in channelReadout" :key="item.channel.id" class="readout-row">
            <i class="swatch" :style="{ background: `var(${item.channel.color})` }" />
            <span class="ellipsis">{{ item.channel.name }}</span>
            <b class="mono">{{ formatNumber(item.value, 2) }} <small>{{ item.channel.unit }}</small></b>
          </div>
          <p v-if="!channelReadout.length" class="hint small">载入含数据的会话后，这里显示视频对应时刻的采样值。</p>
        </div>

        <div class="divider" />
        <span class="heading section">会话对齐</span>
        <dl class="kv">
          <dt>曲线时长</dt><dd class="mono">{{ sessionLen.toFixed(1) }} s</dd>
          <dt>视频时长</dt><dd class="mono">{{ duration.toFixed(1) }} s</dd>
          <dt>当前时刻</dt><dd class="mono">{{ currentTime.toFixed(1) }} s</dd>
          <dt>数据通道</dt><dd class="mono">{{ meta.channels.length }}</dd>
        </dl>
        <p class="hint small">
          黄色竖线标记曲线会话结束位置，便于对齐视频与采集数据。视频完全在浏览器本地处理，不会上传。
        </p>
        <p v-if="notice" class="hint">{{ notice }}</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.page { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 0.5625rem; }
.toolbar { display: flex; align-items: center; gap: 0.375rem; padding: 0.25rem 0.5625rem; flex: none; flex-wrap: wrap; }
.file-btn {
  display: inline-flex; align-items: center; gap: 0.25rem; cursor: pointer;
  font-size: 0.9375rem; padding: 0.25rem 0.6rem; border-radius: var(--radius-pill);
  background: var(--accent); color: var(--accent-ink); font-weight: 700;
}
.file-btn input { display: none; }
.body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 18rem; gap: 0.5625rem; }
.player { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.screen { flex: 1; min-height: 0; background: var(--plot); display: flex; align-items: center; justify-content: center; }
.screen video { max-width: 100%; max-height: 100%; cursor: pointer; }
.placeholder { text-align: center; color: var(--dim); }
.play-icon {
  width: 4rem; height: 4rem; line-height: 4rem; margin: 0 auto 0.75rem;
  border-radius: 50%; border: 2px solid var(--accent); color: var(--accent);
  font-size: 1.5rem; box-shadow: 0 0 24px rgba(204, 255, 0, 0.2);
}
.controls { display: flex; align-items: center; gap: 0.375rem; padding: 0.375rem 0.5rem; border-top: 1px solid var(--line); flex: none; }
.controls button { font-size: 0.875rem; padding: 0.25rem 0.5rem; }
.time { font-size: 0.9375rem; color: var(--dim); }
.timeline { padding: 0.375rem 0.625rem 0.5rem; cursor: pointer; flex: none; }
.timeline.disabled { opacity: 0.4; pointer-events: none; }
.track { position: relative; height: 6px; border-radius: 99px; background: var(--surface-3); }
.fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 99px; background: var(--accent); box-shadow: 0 0 10px var(--accent); }
.session-end { position: absolute; top: -4px; width: 2px; height: 14px; background: var(--warn); }
.marker { position: absolute; top: -3px; width: 2px; height: 12px; background: var(--accent-3); }
.ticks { display: flex; justify-content: space-between; margin-top: 0.25rem; color: var(--dim-2); font-size: 0.75rem; }
.side { padding: 0.5rem 0.625rem; overflow-y: auto; min-height: 0; }
.side-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 0.375rem; }
.readout-list { display: flex; flex-direction: column; gap: 0.1875rem; }
.readout-row { display: flex; align-items: center; gap: 0.375rem; font-size: 0.875rem; padding: 0.2rem 0.35rem; background: var(--surface-2); border-radius: var(--radius-sm); }
.readout-row .ellipsis { flex: 1; min-width: 0; }
.readout-row b { font-variant-numeric: tabular-nums; white-space: nowrap; }
.readout-row b small { color: var(--dim); font-weight: 400; }
.swatch { width: 0.5rem; height: 0.5rem; flex: none; border-radius: 2px; }
.marker-list { display: flex; flex-direction: column; gap: 0.25rem; }
.marker-item { display: flex; align-items: center; gap: 0.375rem; font-size: 0.875rem; padding: 0.25rem 0.375rem; background: var(--surface-2); border-radius: var(--radius-sm); }
.marker-item .time { color: var(--accent-3); flex: none; }
.marker-item .ellipsis { flex: 1; min-width: 0; }
.mini { font-size: 0.75rem; padding: 0.1rem 0.35rem; }
.mini.danger { color: var(--error); }
.divider { height: 1px; background: var(--line); margin: 0.625rem 0; }
.section { display: block; margin-bottom: 0.375rem; }
.kv { display: grid; grid-template-columns: 5.5rem 1fr; gap: 0.1875rem 0.375rem; margin: 0; font-size: 0.875rem; }
.kv dt { color: var(--dim); }
.kv dd { margin: 0; font-weight: 600; }
.hint { color: var(--dim); font-size: 0.8125rem; margin: 0.5rem 0 0; }
.hint.small { font-size: 0.75rem; }
@media (max-width: 1000px) { .body { grid-template-columns: 1fr; } }
</style>
