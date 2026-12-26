<script setup>
import { computed } from 'vue'
import { TITLES } from '../store'

const props = defineProps({ page: { type: String, default: '' } })

const DETAIL = {
  vehicles: '车辆档案：登记车辆、配置版本与对应传感器清单。当前为静态占位。',
  compare: '会话对比：把两条会话的同名通道叠加到同一时间轴，比较主频与峰峰值差异。当前为静态占位。',
  video: '视频回放：导入本地视频并与曲线时间轴同步。当前为静态占位。',
}

const title = computed(() => TITLES[props.page] || props.page)
const detail = computed(() => DETAIL[props.page] || '该模块尚未接入数据源。')
</script>

<template>
  <div class="page">
    <div class="panel empty-state">
      <div class="row">
        <span class="heading">{{ title }}</span>
        <span class="badge neutral">— 未配置</span>
      </div>
      <p class="muted">{{ detail }}</p>
      <p class="muted small">
        已实现：工作台、设备连接、数据曲线、频谱分析、分析报告、另外存、导入数据。
      </p>
    </div>
  </div>
</template>

<style scoped>
.page { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.empty-state { flex: none; max-width: 46rem; }
</style>
