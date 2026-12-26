<script setup>
/**
 * 通用档案页：项目 / 车辆共用。由 props.kind 决定数据源与字段。
 */
import { computed, reactive, ref } from 'vue'
import { meta } from '../store'
import {
  listProjects, saveProject, deleteProject,
  listVehicles, saveVehicle, deleteVehicle,
} from '../archive'
import {
  fsAvailable, ensureDir, renameDir, trashDir, setCurrentDir, getCurrentDir, openFolder,
} from '../vehicle-fs'

const props = defineProps({ page: { type: String, default: 'projects' } })

const isProject = computed(() => props.page !== 'vehicles')
const title = computed(() => (isProject.value ? '项目档案' : '车辆档案'))
// localStorage 不是响应式的：保存/删除后靠这个计数强制列表重算
const listVersion = ref(0)
const list = computed(() => {
  listVersion.value
  return isProject.value ? listProjects() : listVehicles()
})

const blank = () => ({
  name: '',
  code: '',
  owner: '',
  note: '',
  dir: '',
  ...(isProject.value ? {} : { type: '', sensors: '' }),
})
const form = reactive(blank())
const editingId = ref('')
const notice = ref('')

const FIELDS = computed(() => [
  { key: 'name', label: isProject.value ? '项目名称' : '车辆名称', placeholder: isProject.value ? '如：悬挂基线试验' : '如：电动越野摩托车' },
  { key: 'code', label: isProject.value ? '项目编号' : '车辆编号', placeholder: isProject.value ? '如：PRJ-2026-01' : '如：VH-001' },
  { key: 'owner', label: isProject.value ? '负责人' : '配置版本', placeholder: isProject.value ? '如：张工' : '如：C-02' },
  ...(isProject.value
    ? [{ key: 'note', label: '备注', placeholder: '项目说明、试验目标…' }]
    : [
      { key: 'type', label: '车辆类型', placeholder: '如：越野摩托 / 山野自行车' },
      { key: 'sensors', label: '传感器清单', placeholder: '如：IMU、GPS、行程传感器、运动相机' },
    ]),
])

const currentKey = computed(() => (isProject.value ? meta.fields.project : meta.fields.vehicle))
const currentDir = ref(getCurrentDir())

function resetForm() {
  Object.assign(form, blank())
  editingId.value = ''
}

function edit(item) {
  Object.assign(form, {
    name: item.name || '',
    code: item.code || '',
    owner: item.owner || '',
    note: item.note || '',
    type: item.type || '',
    sensors: item.sensors || '',
    dir: item.dir || '',
  })
  editingId.value = item.id
}

async function submit() {
  if (!form.name.trim()) {
    notice.value = '请填写名称'
    return
  }
  const payload = { ...form, name: form.name.trim() }
  if (editingId.value) payload.id = editingId.value

  // 车辆：保存档案时同步磁盘文件夹
  //  - 新建：建“名称——编号”文件夹
  //  - 编辑：名称或编号变了就重命名文件夹，并更新当前车辆目录
  if (!isProject.value && fsAvailable()) {
    try {
      if (payload.dir) {
        const renamed = await renameDir(payload.dir, payload.code, payload.name)
        if (renamed?.dir && renamed.dir !== payload.dir) {
          const oldDir = payload.dir
          payload.dir = renamed.dir
          if (getCurrentDir() === oldDir) {
            setCurrentDir(renamed.dir)
            currentDir.value = renamed.dir
          }
        }
      } else {
        const result = await ensureDir(payload.code, payload.name)
        if (result.dir) payload.dir = result.dir
      }
    } catch (err) {
      notice.value = `档案已保存，但文件夹同步失败：${err.message || err}`
    }
  }

  const saved = isProject.value ? saveProject(payload) : saveVehicle(payload)
  listVersion.value++
  if (!notice.value) {
    notice.value = saved.dir
      ? `已保存「${saved.name}」，数据文件夹：${saved.dir}`
      : `已保存「${saved.name}」`
  }
  resetForm()
}

async function remove(item) {
  if (isProject.value) {
    deleteProject(item.id)
  } else {
    deleteVehicle(item.id)
    // 车辆：把对应文件夹移到系统回收站（可恢复）
    if (item.dir && fsAvailable()) {
      try {
        await trashDir(item.dir)
      } catch (err) {
        notice.value = `已删除档案，但文件夹移入回收站失败：${err.message || err}`
      }
    }
  }
  listVersion.value++
  // 删掉的是当前车辆时，清掉当前目录，避免继续往已删车辆的文件夹写数据
  if (!isProject.value && item.name === currentKey.value) {
    setCurrentDir('')
    currentDir.value = ''
  }
  if (!notice.value) notice.value = `已删除「${item.name}」`
}

function setCurrent(item) {
  if (isProject.value) meta.fields.project = item.name
  else {
    meta.fields.vehicle = item.name
    if (item.owner) meta.fields.configuration = item.owner
    setCurrentDir(item.dir || '', { switchCapture: true })
    currentDir.value = item.dir || ''
  }
  notice.value = !isProject.value && item.dir
    ? `当前车辆：${item.name} · 数据目录：${item.dir}`
    : `已将「${item.name}」设为当前${isProject.value ? '项目' : '车辆'}`
}

