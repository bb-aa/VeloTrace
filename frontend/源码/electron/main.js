/**
 * Electron 主进程。
 *
 * 两件事最容易被忽略：
 *   1) 打包后用 file:// 加载 Vite 产物会被 CORS 拦掉（产物是 ES module），
 *      所以注册一个 app:// 自定义协议来伺服 dist 目录；
 *   2) 渲染进程用的是标准 Web Serial API，这里只负责放开 serial 权限，
 *      并接管 select-serial-port —— 浏览器原生选择器在 Electron 里不存在，
 *      改用系统对话框把端口列表呈现给用户。
 */
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const nodeNet = require('node:net')
const { app, BrowserWindow, dialog, ipcMain, net, protocol, session, shell } = require('electron')
const { initEmbeddedDb, closeEmbeddedDb } = require('./embedded-db.cjs')
const { initVehicleFs } = require('./vehicle-fs.cjs')

const DEV_URL = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5178'
const isDev = !app.isPackaged
const DIST_DIR = path.join(__dirname, '..', 'dist')

let mainWindow = null

// 必须在 ready 之前注册，否则 app:// 拿不到 fetch / 安全上下文能力
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
}])

function installAppProtocol() {
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url)
    const relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname)
    const target = path.join(DIST_DIR, relative)
    // 防止 ../ 穿越到 dist 之外
    if (!target.startsWith(DIST_DIR)) {
      return new Response('forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(target).toString())
  })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#edf2f6',
    title: '车辆测试与工程分析',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })

  mainWindow.webContents.setUserAgent(mainWindow.webContents.getUserAgent() + ' EESIX-GPS/0.1.0')
  mainWindow.once('ready-to-show', () => mainWindow.show())

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (isDev) {
    mainWindow.loadURL(DEV_URL)
  } else {
    mainWindow.loadURL('app://eesix/index.html')
  }

  const window = mainWindow
  let closeApproved = false
  let closeTimer = null
  function finishClose(ok) {
    clearTimeout(closeTimer)
    closeTimer = null
    if (!ok && dialog.showMessageBoxSync(window, {
      type: 'warning',
      message: '部分采集数据尚未确认写入磁盘。',
      buttons: ['继续等待', '退出'],
      defaultId: 0,
      cancelId: 0,
    }) !== 1) return
    closeApproved = true
    window.close()
  }
  function onCaptureReady(event, ok) {
    if (closeTimer && event.sender === window.webContents) finishClose(ok === true)
  }
  ipcMain.on('veh:close-ready', onCaptureReady)
  window.on('close', (event) => {
    if (closeApproved || window.webContents.isLoadingMainFrame()) return
    event.preventDefault()
    if (closeTimer) return
    closeTimer = setTimeout(() => finishClose(false), 5000)
    window.webContents.send('veh:flush-before-close')
  })
  window.on('closed', () => {
    clearTimeout(closeTimer)
    ipcMain.removeListener('veh:close-ready', onCaptureReady)
    mainWindow = null
  })
}

/** 串口选择：单个端口直接放行，多个端口用原生对话框选 */
function installSerialHandlers() {
  const target = session.defaultSession

  target.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission === 'serial' || permission === 'media' || permission === 'clipboard-read')
  })

  // 记住授权过的串口设备，避免每次都要重新确认
  target.setDevicePermissionHandler((details) => details.deviceType === 'serial')

  target.on('select-serial-port', (event, portList, webContents, callback) => {
    event.preventDefault()

    if (!portList.length) {
      callback('')
      return
    }
    if (portList.length === 1) {
      callback(portList[0].portId)
      return
    }

    const labels = portList.map((port) => {
      const name = port.displayName || port.portName || port.portId
      const vid = port.vendorId ? `VID:${String(port.vendorId).padStart(4, '0')}` : ''
      const pid = port.productId ? `PID:${String(port.productId).padStart(4, '0')}` : ''
      return [name, vid, pid].filter(Boolean).join('  ')
    })

    const window = BrowserWindow.fromWebContents(webContents) || mainWindow
    dialog.showMessageBox(window, {
      type: 'question',
      title: '选择串口设备',
      message: '检测到多个串口，请选择要连接的设备',
      detail: '选中的端口会授权给当前窗口使用。',
      buttons: [...labels, '取消'],
      cancelId: portList.length,
      noLink: true,
    }).then(({ response }) => {
      callback(response < portList.length ? portList[response].portId : '')
    }).catch(() => callback(''))
  })

  target.on('serial-port-added', () => {})
  target.on('serial-port-removed', () => {})
}

