/**
 * 车辆档案文件系统（主进程）。
 *
 * 约定：每辆车对应磁盘上的一个真实文件夹，统一放在可执行文件同级的
 * 「车辆信息」目录下。所有读写都经过本模块，路径被强制限制在该根目录内，
 * 避免渲染进程通过 ../ 越界写到程序目录之外。
 *
 * 开发模式（未打包）下 exe 路径指向 electron 二进制，没有意义，
 * 因此退化到项目根目录下的「车辆信息」，便于本地验证。
 */
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { app, ipcMain, dialog, shell, BrowserWindow } = require('electron')

let root = ''
let getWindow = () => BrowserWindow.getAllWindows()[0] || null

function initVehicleFs() {
  const appDir = app.isPackaged
    ? path.dirname(app.getPath('exe'))
    : path.join(__dirname, '..')
  root = path.join(appDir, '车辆信息')
  try { fs.mkdirSync(root, { recursive: true }) } catch { /* 只读环境：后续写入会报错 */ }
  installVehicleFsHandlers()
  return root
}

/** 把相对路径解析到根目录内，越界直接拒绝 */
function safeResolve(relative = '') {
  const target = path.resolve(root, String(relative))
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('路径超出车辆信息目录')
  }
  return target
}

/** Windows 文件名清洗：非法字符、控制字符、尾部点空格 */
function sanitize(name) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  return cleaned.slice(0, 80) || '未命名'
}

/** 文件夹命名：名称——编号，例如 电动越野摩托车——VH-001 */
function folderName(code, name) {
  const c = sanitize(code)
  const n = sanitize(name)
  const hasC = String(code ?? '').trim() !== ''
  const hasN = String(name ?? '').trim() !== ''
  if (hasN && hasC) return `${n}——${c}`
  return hasN ? n : c
}

async function uniqueDir(base) {
  const safeBase = sanitize(base)
  let candidate = safeBase
  let index = 2
  while (fs.existsSync(safeResolve(candidate))) {
    candidate = `${safeBase}-${index++}`
  }
  await fsp.mkdir(safeResolve(candidate), { recursive: true })
  return candidate
}

