<script setup>
import { computed, ref, watch } from 'vue'
import { buffers, meta, tick } from '../store'
import { channelLabel } from '../labels'
import { spectrum, statsOf, findGaps } from '../dsp'
import SpectrumChart from '../components/SpectrumChart.vue'

const selectedId = ref('')
const notice = ref('')
const rangeMode = ref('auto')
const fftSize = ref(2048)
const startTime = ref('')
const endTime = ref('')
const snapshot = ref(null)
const quality = ref('')
const extent = computed(() => {
  tick.value
  const times = buffers.get(selectedId.value)?.time
  return times?.length ? [times[0], times[times.length - 1]] : null
})
watch([selectedId, startTime, endTime, fftSize], () => {
  snapshot.value = null
  quality.value = ''
  notice.value = ''
})

function analyze() {
  snapshot.value = null
  notice.value = ''
  quality.value = ''
  const buffer = buffers.get(selectedId.value)
  if (!buffer?.time.length) return
  const start = startTime.value === '' ? -Infinity : Number(startTime.value)
  const end = endTime.value === '' ? Infinity : Number(endTime.value)
  if (Number.isNaN(start) || Number.isNaN(end) || start > end) {
    quality.value = '请填写有效的起止时间。'
    return
  }
  let right = buffer.time.length
  while (right > 0 && buffer.time[right - 1] > end) right--
  let left = right
  while (left > 0 && right - left < fftSize.value && buffer.time[left - 1] >= start) left--
  const time = buffer.time.slice(left, right)
  const values = buffer.values.slice(left, right)
  if (values.length < 32) {
    quality.value = '所选片段不足 32 个采样点，请扩大时间范围。'
    return
  }
  if (values.some(value => !Number.isFinite(value)) || time.some((t, i) => !Number.isFinite(t) || (i > 0 && t <= time[i - 1])) || findGaps(time, values, { maxRatio: 2 }).length) {
    quality.value = '片段存在缺测、时间重复或较大采样间隔。请改选连续片段后再分析。'
    return
  }
  snapshot.value = { time, values }
}

const channels = computed(() => {
  tick.value
  return meta.channels.map((channel) => ({ id: channel.id, name: channelLabel(channel.name), unit: channel.unit }))
})

watch(channels, (list) => {
  if (!list.find((c) => c.id === selectedId.value)) {
    selectedId.value = list[0]?.id || ''
  }
}, { immediate: true })

const current = computed(() => meta.channels.find((c) => c.id === selectedId.value))

const data = computed(() => {
  const size = fftSize.value
  const buffer = snapshot.value
  if (!buffer?.time.length) {
    return { freqs: null, mags: null, peaks: [], rate: 0, stat: null }
  }
  const result = spectrum(buffer, { size })
  const rate = result.sampleRate
  const stat = statsOf(buffer.values)

  // Top5 峰值：在幅值谱上做非极大值抑制
  const peaks = []
  const { mags, freqs } = result
  const maxMag = mags.reduce((m, v) => Math.max(m, v), 0)
  for (let k = 1; k < mags.length - 1; k++) {
    if (mags[k] < mags[k - 1] || mags[k] < mags[k + 1]) continue
    if (maxMag <= 0 || mags[k] < maxMag * 0.06) continue
    peaks.push({ freq: freqs[k], mag: mags[k] })
  }
  peaks.sort((a, b) => b.mag - a.mag)
  const top = peaks.slice(0, 5)
  // 去掉主峰附近的重复点
  const filtered = []
  for (const peak of top) {
    if (filtered.some((item) => Math.abs(item.freq - peak.freq) < Math.max(0.05, (freqs[1] || 0) * 2))) continue
    filtered.push(peak)
  }

  return {
    freqs: result.freqs,
    mags: result.mags,
    peaks: filtered.slice(0, 5),
    rate,
    stat,
    nyquist: rate / 2,
  }
})

const peakFreq = computed(() => data.value.peaks[0]?.freq || 0)

/** 显示频率上限：自适应时取主频的 8 倍，保证低频工况下主峰不贴边 */
const displayMax = computed(() => {
  const nyquist = data.value.nyquist || 0
  if (!nyquist) return 0
  if (rangeMode.value === 'full') return nyquist
  if (rangeMode.value !== 'auto') return Math.min(nyquist, Number(rangeMode.value))
  const base = Math.max(1, peakFreq.value * 8)
  return Math.min(nyquist, base)
})