/* ------------------------------------------------------------------ */
/* WiFi / TCP 接入                                                     */
/* 渲染进程是浏览器环境，开不了裸 TCP socket，所以真正的 socket 由主进程   */
/* 持有，数据按行拆好后经 IPC 转给界面；界面看到的协议和串口完全一致。      */
/* ------------------------------------------------------------------ */

let tcpSocket = null          // 当前连接的 socket（客户端模式 / 服务端接受的连接）
let tcpServer = null          // 服务端模式的监听器
let lastCloseAt = 0           // 上次关闭连接的时间，用于断开后重连时等设备端释放
let tcpKeepAlive = false
let tcpLineBuffer = ''
let tcpBytesIn = 0
let tcpBytesOut = 0
let epathFrames = 0
let epathCrcFail = 0

/** 内置模拟设备：本进程起一个 TCP 服务端，按固定频率吐 IMU CSV 行，用于无硬件演示 */
let simServer = null
let simClient = null
let simTimer = null
let simT = 0

function emitTcpStatus() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const status = tcpServer
    ? (tcpSocket ? 'connected' : 'listening')
    : (tcpSocket ? 'connected' : reconnectTarget ? 'retrying' : 'idle')
  mainWindow.webContents.send('tcp:status', {
    status,
    error: '',
    mode: tcpServer ? 'server' : 'client',
    host: tcpSocket?.remoteAddress || '',
    port: tcpSocket?.remotePort || (tcpServer ? tcpServer.address()?.port : 0) || 0,
    bytesIn: tcpBytesIn,
    bytesOut: tcpBytesOut,
    format: tcpFormat,
    frames: epathFrames,
    crcFail: epathCrcFail,
  })
}

function emitTcpError(message) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('tcp:status', { status: 'error', error: message, bytesIn: tcpBytesIn, bytesOut: tcpBytesOut })
}

/* ePath 原始字节解析：从旧外发版移植，保持 192.168.4.1:8080 的既有行为 */
let epathBuffer = Buffer.alloc(0)
let tcpFormat = 'detect'
let epathScale = { acc: 2730, gyro: 16.384 }
let epathCount = 0
let retryTimer = null
let pendingSocket = null
let reconnectTarget = null
let lastUpdate = 0
let formatNotified = false
let epathWatchdog = null
const EPATH_STALL_MS = 4000

function startEpathStream(socket) {
  tcpFormat = 'epath'
  formatNotified = true
  emitTcpFormat('epath')
  const command = 'STREAM ON 1\n'
  socket.write(command)
  tcpBytesOut += command.length

  // 只有有效采样才延长等待时间。无效帧或状态行不算姿态数据。
  epathWatchdog = setTimeout(() => {
    if (tcpSocket !== socket) return
    epathWatchdog = null
    emitTcpError('ePath 姿态数据已停止，正在重新连接')
    socket.end()
    setTimeout(() => socket.destroy(), 150).unref()
  }, EPATH_STALL_MS).unref()
}

function epathCrc(buf) {
  let crc = 0xffff
  for (const byte of buf) {
    crc ^= byte << 8
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc
}

function tcpEmit(line) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tcp:line', line)
}

/** 通知渲染层当前是 ePath 二进制流，让它提前建好固定通道 */
function emitTcpFormat(format) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tcp:format', { format })
  }
}