function installVehicleFsHandlers() {
  ipcMain.handle('veh:info', async () => ({
    root,
    available: true,
    exists: fs.existsSync(root),
  }))

  /** 新建车辆时建文件夹；同名录用自动加 -2/-3 后缀 */
  ipcMain.handle('veh:ensure', async (_event, { code = '', name = '' } = {}) => {
    if (!String(name).trim()) throw new Error('请填写车辆名称')
    const dir = await uniqueDir(folderName(code, name))
    return { dir, path: safeResolve(dir) }
  })

  /** 编辑档案改名/改编号：同步重命名车辆文件夹，返回新的文件夹名 */
  ipcMain.handle('veh:rename', async (_event, { dir = '', code = '', name = '' } = {}) => {
    if (!dir) return { dir: '' }
    const from = safeResolve(dir)
    if (!fs.existsSync(from)) return { dir: '' }
    const base = folderName(code, name)
    if (base === dir) return { dir }
    let candidate = base
    let index = 2
    while (fs.existsSync(safeResolve(candidate))) candidate = `${base}-${index++}`
    await fsp.rename(from, safeResolve(candidate))
    return { dir: candidate }
  })

  /** 删除车辆档案：把对应文件夹移到系统回收站（可恢复） */
  ipcMain.handle('veh:trash', async (_event, { dir = '' } = {}) => {
    if (!dir) return { ok: false }
    const target = safeResolve(dir)
    if (!fs.existsSync(target)) return { ok: false }
    await shell.trashItem(target)
    return { ok: true }
  })

  /** 列出所有车辆文件夹及其中的文件，供界面核对落盘结果 */
  ipcMain.handle('veh:list', async () => {
    let entries = []
    try { entries = await fsp.readdir(root, { withFileTypes: true }) } catch { /* 目录不存在 */ }
    const dirs = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      let files = []
      try { files = await fsp.readdir(safeResolve(entry.name)) } catch { /* ignore */ }
      dirs.push({ name: entry.name, path: safeResolve(entry.name), files })
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    return { root, dirs, rootFiles: entries.filter((entry) => entry.isFile()).map((entry) => entry.name) }
  })

  /**
   * 写入/追加文本文件。dir 必须已存在，filename 只允许纯文件名。
   * append=true 用于实时数据逐段追加，避免每个采样点都建一次文件。
   */
  ipcMain.handle('veh:write', async (_event, { dir = '', filename = '', content = '', append = false, captureOffset = null } = {}) => {
    if (!dir) throw new Error('未指定车辆目录')
    const targetDir = safeResolve(dir)
    if (!fs.existsSync(targetDir)) throw new Error('车辆文件夹不存在：' + dir)
    const file = sanitize(filename)
    const target = path.join(targetDir, file)
    if (path.dirname(target) !== targetDir) throw new Error('文件名非法')
    if (captureOffset !== null) {
      if (!/^实时数据-.*-[a-f0-9]{8}\.(csv|log)$/.test(file)) throw new Error('采集文件名无效')
      if (!Number.isSafeInteger(captureOffset) || captureOffset < 0) throw new Error('采集文件偏移无效')
      let handle
      try {
        handle = await fsp.open(target, 'r+')
      } catch (error) {
        if (error.code !== 'ENOENT' || captureOffset !== 0) throw error
        handle = await fsp.open(target, 'wx+')
      }
      try {
        const { size } = await handle.stat()
        if (size < captureOffset) throw new Error('采集文件被截短')
        // 上次写入失败或响应丢失时，从最后一次确认的位置重写。
        if (size > captureOffset) await handle.truncate(captureOffset)
        const data = Buffer.from(content, 'utf8')
        let written = 0
        while (written < data.length) {
          const result = await handle.write(data, written, data.length - written, captureOffset + written)
          if (!result.bytesWritten) throw new Error('采集文件写入未完成')
          written += result.bytesWritten
        }
        return { path: target, bytes: captureOffset + written }
      } finally {
        await handle.close()
      }
    }
    if (append) await fsp.appendFile(target, content, 'utf8')
    else await fsp.writeFile(target, content, 'utf8')
    const stat = await fsp.stat(target)
    return { path: target, bytes: stat.size }
  })

  /** 读取当前车辆文件夹里的一个文本文件（对比页加载数据文件用） */
  ipcMain.handle('veh:read', async (_event, { dir = '', filename = '' } = {}) => {
    if (!dir || !filename) throw new Error('未指定车辆目录或文件名')
    const target = path.join(safeResolve(dir), sanitize(filename))
    if (path.dirname(target) !== safeResolve(dir)) throw new Error('文件名非法')
    const content = await fsp.readFile(target, 'utf8')
    return { name: sanitize(filename), content }
  })

  /** 在系统文件管理器中打开车辆文件夹或其中的文件 */
  ipcMain.handle('veh:open', async (_event, { dir = '', filename = '' } = {}) => {
    if (!dir) throw new Error('未指定车辆目录')
    const target = filename ? path.join(safeResolve(dir), sanitize(filename)) : safeResolve(dir)
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
    return { ok: true }
  })

  /** 从车辆文件夹（默认）选择导入文件，内容一并返回给渲染层 */
  ipcMain.handle('veh:pick', async (_event, { dir = '' } = {}) => {
    const defaultPath = dir ? safeResolve(dir) : root
    const window = getWindow()
    const options = {
      title: '选择要导入的数据文件',
      defaultPath,
      properties: ['openFile'],
      filters: [
        { name: '数据文件', extensions: ['csv', 'txt', 'log'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return { canceled: true }
    const picked = result.filePaths[0]
    const content = await fsp.readFile(picked, 'utf8')
    return { canceled: false, path: picked, name: path.basename(picked), content }
  })
}

module.exports = { initVehicleFs, sanitize, folderName, safeResolve }