function exportSpectrum() {
  const { freqs, mags } = data.value
  if (!freqs?.length) { notice.value = '没有可导出的频谱'; return }
  const lines = ['freq_hz,magnitude']
  for (let i = 1; i < freqs.length; i++) lines.push(`${freqs[i].toFixed(4)},${mags[i].toFixed(6)}`)
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `车辆测试-${current.value?.name || '频谱'}-fft.csv`
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
  notice.value = `已导出 ${freqs.length - 1} 个频点`
}
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">分析这段振动</span>
      <span class="spacer" />
      <span class="muted small">选择通道</span>
      <select v-model="selectedId">
        <option v-for="item in channels" :key="item.id" :value="item.id">
          {{ item.name }}{{ item.unit ? `（${item.unit}）` : '' }}
        </option>
      </select>
      <span class="muted small">频段</span>
      <select v-model="rangeMode">
        <option value="auto">自适应</option>
        <option value="full">全频段</option>
        <option value="5">0–5 Hz</option>
        <option value="20">0–20 Hz</option>
        <option value="100">0–100 Hz</option>
      </select>
      <span class="muted small">最多取样</span>
      <select v-model.number="fftSize">
        <option :value="1024">1024 点</option>
        <option :value="2048">2048 点</option>
        <option :value="4096">4096 点</option>
        <option :value="8192">8192 点</option>
      </select>
      <button :disabled="!data.freqs?.length" @click="exportSpectrum">导出频谱 CSV</button>
    </div>

    <div class="toolbar panel">
      <label>起点 <input v-model="startTime" type="number" step="any" placeholder="自动" /></label>
      <label>终点 <input v-model="endTime" type="number" step="any" placeholder="最新" /></label>
      <span class="muted small">{{ extent ? `可选范围 ${extent[0].toFixed(2)}–${extent[1].toFixed(2)} 秒` : "等待通道数据" }}</span>
      <button class="primary" :disabled="!extent" @click="analyze">分析片段</button>
      <span class="muted small">起止时间可留空，分析结果固定，便于查看和导出。</span>
    </div>
    <div class="body">
      <div class="chart panel">
        <SpectrumChart
          v-if="data.freqs?.length"
          :freqs="data.freqs"
          :mags="data.mags"
          :peak="peakFreq"
          :unit="current?.unit || ''"
          :f-max="displayMax"
          :theme-key="meta.effectiveTheme"
        />
        <p v-else class="empty">{{ quality || "选好通道和时间后，点击「分析片段」。" }}</p>
      </div>

      <aside class="side panel">
        <span class="heading">主要振动频率</span>
        <strong class="main-frequency">{{ peakFreq ? peakFreq.toFixed(2) + " Hz" : "—" }}</strong>
        <p class="hint" v-if="peakFreq">这段数据里，最明显的振动约每秒重复 {{ peakFreq.toFixed(1) }} 次。</p>
        <dl class="kv">
          <dt>通道</dt><dd class="ellipsis">{{ current ? channelLabel(current.name) : '—' }}</dd>
          <dt>采样率</dt><dd>{{ data.rate ? `${data.rate.toFixed(1)} Hz` : '—' }}</dd>
          <dt>频率上限</dt><dd>{{ data.nyquist ? `${data.nyquist.toFixed(1)} Hz` : '—' }}</dd>
          <dt>点数</dt><dd>{{ data.stat?.count ?? 0 }}</dd>
          <dt>分析片段</dt><dd>{{ snapshot ? `${snapshot.time[0].toFixed(2)}–${snapshot.time.at(-1).toFixed(2)} 秒` : "—" }}</dd>
        </dl>

        <div class="divider" />
        <span class="heading">其他明显频率与幅值</span>
        <table class="grid">
          <thead><tr><th>#</th><th>频率</th><th>幅值</th></tr></thead>
          <tbody>
            <tr v-for="(peak, index) in data.peaks" :key="peak.freq">
              <td>{{ index + 1 }}</td>
              <td class="mono">{{ peak.freq.toFixed(2) }} Hz</td>
              <td class="mono">{{ peak.mag.toFixed(3) }}</td>
            </tr>
            <tr v-if="!data.peaks.length">
              <td colspan="3" class="muted small">{{ snapshot ? "该片段未找到明显频率。" : "等待分析。" }}</td>
            </tr>
          </tbody>
        </table>
        <p class="hint">
          使用所选范围末尾的连续采样点。振动来源需结合车速、路况和安装位置判断。
        </p>
        <p v-if="notice" class="muted small">{{ notice }}</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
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
.toolbar input { width: 6.5rem; }
.empty { padding: 1.2rem; color: var(--dim); }
.main-frequency { font-size: 1.7rem; }
.toolbar select { font-size: 0.9375rem; padding: 0.1875rem 0.375rem; min-width: 9rem; }

.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 20rem;
  gap: 0.5625rem;
}
.chart { min-height: 0; overflow: hidden; }

.side {
  padding: 0.5rem 0.625rem 0.75rem;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  min-height: 0;
}
.kv {
  display: grid;
  grid-template-columns: 4.5rem minmax(0, 1fr);
  gap: 0.1875rem 0.5rem;
  margin: 0;
  font-size: 0.9375rem;
}
.kv dt { color: var(--dim); }
.kv dd { margin: 0; font-weight: bold; }
.divider { height: 1px; background: var(--line); margin: 0.375rem 0; }
.hint { color: var(--dim); font-size: 0.875rem; }

@media (max-width: 1000px) {
  .body { grid-template-columns: minmax(0, 1fr); grid-template-rows: 1fr auto; }
}
</style>