function handleTcpData(chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
  const batch = []
  tcpBytesIn += buf.length
  if (Date.now() - lastUpdate > 500) {
    lastUpdate = Date.now()
    emitTcpStatus()
  }
  if (tcpFormat === 'text') return handleTcpText(buf.toString('utf8'))

  epathBuffer = Buffer.concat([epathBuffer, buf])
  if (tcpFormat === 'detect') {
    if (epathBuffer.length < 4) return
    if (epathBuffer.subarray(0, 4).toString() === '@EPA') {
      tcpFormat = 'epath'
    } else {
      tcpFormat = epathBuffer.subarray(0, 4).toString('ascii') === 'EPTH' || epathBuffer.readUInt16LE(0) === 0xaa55
        ? 'epath'
        : 'text'
    }
    if (tcpFormat === 'epath' && !formatNotified) {
      formatNotified = true
      emitTcpFormat('epath')
    }
    if (tcpFormat === 'text') {
      const text = epathBuffer.toString('utf8')
      epathBuffer = Buffer.alloc(0)
      return handleTcpText(text)
    }
  }

  while (epathBuffer.length >= 2) {
    // NMEA / GNSS 句子直接透传，渲染层按文本处理
    if (epathBuffer[0] === 36 || epathBuffer[0] === 35) {
      const end = epathBuffer.indexOf(10)
      if (end < 0 && epathBuffer.length < 160) break
      if (end > 0 && end < 160) {
        const sentence = epathBuffer.subarray(0, end).toString('latin1').trim()
        if (/^#GNSS,[0-9.,A-Za-z+-]+$/.test(sentence)
          || /^\$[A-Z]{2}(?:GGA|RMC),[0-9A-Z.,-]+\*[a-fA-F0-9]{2}$/.test(sentence)) {
          tcpEmit(sentence)
          epathBuffer = epathBuffer.subarray(end + 1)
          continue
        }
      }
    }

    // EPTH 头帧：携带加速度计 / 陀螺仪比例因子
    if (epathBuffer.length >= 4 && epathBuffer.subarray(0, 4).toString('ascii') === 'EPTH') {
      if (epathBuffer.length < 64) break
      const hdr = epathBuffer.subarray(0, 64)
      if (hdr.readUInt16LE(6) !== 64 || hdr.readUInt16LE(8) !== 56
        || hdr.readUInt16LE(4) !== 0x0100 || epathCrc(hdr.subarray(0, 62)) !== hdr.readUInt16LE(62)) {
        epathBuffer = epathBuffer.subarray(1)
        continue
      }
      const acc = hdr.readFloatLE(20)
      const gyro = hdr.readFloatLE(24)
      if (Number.isFinite(acc) && acc > 0) epathScale.acc = acc
      if (Number.isFinite(gyro) && gyro > 0) epathScale.gyro = gyro
      epathBuffer = epathBuffer.subarray(64)
      continue
    }

    if (epathBuffer.readUInt16LE(0) !== 0xaa55) {
      if (epathBuffer.length < 4 && 'EPTH'.startsWith(epathBuffer.toString('ascii'))) break
      epathBuffer = epathBuffer.subarray(1)
      continue
    }
    if (epathBuffer.length < 56) break

    const frame = epathBuffer.subarray(0, 56)
    if (frame[2] !== 1 || epathCrc(frame.subarray(0, 54)) !== frame.readUInt16LE(54)) {
      epathCrcFail++
      epathBuffer = epathBuffer.subarray(1)
      continue
    }
    epathFrames++

    // 抽帧标志由 STM32 决定，这里只解析有效帧
    if (frame[3] & 1) {
      epathWatchdog?.refresh()
      const values = [
        frame.readInt16LE(26) / 100,
        frame.readInt16LE(28) / 100,
        frame.readInt32LE(30) / 100,
        frame.readInt16LE(12) / epathScale.acc,
        frame.readInt16LE(14) / epathScale.acc,
        frame.readInt16LE(16) / epathScale.acc,
        frame.readInt16LE(18) / epathScale.gyro,
        frame.readInt16LE(20) / epathScale.gyro,
        frame.readInt16LE(22) / epathScale.gyro,
        frame.readInt16LE(24) / 100,
        frame[3] & 8 ? frame.readInt32LE(38) : NaN,
        frame[3] & 16 ? Math.min(1, Math.max(0, frame.readFloatLE(46))) * 125 : NaN,
      ]
      batch.push([frame.readUInt32LE(8), values])
      epathCount++
    }
    epathBuffer = epathBuffer.subarray(56)
    if (batch.length === 64) tcpEmit(batch.splice(0))
  }
  if (batch.length) tcpEmit(batch)
}

function handleTcpText(text) {
  tcpLineBuffer += text
  let index
  while ((index = tcpLineBuffer.indexOf('\n')) >= 0) {
    const line = tcpLineBuffer.slice(0, index).replace(/\r$/, '')
    tcpLineBuffer = tcpLineBuffer.slice(index + 1)
    if (line.trim()) tcpEmit(line)
  }
  if (tcpLineBuffer.length > 8192) {
    tcpEmit(tcpLineBuffer)
    tcpLineBuffer = ''
  }
}

function installTcpSocket(socket) {
  tcpSocket = socket
  epathBuffer = Buffer.alloc(0)
  tcpFormat = 'detect'
  epathCount = 0
  epathFrames = 0
  epathCrcFail = 0
  epathScale = { acc: 2730, gyro: 16.384 }
  tcpLineBuffer = ''
  formatNotified = false
  socket.on('data', (chunk) => {
    if (tcpSocket === socket && !socket.writableEnded) handleTcpData(chunk)
  })
  socket.on('error', (err) => {
    emitTcpError(`TCP 连接错误：${err.message}`)
  })
  socket.on('close', () => {
    if (tcpSocket !== socket) return
    clearTimeout(epathWatchdog)
    epathWatchdog = null
    tcpSocket = null
    retryWifi()
    emitTcpStatus()
  })
}

