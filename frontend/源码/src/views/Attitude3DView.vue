<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { meta } from '../store'
import { readImu, hasImuData } from '../imu'
import { sensorMatrix } from '../model3d'
import ImuModel3D from '../components/ImuModel3D.vue'

const imu = reactive({
  roll: NaN, pitch: NaN, yaw: NaN,
  ax: NaN, ay: NaN, az: NaN,
  gx: NaN, gy: NaN, gz: NaN,
  temp: NaN,
})
const model = ref('imu')

// 安装角 + 零位姿态（对齐 D 盘参考版 ePath 三维页）
// mountDir：传感器绕 Z 的安装方向，存 epath.mount；zeroPose：归零时记录的传感器矩阵
const mountDir = ref(Number(localStorage.getItem('epath.mount')) || 0)
const zeroPose = ref(null)
const showGrid = ref(true)
const showAxes = ref(true)
const autoSpin = ref(false)
const modelRef = ref(null)
const notice = ref('')

let timer = null

const live = computed(() => hasImuData(imu))

/** 安装角度每次 +90°（对齐参考版），并持久化 */
function cycleMount() {
  mountDir.value = (mountDir.value + 90) % 360
  localStorage.setItem('epath.mount', String(mountDir.value))
  notice.value = `安装角度 ${mountDir.value}°`
}

/** 当前姿态归零：把此刻的传感器姿态矩阵记为零位（对齐参考版） */
function zeroHere() {
  if (!hasImuData(imu)) { notice.value = '暂无姿态数据，无法归零'; return }
  if (zeroPose.value) {
    zeroPose.value = null
    notice.value = '已取消归零'
  } else {
    zeroPose.value = sensorMatrix(imu.roll, imu.pitch, imu.yaw)
    notice.value = '当前姿态已设为零位'
  }
}

function refresh() {
  readImu(imu)
}

function resetView() {
  modelRef.value?.resetView()
}

onMounted(() => {
  refresh()
  // 高频读取最新姿态，尽量与实物同步（50ms 内响应）
  timer = setInterval(refresh, 50)
})

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">姿态三维 · 实时姿态映射</span>
      <span class="badge" :class="live ? 'good' : 'neutral'">{{ live ? '数据在线' : '无姿态数据' }}</span>
      <span class="spacer" />
      <button :class="{ active: model === 'imu' }" @click="model = 'imu'">IMU 模块</button>
      <button :class="{ active: model === 'bike' }" @click="model = 'bike'">山野自行车</button>
      <span class="divider-v" />
      <button :class="{ active: showGrid }" @click="showGrid = !showGrid">网格</button>
      <button :class="{ active: showAxes }" @click="showAxes = !showAxes">坐标轴</button>
      <button :class="{ active: autoSpin }" @click="autoSpin = !autoSpin">自动旋转</button>
      <button @click="cycleMount">安装 {{ mountDir }}°</button>
      <button :class="{ active: !!zeroPose }" @click="zeroHere">{{ zeroPose ? '取消归零' : '当前姿态归零' }}</button>
      <button @click="resetView">复位视角</button>
      <span v-if="notice" class="hint notice">{{ notice }}</span>
    </div>

    <div class="body">
      <div class="stage panel cut">
        <div class="stage-head">
          <span class="heading">{{ model === 'bike' ? '自行车姿态' : 'ePath · 采集板示意' }}</span>
        </div>
        <div class="stage-canvas">
          <ImuModel3D
            ref="modelRef"
            :roll="imu.roll"
            :pitch="imu.pitch"
            :yaw="imu.yaw"
            :model="model"
            :show-grid="showGrid"
            :show-axes="showAxes"
            :auto-spin="autoSpin"
            :theme-key="meta.effectiveTheme"
            :mount-dir="mountDir"
            :zero-pose="zeroPose"
          />
        </div>
      </div>

    </div>
  </div>
</template>

<style scoped>
.page { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 0.5625rem; }
.toolbar {
  display: flex; align-items: center; gap: 0.375rem;
  padding: 0.25rem 0.5625rem; flex: none; flex-wrap: wrap;
}
.toolbar button { font-size: 0.9375rem; padding: 0.25rem 0.5rem; }
.divider-v { width: 1px; height: 1rem; background: var(--line); margin: 0 0.1875rem; }

