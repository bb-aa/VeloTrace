<script setup>
import { computed, onMounted, ref } from 'vue'
import { buffers, clearChannels, downloadBlob, exportCsv, meta, restoreSession, sessionDuration, tick, timestampTag } from '../store'
import { listSessions, clearSessions } from '../registry'
import { saveSnapshot, listSnapshots } from '../archive'
import { getPersisted, persistCurrent, storageStats } from '../persistence'
import { dominantFrequency, findGaps, sampleRateOf, statsOf } from '../dsp'
import { assessSession } from '../quality'

const notice = ref('')

const rows = computed(() => {
  tick.value
  return meta.channels.map((channel) => {
    const buffer = buffers.get(channel.id)
    const values = buffer?.values ?? []
    const time = buffer?.time ?? []
    const stat = statsOf(values)
    const digits = precisionFor(stat.max - stat.min)
    return {
      id: channel.id,
      name: channel.name,
      unit: channel.unit || '—',
      color: channel.color,
      digits,
      count: time.length,
      rate: sampleRateOf(time),
      min: stat.min,
      max: stat.max,
      mean: stat.mean,
      std: stat.std,
      peak: stat.max - stat.min,
      freq: time.length > 32 ? dominantFrequency(buffer) : 0,
      gaps: time.length ? findGaps(time, values).length : 0,
    }
  })
})

const registry = computed(() => {
  tick.value
  return listSessions()
})

const totals = computed(() => {
  tick.value
  const samples = rows.value.reduce((sum, row) => sum + row.count, 0)
  return { samples, duration: sessionDuration() }
})

/** 精度按该通道的量程决定：GPS 这类小变化量程需要更多小数位才能看出差异 */
function precisionFor(span) {
  if (!Number.isFinite(span) || span <= 0) return 3
  const digits = Math.ceil(-Math.log10(span / 1000))
  return Math.min(7, Math.max(2, digits))
}

function fmt(value, digits = 3) {
  if (!Number.isFinite(value)) return '—'
  return Math.abs(value) < 0.001 && value !== 0 ? value.toExponential(2) : value.toFixed(digits)
}

function doExportCsv() {
  const count = exportCsv()
  notice.value = count ? `已导出 ${count} 行` : '当前没有可导出的采样'
}

function doExportJson() {
  const payload = {
    session: meta.fields,
    source: meta.source,
    exportedAt: new Date().toISOString(),
    channels: rows.value,
  }
  downloadBlob(JSON.stringify(payload, null, 2),
    `车辆测试-资产-${meta.fields.session || '会话'}-${timestampTag()}.json`, 'application/json;charset=utf-8')
  notice.value = '已导出通道资产 JSON'
}

function doClear() {
  clearChannels()
  notice.value = '已清空当前会话'
}

function doClearRegistry() {
  clearSessions()
  notice.value = '已清空会话登记表'
}

function doSaveSnapshot() {
  const saved = saveSnapshot()
  notice.value = saved
    ? `已保存快照「${saved.name}」· ${saved.channels.length} 通道，可在会话对比页使用`
    : '当前没有可保存的波形'
}

async function doReplay(id) {
  const full = await getPersisted(id)
  if (!full) { notice.value = '存档不存在或已损坏'; return }
  restoreSession(full)
  notice.value = `已载入「${full.name}」，可到数据曲线页拖动时间轴回放`
}

const snapshots = computed(() => {
  tick.value
  return listSnapshots()
})

const quality = computed(() => {
  tick.value
  return assessSession(meta.channels, buffers)
})

/* 本地压缩存档占用 */
const storage = ref({ count: 0, autoCount: 0, storedBytes: 0, rawBytes: 0, ratio: 1, limitBytes: 256 * 1024 * 1024 })

async function refreshStorage() {
  storage.value = await storageStats()
}