function retryWifi() {
  if (!tcpKeepAlive || !reconnectTarget || retryTimer) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (!reconnectTarget || !tcpKeepAlive || tcpSocket) return
    const socket = pendingSocket = nodeNet.createConnection(reconnectTarget)
    socket.setTimeout(4000, () => socket.destroy())
    socket.once('error', () => socket.destroy())
    socket.once('close', () => {
      if (pendingSocket === socket) {
        pendingSocket = null
        retryWifi()
      }
    })
    socket.once('connect', () => {
      if (pendingSocket !== socket) return socket.destroy()
      pendingSocket = null
      socket.setTimeout(0)
      installTcpSocket(socket)
      startEpathStream(socket)
      emitTcpStatus()
    })
  }, 2500)
}

function closeTcp() {
  clearTimeout(epathWatchdog)
  epathWatchdog = null
  lastCloseAt = Date.now()
  reconnectTarget = null
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (pendingSocket) {
    try { pendingSocket.destroy() } catch { /* ignore */ }
    pendingSocket = null
  }
  tcpKeepAlive = false
  tcpLineBuffer = ''
  epathBuffer = Buffer.alloc(0)
  tcpFormat = 'detect'
  if (tcpSocket) {
    // 优雅关闭：先发 FIN 让设备端释放连接，再兜底销毁。
    // 直接 destroy() 会发 RST，部分设备固件不会立刻清掉旧连接，导致重启后连不上。
    try {
      if (!tcpSocket.destroyed) tcpSocket.end()
    } catch { /* ignore */ }
    const dying = tcpSocket
    setTimeout(() => { try { dying.destroy() } catch { /* ignore */ } }, 150).unref?.()
    tcpSocket = null
  }
  if (tcpServer) {
    try { tcpServer.close() } catch { /* ignore */ }
    tcpServer = null
  }
  emitTcpStatus()
}

function stopSimDevice() {
  if (simTimer) { clearInterval(simTimer); simTimer = null }
  if (simClient) { try { simClient.destroy() } catch { /* ignore */ } simClient = null }
  if (simServer) { try { simServer.close() } catch { /* ignore */ } simServer = null }
}

/** 模拟 MPU6050 报文，和渲染层的演示数据算法一致 */
function simImuFrame(t) {
  const roll = 12 * Math.sin(t * 0.73) + 3.5 * Math.sin(t * 2.1)
  const pitch = 8 * Math.sin(t * 1.04 + 1.4) + 2 * Math.sin(t * 3.5)
  const yaw = 180 + 40 * Math.sin(t * 0.31)
  const ax = 0.18 * Math.sin(t * 1.3)
  const ay = 0.12 * Math.cos(t * 1.1)
  const az = 1 + 0.06 * Math.sin(t * 2.2)
  const gx = 24 * Math.sin(t * 1.7)
  const gy = 16 * Math.cos(t * 1.4 + 0.6)
  const gz = 9 * Math.sin(t * 0.9 + 1.2)
  const temp = 36 + 1.8 * Math.sin(t * 0.08)
  return [roll, pitch, yaw, ax, ay, az, gx, gy, gz, temp]
}