/* 姿态校准面板 */
.calib { flex: none; padding: 0.5rem 0.75rem; display: flex; flex-direction: column; gap: 0.4rem; }
.calib-head { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.calib-body { display: flex; flex-direction: column; gap: 0.3rem; }
.calib-row {
  display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;
  padding: 0.3rem 0.5rem; border-radius: var(--radius-sm); background: var(--surface-2);
  font-size: 0.875rem;
}
.calib-name { font-weight: 600; min-width: 2.5rem; }
.calib-check { display: inline-flex; align-items: center; gap: 0.25rem; cursor: pointer; }
.calib-zero { display: inline-flex; align-items: center; gap: 0.25rem; }
.calib-zero input { width: 4.5rem; padding: 0.15rem 0.3rem; }

.body {
  flex: 1; min-height: 0;
  display: flex;
}

.stage { flex: 1; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.stage-head, .stage-foot {
  display: flex; align-items: center; gap: 0.5rem;
  padding: 0.375rem 0.625rem; flex: none;
}
.stage-head { border-bottom: 1px solid var(--line); }
.stage-foot { border-top: 1px solid var(--line); font-size: 0.8125rem; color: var(--dim); }
.stage-canvas { flex: 1; min-height: 0; background: var(--plot); }
.axis-dot { width: 0.5rem; height: 0.5rem; border-radius: 50%; display: inline-block; margin-left: 0.5rem; }
.axis-dot.red { background: var(--accent-2); margin-left: 0; }
.axis-dot.green { background: var(--accent); }
.axis-dot.blue { background: var(--accent-3); }

.data { padding: 0.5rem 0.625rem 0.75rem; overflow-y: auto; min-height: 0; }
.data-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 0.5rem; }
.divider { height: 1px; background: var(--line); margin: 0.625rem 0 0.375rem; }
.section { display: block; margin: 0 0 0.375rem; }

.angle-list { display: flex; flex-direction: column; gap: 0.5rem; }
.angle-item { padding: 0.4rem 0.5rem; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--line); border-left: 3px solid var(--accent-2); }
.angle-item.pitch { border-left-color: var(--accent); }
.angle-item.yaw { border-left-color: var(--accent-3); }
.angle-top { display: flex; align-items: baseline; justify-content: space-between; gap: 0.375rem; }
.angle-name { color: var(--dim); font-size: 0.8125rem; }
.angle-num { font-size: 1.4rem; font-weight: 700; color: var(--accent-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
.angle-item.pitch .angle-num { color: var(--accent); }
.angle-item.yaw .angle-num { color: var(--accent-3); }
.angle-num i { font-size: 0.75rem; font-style: normal; color: var(--dim); margin-left: 0.125rem; }
.angle-track { height: 3px; margin-top: 0.3rem; background: var(--surface-3); border-radius: 99px; overflow: hidden; }
.angle-track span { display: block; height: 100%; background: currentColor; opacity: 0.6; }

.vector-table { display: flex; flex-direction: column; gap: 0.1875rem; }
.vector-row { display: grid; grid-template-columns: 1.2fr 1fr 1fr 1fr; gap: 0.25rem; align-items: center; font-size: 0.875rem; }
.vector-row.head { color: var(--dim); font-size: 0.75rem; }
.vector-row b { font-variant-numeric: tabular-nums; text-align: right; }
.vector-row.head span:not(:first-child) { text-align: right; }

.temp-row { display: flex; align-items: baseline; justify-content: space-between; }
.temp-row b { font-size: 1.35rem; font-weight: 700; color: var(--warn); font-variant-numeric: tabular-nums; }
.temp-row b i { font-size: 0.8rem; font-style: normal; color: var(--dim); margin-left: 0.1rem; }

.device-list { display: flex; flex-direction: column; gap: 0.25rem; }
.device-item {
  display: flex; align-items: center; gap: 0.4rem;
  padding: 0.3rem 0.45rem; border-radius: var(--radius-sm);
  background: var(--surface-2); border: 1px solid var(--line);
  font-size: 0.875rem;
}
.device-item small { margin-left: auto; color: var(--dim-2); font-size: 0.75rem; }
.dev-dot { width: 0.5rem; height: 0.5rem; border-radius: 2px; flex: none; }
.dev-dot.imu { background: var(--accent); box-shadow: 0 0 8px var(--accent); }
.dev-dot.cam { background: var(--accent-3); box-shadow: 0 0 8px var(--accent-3); }

.hint { color: var(--dim); font-size: 0.8125rem; margin: 0.5rem 0 0; }
.hint.notice { color: var(--accent-3); }

@media (max-width: 1100px) {
  .stage { min-height: 24rem; }
}
</style>
