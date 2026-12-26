/**
 * 预加载桥：渲染进程拿不到 Node 能力，TCP socket 只能放在主进程。
 * 这里把主进程的 TCP 能力以白名单 API 暴露给界面，并订阅主进程推来的数据与状态。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('tcpBridge', {
  available: true,

  // 主动调用
  connect: (options) => ipcRenderer.invoke('tcp:connect', options),
  disconnect: () => ipcRenderer.invoke('tcp:disconnect'),
  send: (payload) => ipcRenderer.invoke('tcp:send', payload),
  simStart: (options) => ipcRenderer.invoke('tcp:sim-start', options),
  simStop: () => ipcRenderer.invoke('tcp:sim-stop'),

  // 主进程推送：返回取消订阅函数
  onLine: (callback) => {
    const listener = (_event, line) => callback(line)
    ipcRenderer.on('tcp:line', listener)
    return () => ipcRenderer.removeListener('tcp:line', listener)
  },
  onStatus: (callback) => {
    const listener = (_event, status) => callback(status)
    ipcRenderer.on('tcp:status', listener)
    return () => ipcRenderer.removeListener('tcp:status', listener)
  },
  onFormat: (callback) => {
    const listener = (_event, info) => callback(info)
    ipcRenderer.on('tcp:format', listener)
    return () => ipcRenderer.removeListener('tcp:format', listener)
  },
})

// 内嵌数据库桥：只读查询 + 结构信息 + 恢复内置副本
contextBridge.exposeInMainWorld('eesixDb', {
  available: true,
  info: () => ipcRenderer.invoke('db:info'),
  query: (sql) => ipcRenderer.invoke('db:query', { sql }),
  reset: () => ipcRenderer.invoke('db:reset'),
})

// 车辆档案文件夹桥：exe 同级「车辆信息」目录，建目录 / 写文件 / 打开 / 选导入文件
contextBridge.exposeInMainWorld('vehicleFs', {
  available: true,
  info: () => ipcRenderer.invoke('veh:info'),
  ensure: ({ code, name }) => ipcRenderer.invoke('veh:ensure', { code, name }),
  rename: ({ dir, code, name }) => ipcRenderer.invoke('veh:rename', { dir, code, name }),
  trash: ({ dir }) => ipcRenderer.invoke('veh:trash', { dir }),
  list: () => ipcRenderer.invoke('veh:list'),
  read: ({ dir, filename }) => ipcRenderer.invoke('veh:read', { dir, filename }),
  write: ({ dir, filename, content, append, captureOffset }) =>
    ipcRenderer.invoke('veh:write', { dir, filename, content, append, captureOffset }),
  onBeforeClose: (flush) => {
    const listener = async () => {
      let ok = false
      try { ok = await flush() } finally { ipcRenderer.send('veh:close-ready', ok) }
    }
    ipcRenderer.on('veh:flush-before-close', listener)
    return () => ipcRenderer.removeListener('veh:flush-before-close', listener)
  },
  open: ({ dir, filename }) => ipcRenderer.invoke('veh:open', { dir, filename }),
  pick: ({ dir } = {}) => ipcRenderer.invoke('veh:pick', { dir }),
})