function installTcpHandlers() {
  ipcMain.handle('tcp:connect', async (_event, options = {}) => {
    const { mode = 'client', host = '127.0.0.1', port = 9000 } = options
    const portNum = Number(port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error('端口必须是 1–65535 的整数')
    }
    closeTcp()
    tcpKeepAlive = true
    tcpBytesIn = 0
    tcpBytesOut = 0

    // 断开后立刻重连时，等旧连接彻底释放（设备端多是单连接，需要时间清掉）。
    // 关键：不能只看「当前是否还有 socket」——断开后 socket 已置空，但设备端
    // 可能还没释放旧连接，第二次重连就会被拒。这里按距上次关闭的时间等待。
    const sinceClose = Date.now() - lastCloseAt
    if (sinceClose < 800) {
      await new Promise((resolve) => setTimeout(resolve, 800 - sinceClose))
    }

    if (mode === 'client') {
      return await new Promise((resolve, reject) => {
        const socket = nodeNet.createConnection({ host, port: portNum })
        let settled = false
        const connTimer = setTimeout(() => {
          if (settled) return
          settled = true
          try { socket.destroy() } catch { /* ignore */ }
          reject(new Error('连接超时（8 秒），请确认已连上 192.168.4.1 热点且设备已开机'))
        }, 8000)
        // 保留原始字节：ePath 设备发的是二进制帧，不是文本行
        const onError = (err) => {
          clearTimeout(connTimer)
          if (!settled) { settled = true; reject(new Error(`连接 ${host}:${portNum} 失败：${err.message}`)) }
          else emitTcpError(err.message)
        }
        socket.once('error', onError)
        socket.once('connect', () => {
          clearTimeout(connTimer)
          settled = true
          socket.removeListener('error', onError)
          installTcpSocket(socket)
          // 原版行为：连上 ePath 设备后立即请求开启数据流，并记住地址用于断线重连
          if (String(host).trim() === '192.168.4.1' && portNum === 8080) {
            reconnectTarget = { host, port: portNum }
            startEpathStream(socket)
          }
          emitTcpStatus()
          resolve({ label: `${host}:${portNum}`, mode })
        })
      })
    }

    // 服务端模式：监听端口，等设备主动连入
    return await new Promise((resolve, reject) => {
      const server = nodeNet.createServer((socket) => {
        if (tcpSocket && !tcpSocket.destroyed) { socket.destroy(); return }
        installTcpSocket(socket)
        emitTcpStatus()
      })
      server.once('error', (err) => {
        reject(new Error(`监听端口 ${portNum} 失败：${err.message}`))
      })
      server.listen(portNum, () => {
        tcpServer = server
        emitTcpStatus()
        resolve({ label: `:${portNum}`, mode })
      })
    })
  })

  ipcMain.handle('tcp:disconnect', async () => {
    closeTcp()
    return { ok: true }
  })

  ipcMain.handle('tcp:send', async (_event, { text = '', hex = false, appendNewline = true } = {}) => {
    if (!tcpSocket || tcpSocket.destroyed) throw new Error('TCP 未连接')
    let payload
    if (hex) {
      const clean = String(text).replace(/0x/gi, '').replace(/[\s,]+/g, '')
      if (!clean) return 0
      if (/[^0-9a-fA-F]/.test(clean)) throw new Error('HEX 报文含非法字符')
      const padded = clean.length % 2 ? `0${clean}` : clean
      payload = Buffer.from(padded, 'hex')
    } else {
      payload = Buffer.from(appendNewline ? `${text}\r\n` : text, 'utf8')
    }
    if (!payload.length) return 0
    await new Promise((resolve, reject) => {
      tcpSocket.write(payload, (err) => (err ? reject(err) : resolve()))
    })
    tcpBytesOut += payload.length
    emitTcpStatus()
    return payload.length
  })

  ipcMain.handle('tcp:sim-start', async (_event, { port = 9100 } = {}) => {
    const portNum = Number(port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error('模拟设备端口必须是 1–65535 的整数')
    }
    stopSimDevice()
    return await new Promise((resolve, reject) => {
      const server = nodeNet.createServer((socket) => {
        simClient = socket
        // 先发一行表头，让界面按 IMU 通道名建轨，姿态面板才能正确识别
        socket.write('横滚角,俯仰角,偏航角,加速度X,加速度Y,加速度Z,角速度X,角速度Y,角速度Z,IMU温度\n')
        socket.on('close', () => { if (simClient === socket) simClient = null })
        socket.on('error', () => {})
      })
      server.once('error', (err) => reject(new Error(`模拟设备端口 ${portNum} 被占用：${err.message}`)))
      server.listen(portNum, '127.0.0.1', () => {
        simServer = server
        simT = 0
        simTimer = setInterval(() => {
          simT += 0.02
          const line = simImuFrame(simT).map((v, i) => (i < 3 ? v.toFixed(2) : i < 6 ? v.toFixed(3) : v.toFixed(1))).join(',')
          if (simClient && !simClient.destroyed) simClient.write(`${line}\n`)
        }, 20)
        resolve({ port: portNum })
      })
    })
  })

  ipcMain.handle('tcp:sim-stop', async () => {
    stopSimDevice()
    return { ok: true }
  })

  ipcMain.handle('tcp:status', async () => {
    emitTcpStatus()
    return { status: tcpSocket ? 'connected' : tcpServer ? 'listening' : 'idle' }
  })
}

app.whenReady().then(async () => {
  app.setAppUserModelId('com.eesix.vehicle')
  installAppProtocol()
  installSerialHandlers()
  installTcpHandlers()
  // 车辆档案文件夹：exe 同级「车辆信息」目录，建好 IPC 供界面调用
  initVehicleFs()
  // 内嵌数据库：打开随包分发的 eesix.db（app.asar 内），失败不阻塞窗口
  await initEmbeddedDb()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  closeTcp()
  stopSimDevice()
  closeEmbeddedDb()
  if (process.platform !== 'darwin') app.quit()
})