function fmtBytes(bytes) {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`
}

async function doSaveArchive() {
  const saved = await persistCurrent({ auto: false })
  notice.value = saved
    ? `已压缩存档「${saved.name}」· ${fmtBytes(saved.storedBytes)}（原始 ${fmtBytes(saved.rawBytes)}）`
    : '当前没有可存档的波形'
  await refreshStorage()
}

onMounted(refreshStorage)
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">另外存</span>
      <span class="spacer" />
      <button @click="doExportCsv">导出 CSV</button>
      <button @click="doExportJson">导出资产 JSON</button>
      <button class="primary" @click="doSaveSnapshot">存为对比快照</button>
      <span class="badge neutral">快照 {{ snapshots.length }}/8</span>
      <button @click="doClear">清空会话</button>
      <button @click="doClearRegistry">清空登记</button>
    </div>

    <div class="summary">
      <span class="muted">当前会话</span>
      <b>{{ meta.fields.session || '—' }}</b>
      <span class="muted">·</span>
      <span>{{ rows.length }} 通道</span>
      <span class="muted">·</span>
      <span>{{ totals.samples.toLocaleString() }} 样本</span>
      <span class="muted">·</span>
      <span>{{ totals.duration.toFixed(1) }} 秒</span>
      <span class="spacer" />
      <span v-if="notice" class="muted small">{{ notice }}</span>
    </div>

    <div v-if="quality" class="quality-card panel">
      <div class="quality-score">
        <span class="quality-num" :class="quality.score >= 75 ? 'good' : 'warn'">{{ quality.score }}</span>
        <div>
          <span class="heading">数据质量 · {{ quality.grade }}</span>
          <span class="muted small">{{ quality.items.length }} 通道综合评分</span>
        </div>
      </div>
      <div class="quality-issues">
        <span v-if="!quality.issues.length" class="muted small">未发现缺口、抖动或削顶，数据质量良好</span>
        <span v-for="(issue, i) in quality.issues.slice(0, 4)" :key="i" class="issue">{{ issue }}</span>
        <span v-if="quality.issues.length > 4" class="muted small">还有 {{ quality.issues.length - 4 }} 项…</span>
      </div>
    </div>

    <div class="storage-card panel">
      <div class="storage-head">
        <span class="heading">另外存 · 列式压缩</span>
        <span class="muted small">{{ storage.count }} 条 · 自动 {{ storage.autoCount }} 条</span>
        <span class="spacer" />
        <button class="mini" @click="doSaveArchive">立即存档</button>
      </div>
      <div class="storage-numbers">
        <div><span class="muted small">已占用</span><b class="mono">{{ fmtBytes(storage.storedBytes) }}</b></div>
        <div><span class="muted small">原始数据</span><b class="mono">{{ fmtBytes(storage.rawBytes) }}</b></div>
        <div><span class="muted small">压缩比</span><b class="mono rate">{{ storage.ratio.toFixed(1) }}×</b></div>
        <div><span class="muted small">环形上限</span><b class="mono">{{ fmtBytes(storage.limitBytes) }}</b></div>
      </div>
      <div class="storage-bar"><i :style="{ width: `${Math.min(100, storage.storedBytes / storage.limitBytes * 100).toFixed(1)}%` }" /></div>
      <span class="muted small">同一会话自动覆盖；最多 24 条自动存档，超 256 MB 按时间淘汰最旧记录。</span>
    </div>

    <div class="box panel">
      <div class="box-head"><span class="heading">通道资产</span></div>
      <div class="scroll">
        <table class="grid">
          <thead>
            <tr>
              <th>通道</th><th>单位</th><th>点数</th><th>采样率</th>
              <th>均值</th><th>最小</th><th>最大</th><th>标准差</th><th>峰峰值</th><th>主频</th><th>缺口</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id">
              <td>
                <span class="swatch" :style="{ background: `var(${row.color})` }" />
                {{ row.name }}
              </td>
              <td class="muted">{{ row.unit }}</td>
              <td class="mono">{{ row.count }}</td>
              <td class="mono">{{ row.rate ? `${row.rate.toFixed(1)} Hz` : '—' }}</td>
              <td class="mono">{{ fmt(row.mean, row.digits) }}</td>
              <td class="mono">{{ fmt(row.min, row.digits) }}</td>
              <td class="mono">{{ fmt(row.max, row.digits) }}</td>
              <td class="mono">{{ fmt(row.std, row.digits) }}</td>
              <td class="mono">{{ fmt(row.peak, row.digits) }}</td>
              <td class="mono">{{ row.freq ? `${row.freq.toFixed(2)} Hz` : '—' }}</td>
              <td class="mono">{{ row.gaps }} 段</td>
            </tr>
            <tr v-if="!rows.length">
              <td colspan="11" class="muted small">当前没有通道数据，连接串口或载入演示会话后显示。</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="box panel">
      <div class="box-head">
        <span class="heading">对比快照</span>
        <span class="muted small">{{ snapshots.length }} 条 · 可回放或对比</span>
      </div>
      <div class="scroll">
        <table class="grid">
          <thead>
            <tr><th>快照名称</th><th>会话</th><th>通道</th><th>保存时间</th><th>操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="s in snapshots" :key="s.id">
              <td class="ellipsis"><b>{{ s.name }}</b></td>
              <td class="muted">{{ s.session?.project || '—' }}</td>
              <td class="mono">{{ s.channels.length }}</td>
              <td class="muted small">{{ s.added }}</td>
              <td><button class="mini" @click="doReplay(s.id)">回放</button></td>
            </tr>
            <tr v-if="!snapshots.length">
              <td colspan="5" class="muted small">暂无快照。点上方「存为对比快照」保存当前波形。</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="box panel">
      <div class="box-head">
        <span class="heading">会话登记</span>
        <span class="muted small">最多保留 30 条</span>
      </div>
      <div class="scroll">
        <table class="grid">
          <thead>
            <tr><th>会话</th><th>企业</th><th>项目</th><th>来源</th><th>通道</th><th>样本</th><th>登记时间</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in registry" :key="row.session + row.added">
              <td class="ellipsis">{{ row.session }}</td>
              <td class="ellipsis">{{ row.company }}</td>
              <td class="ellipsis">{{ row.project }}</td>
              <td>{{ row.source === 'serial' ? '串口' : row.source === 'imported' ? '导入' : '模拟' }}</td>
              <td class="mono">{{ row.channels }}</td>
              <td class="mono">{{ row.samples?.toLocaleString?.() ?? '—' }}</td>
              <td class="muted small">{{ row.added }}</td>
            </tr>
            <tr v-if="!registry.length">
              <td colspan="7" class="muted small">暂无登记记录。</td>
            </tr>
          </tbody>
        </table>
      </div>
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

.summary { display: flex; align-items: center; gap: 0.375rem; flex-wrap: wrap; font-size: 0.9375rem; }

.quality-card {
  display: flex; align-items: center; gap: 1rem;
  padding: 0.5rem 0.75rem; flex: none;
}
.quality-score { display: flex; align-items: center; gap: 0.625rem; flex: none; }
.quality-score > div { display: flex; flex-direction: column; }
.quality-num { font-size: 2rem; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; }
.quality-num.good { color: var(--ok); }
.quality-num.warn { color: var(--warn); }
.quality-issues { display: flex; flex-direction: column; gap: 0.125rem; flex: 1; min-width: 0; }
.issue { color: var(--warn); font-size: 0.8125rem; }

.storage-card {
  display: flex; flex-direction: column; gap: 0.375rem;
  padding: 0.5rem 0.75rem; flex: none;
}
.storage-head { display: flex; align-items: center; gap: 0.5rem; }
.storage-numbers { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.5rem; }
.storage-numbers > div { display: flex; flex-direction: column; gap: 0.125rem; }
.storage-numbers b { font-size: 1.125rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.storage-numbers b.rate { color: var(--accent, var(--ok)); }
.storage-bar { height: 0.25rem; background: var(--line); border-radius: 999px; overflow: hidden; }
.storage-bar i { display: block; height: 100%; background: var(--ok); transition: width 0.3s; }

.box { flex: 1; min-height: 8rem; display: flex; flex-direction: column; overflow: hidden; }
.box-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.3125rem 0.5rem;
  border-bottom: 1px solid var(--line);
  flex: none;
}
.scroll { flex: 1; overflow: auto; min-height: 0; }
.scroll table { border: 0; }
.scroll th { position: sticky; top: 0; z-index: 1; }
.swatch {
  width: 0.5625rem;
  height: 0.5625rem;
  display: inline-block;
  border: 1px solid var(--line);
  margin-right: 0.25rem;
}
td.ellipsis { max-width: 12rem; }
.mini { font-size: 0.8125rem; padding: 0.1rem 0.45rem; }
</style>