async function openVehicleFolder(item) {
  if (!item.dir) { notice.value = '该车辆尚无数据文件夹'; return }
  try {
    await openFolder(item.dir)
  } catch (err) {
    notice.value = `打开失败：${err.message || err}`
  }
}
</script>

<template>
  <div class="page">
    <div class="toolbar panel">
      <span class="heading">{{ title }}</span>
      <span class="badge neutral">{{ list.length }} 条记录</span>
      <span class="spacer" />
      <span class="muted small">当前{{ isProject ? '项目' : '车辆' }}：{{ currentKey || '—' }}</span>
      <span v-if="!isProject && currentDir" class="badge origin" :title="currentDir">数据目录：{{ currentDir }}</span>
    </div>

    <div class="body">
      <div class="list-box panel">
        <div class="box-head"><span class="heading">档案列表</span></div>
        <div class="scroll">
          <table class="grid">
            <thead>
              <tr>
                <th>{{ isProject ? '项目名称' : '车辆名称' }}</th>
                <th>编号</th>
                <th>{{ isProject ? '负责人' : '配置版本' }}</th>
                <th v-if="!isProject">数据文件夹</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in list" :key="item.id" :class="{ current: item.name === currentKey }">
                <td>
                  <span class="radio-dot" :class="{ on: item.name === currentKey }" />
                  <b>{{ item.name }}</b>
                  <span v-if="item.name === currentKey" class="badge origin">当前</span>
                </td>
                <td class="mono muted">{{ item.code || '—' }}</td>
                <td>{{ item.owner || '—' }}</td>
                <td v-if="!isProject" class="mono muted small">
                  <button v-if="item.dir" class="link" @click="openVehicleFolder(item)">{{ item.dir }}</button>
                  <span v-else>—</span>
                </td>
                <td class="muted small">{{ item.updated }}</td>
                <td class="ops">
                  <button class="mini" @click="setCurrent(item)">启用</button>
                  <button class="mini" @click="edit(item)">编辑</button>
                  <button class="mini danger" @click="remove(item)">删除</button>
                </td>
              </tr>
              <tr v-if="!list.length">
                <td :colspan="isProject ? 5 : 6" class="muted small">暂无档案，在右侧填写信息后保存。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <aside class="form-box panel">
        <div class="box-head">
          <span class="heading">{{ editingId ? '编辑档案' : `新建${isProject ? '项目' : '车辆'}` }}</span>
          <button v-if="editingId" class="mini" @click="resetForm">取消</button>
        </div>
        <div class="form-body">
          <label v-for="field in FIELDS" :key="field.key" class="field">
            <span>{{ field.label }}</span>
            <input v-model="form[field.key]" :placeholder="field.placeholder" @keydown.enter="submit">
          </label>
          <button class="primary full" @click="submit">{{ editingId ? '保存修改' : '新增档案' }}</button>
          <p v-if="notice" class="hint">{{ notice }}</p>
          <p v-if="!isProject" class="hint small">
            新建车辆会自动在程序目录的「车辆信息」下建立“名称——编号”文件夹；
            启用后，实时采集、导入留档与导出都会写入该文件夹。
          </p>
          <p v-else class="hint small">档案保存在本机浏览器，不上传网络。启用后会填入顶部的会话上下文。</p>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.page { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 0.5625rem; }
.toolbar {
  display: flex; align-items: center; gap: 0.375rem;
  padding: 0.25rem 0.5625rem; flex: none; flex-wrap: wrap;
}
.body {
  flex: 1; min-height: 0;
  display: grid; grid-template-columns: minmax(0, 1fr) 19rem; gap: 0.5625rem;
}
.list-box, .form-box { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.box-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 0.375rem 0.625rem; border-bottom: 1px solid var(--line); flex: none;
}
.scroll { flex: 1; overflow: auto; min-height: 0; }
.scroll table { border: 0; }
.scroll th { position: sticky; top: 0; z-index: 1; }
tr.current { background: rgba(204, 255, 0, 0.05); }
/* 当前车辆的单选圆圈：启用时圆心亮蓝点 */
.radio-dot {
  display: inline-block; width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid var(--line); box-sizing: border-box;
  margin-right: 0.4rem; vertical-align: middle; position: relative;
}
.radio-dot.on { border-color: #2563eb; }
.radio-dot.on::after {
  content: ''; position: absolute; inset: 2px; border-radius: 50%; background: #2563eb;
}
.ops { white-space: nowrap; }
.mini { font-size: 0.8125rem; padding: 0.1rem 0.4rem; margin-right: 0.25rem; }
.mini.danger { color: var(--error); }
.link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font: inherit; text-align: left; }
.link:hover { text-decoration: underline; }
.form-body { padding: 0.625rem; display: flex; flex-direction: column; gap: 0.5rem; overflow-y: auto; }
.field { display: flex; flex-direction: column; gap: 0.1875rem; font-size: 0.875rem; }
.field > span { color: var(--dim); }
.field input { width: 100%; padding: 0.3rem 0.5rem; font-size: 0.9375rem; }
.full { width: 100%; }
.hint { color: var(--dim); font-size: 0.8125rem; margin: 0; }
.hint.small { font-size: 0.75rem; color: var(--dim-2); }
@media (max-width: 1000px) {
  .body { grid-template-columns: 1fr; grid-template-rows: minmax(14rem, 1fr) auto; }
}
</style>
