<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { downloadBlob, meta, timestampTag, totalSamples } from '../store'
import { buildReport, reportHtml, reportMarkdown } from '../report'

const html = ref('')
const markdown = ref('')
const frame = ref(null)
const autoRefresh = ref(true)
const notice = ref('')
const report = ref(null)
const sections = [
  '会话概要', '实时波形速览', '通道指标', '数据发现',
  '风险与建议', '技师调控建议', '骑手感受预判',
]

let lastSamples = -1
let timer = null

function generate() {
  const next = buildReport()
  report.value = next
  html.value = reportHtml(next)
  markdown.value = reportMarkdown(next)
  lastSamples = totalSamples()
  notice.value = `已更新 · ${next.generatedAt}`
}

function exportHtml() {
  if (!html.value) generate()
  downloadBlob(html.value, `车辆测试-报告-${meta.fields.session || '会话'}-${timestampTag()}.html`, 'text/html;charset=utf-8')
  notice.value = '已导出 HTML'
}

function exportMarkdown() {
  if (!markdown.value) generate()
  downloadBlob(markdown.value, `车辆测试-报告-${meta.fields.session || '会话'}-${timestampTag()}.md`, 'text/markdown;charset=utf-8')
  notice.value = '已导出 Markdown'
}

function printReport() {
  const win = frame.value?.contentWindow
  if (win) win.print()
}

onMounted(() => {
  generate()
  timer = setInterval(() => {
    if (!autoRefresh.value) return
    if (totalSamples() !== lastSamples) generate()
  }, 2000)
})

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">分析报告</span>
      <span class="spacer" />
      <label class="check"><input v-model="autoRefresh" type="checkbox"> 自动刷新</label>
      <button @click="generate">重新生成</button>
      <button @click="exportHtml">导出 HTML</button>
      <button @click="exportMarkdown">导出 Markdown</button>
      <button @click="printReport">打印</button>
    </div>

    <div class="body">
      <aside class="toc panel">
        <span class="heading">数据结论</span>
        <div v-if="report?.insights" class="verdict-block">
          <div class="verdict-score">
            <b>{{ report.insights.dataScore }}</b>
            <span>质量 · {{ report.insights.grade }}</span>
          </div>
          <p class="headline">{{ report.insights.headline }}</p>
          <p class="hint">{{ report.insights.verdict }}</p>
          <div class="tag-row">
            <span v-for="tag in report.insights.tags" :key="tag" class="tag">{{ tag }}</span>
          </div>
        </div>
        <div class="divider" />
        <span class="heading">报告结构</span>
        <ul class="toc-list">
          <li v-for="(item, i) in sections" :key="item"><span class="toc-num">{{ String(i + 1).padStart(2, '0') }}</span>{{ item }}</li>
        </ul>
        <div class="divider" />
        <span class="heading">说明</span>
        <p class="hint">
          报告随实时数据自动重算：数据结论、波形速览、通道指标全部来自当前会话统计事实，无需联网。
          导出 HTML 后可直接分享或打印，样式与预览一致。
        </p>
        <p class="hint status">{{ notice }}</p>
      </aside>

      <div class="preview panel">
        <iframe ref="frame" :srcdoc="html" title="报告预览" />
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
.check { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.9375rem; color: var(--dim); }

.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 15rem minmax(0, 1fr);
  gap: 0.5625rem;
}
.toc {
  padding: 0.5rem 0.75rem;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  min-height: 0;
}
.toc-list {
  margin: 0;
  padding-left: 0.75rem;
  font-size: 0.9375rem;
  list-style: none;
}
.toc-list li { margin: 0.25rem 0; position: relative; display: flex; align-items: center; gap: 0.375rem; }
.toc-num { color: var(--accent); font-size: 0.75rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.verdict-block { display: flex; flex-direction: column; gap: 0.375rem; }
.verdict-score { display: flex; align-items: baseline; gap: 0.5rem; }
.verdict-score b { font-size: 2.25rem; font-weight: 800; color: var(--accent); line-height: 1; font-variant-numeric: tabular-nums; }
.verdict-score span { font-size: 0.8125rem; color: var(--dim); }
.headline { font-size: 0.875rem; color: var(--text, var(--fg, inherit)); line-height: 1.5; margin: 0; font-weight: 600; }
.tag-row { display: flex; flex-wrap: wrap; gap: 0.25rem; }
.tag { font-size: 0.75rem; padding: 0.1rem 0.4rem; border: 1px solid var(--line); border-radius: 999px; color: var(--dim); }
.divider { height: 1px; background: var(--line); margin: 0.375rem 0; }
.hint { color: var(--dim); font-size: 0.875rem; margin: 0; }
.status { color: var(--accent); font-size: 0.8125rem; }

.preview {
  min-height: 0;
  overflow: hidden;
  padding: 0.6rem;
  background: var(--surface-2);
}
/* 报告本身是浅色文档，用圆角 + 阴影把它当成深色桌面上的「一张纸」 */
iframe {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
  background: #ffffff;
  border-radius: 10px;
  box-shadow: 0 10px 34px rgba(0, 0, 0, 0.45);
  color-scheme: light;
}

@media (max-width: 1000px) {
  .body { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto 1fr; }
}
</style>
