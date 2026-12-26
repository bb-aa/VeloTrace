/**
 * 打包冒烟测试：启动已打包的 EESIX.exe，通过 CDP 检查页面是否真的渲染出来，
 * 并截一张图。用来确认 app:// 协议、asar 路径、前端资源都正常。
 *
 * 用法：node scripts/smoke-test.cjs [exe路径] [截图输出路径]
 */
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const EXE = process.argv[2] || path.join(__dirname, '..', 'release', 'win-unpacked', 'EESIX.exe')
const SHOT = process.argv[3] || path.join(__dirname, '..', 'release', 'smoke.png')
const PORT = 9411

/* ---------------- 极简 WebSocket 客户端（够 CDP 用） ---------------- */

function wsConnect(url) {
  const match = url.match(/^ws:\/\/([^/:]+):(\d+)(\/.*)$/)
  if (!match) throw new Error(`bad ws url: ${url}`)
  const [, host, port, pathname] = match

  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: Number(port) })
    const key = crypto.randomBytes(16).toString('base64')
    let handshaked = false
    let buffer = Buffer.alloc(0)
    const listeners = []

    socket.once('error', reject)
    socket.on('connect', () => {
      socket.write(
        `GET ${pathname} HTTP/1.1\r\nHost: ${host}:${port}\r\n`
        + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      )
    })

    function onMessage(fn) { listeners.push(fn) }
    function close() { socket.end() }

    socket.on('data', handleData)
    function handleData(chunk) {
      buffer = Buffer.concat([buffer, chunk])
      if (!handshaked) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = buffer.slice(0, end).toString()
        if (!/101/.test(head)) { reject(new Error(`handshake failed: ${head.split('\r\n')[0]}`)); return }
        handshaked = true
        buffer = buffer.slice(end + 4)
        resolve({ socket, send, close, onMessage })
      }
      for (;;) {
        if (buffer.length < 2) return
        const opcode = buffer[0] & 0x0f
        const masked = (buffer[1] & 0x80) !== 0
        let length = buffer[1] & 0x7f
        let offset = 2
        if (length === 126) {
          if (buffer.length < 4) return
          length = buffer.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (buffer.length < 10) return
          length = Number(buffer.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (buffer.length < offset + maskLen + length) return
        let payload = buffer.slice(offset + maskLen, offset + maskLen + length)
        if (masked) {
          const mask = buffer.slice(offset, offset + 4)
          payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]))
        }
        buffer = buffer.slice(offset + maskLen + length)
        if (opcode === 0x1) listeners.forEach((fn) => fn(payload.toString()))
        if (opcode === 0x8) { socket.end(); return }
      }
    }

    function send(text) {
      const payload = Buffer.from(text)
      const mask = crypto.randomBytes(4)
      let header
      if (payload.length < 126) {
        header = Buffer.from([0x81, 0x80 | payload.length])
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x81
        header[1] = 0x80 | 126
        header.writeUInt16BE(payload.length, 2)
      } else {
        header = Buffer.alloc(10)
        header[0] = 0x81
        header[1] = 0x80 | 127
        header.writeUInt32BE(0, 2)
        header.writeUInt32BE(payload.length, 6)
      }
      const masked = Buffer.alloc(payload.length)
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4]
      socket.write(Buffer.concat([header, mask, masked]))
    }
  })
}

/* ---------------- CDP 调用 ---------------- */

function makeClient(ws) {
  let nextId = 1
  const pending = new Map()
  ws.onMessage((text) => {
    const message = JSON.parse(text)
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
    }
  })
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForEndpoint(port, timeout = 30000) {
  const started = Date.now()
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await response.json()
      const page = targets.find((item) => item.type === 'page')
      if (page) return page
    } catch {
      /* 还没起来 */
    }
    if (Date.now() - started > timeout) throw new Error('等待调试端口超时')
    await sleep(400)
  }
}

async function main() {
  if (!fs.existsSync(EXE)) throw new Error(`找不到可执行文件：${EXE}`)

  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS

  const child = spawn(EXE, [`--remote-debugging-port=${PORT}`], { env, stdio: 'ignore' })

  let ws
  try {
    const page = await waitForEndpoint(PORT)
    console.log(`页面 URL: ${page.url}`)
    console.log(`页面标题: ${page.title}`)

    ws = await wsConnect(page.webSocketDebuggerUrl)
    const call = makeClient(ws)
    await call('Runtime.enable')
    await sleep(3500)

    const result = await call('Runtime.evaluate', {
      expression: `(() => {
        const rail = document.querySelectorAll('.rail-btn').length;
        const canvas = document.querySelector('.chart-canvas');
        let painted = false;
        if (canvas) {
          const ctx = canvas.getContext('2d');
          const data = ctx.getImageData(0, 0, canvas.width, Math.min(200, canvas.height)).data;
          for (let i = 3; i < data.length; i += 4) { if (data[i] > 0) { painted = true; break } }
        }
        return JSON.stringify({
          rail, painted,
          title: document.querySelector('.page-title')?.textContent?.trim(),
          serial: 'serial' in navigator,
          channels: document.querySelectorAll('.channel').length,
          errors: window.__errors || 0,
        });
      })()`,
      returnByValue: true,
    })
    const info = JSON.parse(result.result.value)
    console.log('渲染检查:', JSON.stringify(info))

    const shot = await call('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
    console.log(`截图已保存: ${SHOT}`)

    const ok = info.rail >= 12 && info.title && info.serial
    console.log(ok ? '冒烟测试通过' : '冒烟测试未通过')
    process.exitCode = ok ? 0 : 1
  } finally {
    ws?.close()
    child.kill()
  }
}

main().catch((error) => {
  console.error('冒烟测试失败:', error.message)
  process.exit(1)
})
