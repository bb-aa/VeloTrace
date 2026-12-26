<script setup>
import { ref } from 'vue'
import { importCsv } from '../csv'
import { recordSession, listSessions } from '../registry'
import { meta, totalSamples } from '../store'
import { fsAvailable, getCurrentDir, archiveImport, pickImport } from '../vehicle-fs'

const busy = ref(false)
const notice = ref('')
const error = ref('')
const result = ref(null)
const dragging = ref(false)
const fileInput = ref(null)

async function handle(file) {
  if (!file) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const info = await importCsv(file)
    result.value = info
    recordSession({
      session: meta.fields.session,
      company: meta.fields.company,
      project: meta.fields.project,
      vehicle: meta.fields.vehicle,
      source: 'imported',
      channels: info.channels,
      samples: totalSamples(),
    })
    // 把源文件留档到当前车辆文件夹（未启用车辆时自动跳过）
    const archived = await archiveImport(file)
    notice.value = archived?.path
      ? `已导入 ${file.name}，源文件已存入车辆文件夹`
      : `已导入 ${file.name}`
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}

function onDrop(event) {
  dragging.value = false
  const file = event.dataTransfer?.files?.[0]
  handle(file)
}

function onPick(event) {
  handle(event.target.files?.[0])
  event.target.value = ''
}

/** 从当前车辆文件夹里选文件导入（系统对话框默认定位到该目录） */
async function pickFromVehicle() {
  const result = await pickImport()
  if (result.canceled) return
  const file = new File([result.content], result.name, { type: 'text/csv' })
  handle(file)
}
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">导入会话</span>
      <span v-if="fsAvailable() && getCurrentDir()" class="badge origin" :title="getCurrentDir()">当前车辆目录：{{ getCurrentDir() }}</span>
      <span class="spacer" />
      <button v-if="fsAvailable() && getCurrentDir()" :disabled="busy" @click="pickFromVehicle">从车辆文件夹选</button>
      <button :disabled="busy" @click="fileInput?.click()">选择文件</button>
      <input ref="fileInput" type="file" accept=".csv,.txt,.log" hidden @change="onPick">
    </div>

    <div
      class="dropzone panel"
      :class="{ dragging }"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <span class="heading">把 CSV / TXT / LOG 文件拖到这里</span>
      <p class="muted small">
        第一行可以是表头。含 time / 时间 / t 列时按该列作为时间轴；没有时间列时按 100 Hz 估算。
        串口导出的宽表 CSV 可以直接读回。
      </p>
      <button class="primary" :disabled="busy" @click="fileInput?.click()">浏览文件</button>
    </div>

    <div v-if="error" class="panel box error-box">
      <span class="heading">导入失败</span>
      <p class="small">{{ error }}</p>
    </div>

    <div v-if="result" class="panel box">
      <span class="heading">导入结果</span>
      <dl class="kv">
        <dt>文件</dt><dd>{{ result.fileName }}</dd>
        <dt>通道</dt><dd>{{ result.channels }} 个</dd>
        <dt>行数</dt><dd>{{ result.rows }}</dd>
        <dt>时间列</dt><dd>{{ result.hasTime ? '已识别' : '未识别，按 100 Hz 估算' }}</dd>
        <dt>分隔符</dt><dd class="mono">{{ result.delimiter === '\t' ? '\\t' : result.delimiter }}</dd>
        <dt>样本总数</dt><dd>{{ totalSamples().toLocaleString() }}</dd>
      </dl>
      <p class="muted small">已登记到另外存，可在「另外存」「工程曲线」「专项分析」页查看。</p>
    </div>

    <div class="panel box">
      <span class="heading">导入格式示例</span>
      <pre class="code">time_s,travel(mm),pitch(deg)
0.000,34.012,0.004
0.010,34.155,0.021
0.020,34.301,0.038</pre>
      <p class="muted small">
        表头里括号内的内容会被当作单位；缺测值留空即可，图表会把空值画成数据缺口。
      </p>
    </div>

    <p v-if="notice" class="muted small">{{ notice }}</p>
    <p v-if="listSessions().length" class="muted small">
      本地已登记 {{ listSessions().length }} 条会话记录。
    </p>
  </div>
</template>

<style scoped>
.page {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5625rem;
  overflow-y: auto;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.25rem 0.5625rem;
  flex: none;
}
.toolbar button { font-size: 0.9375rem; padding: 0.25rem 0.5rem; }

.dropzone {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 1.25rem 1rem;
  border-style: dashed;
  flex: none;
}
.dropzone.dragging { border-color: var(--accent); background: var(--surface-2); }

.box { padding: 0.625rem 0.875rem; display: flex; flex-direction: column; gap: 0.375rem; flex: none; }
.error-box { border-color: var(--error); }
.error-box .heading { color: var(--error); }
.kv {
  display: grid;
  grid-template-columns: 6rem minmax(0, 1fr);
  gap: 0.1875rem 0.5rem;
  margin: 0;
  font-size: 0.9375rem;
}
.kv dt { color: var(--dim); }
.kv dd { margin: 0; font-weight: bold; }
.code {
  margin: 0;
  padding: 0.5rem 0.625rem;
  background: var(--plot);
  border: 1px solid var(--line);
  font-family: 'Cascadia Mono', 'Consolas', monospace;
  font-size: 0.875rem;
  overflow-x: auto;
}
</style>
