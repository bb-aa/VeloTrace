/**
 * 端到端验证：启动打包应用 → 切到设备页 → 选 WiFi/TCP → 启动模拟设备 → 连接
 * → 等待数据 → 检查通道数与 IMU 读数 → 截图。验证完自动退出。
 */
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const EXE = process.argv[2] || path.join(__dirname, '..', 'release-wifi', 'win-unpacked', 'EESIX.exe')
const SHOT = path.join(__dirname, '..', 'release-wifi', 'verify-tcp.png')
const PORT = 9423

function wsConnect(url) {
  const m = url.match(/^ws:\/\/([^/:]+):(\d+)(\/.*)$/)
  const [, host, port, pathname] = m
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: Number(port) })
    const key = crypto.randomBytes(16).toString('base64')
    let handshake = false
    let buffer = Buffer.alloc(0)
    let seq = 0
    const pending = new Map()
    socket.once('error', reject)
    socket.on('connect', () => socket.write(
      `GET ${pathname} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`))
    function frame(str) {
      const payload = Buffer.from(str)
      const mask = crypto.randomBytes(4)
      let head
      if (payload.length < 126) head = Buffer.from([0x81, 0x80 | payload.length])
      else { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 0x80 | 126; head.writeUInt16BE(payload.length, 2) }
      const masked = Buffer.alloc(payload.length)
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4]
      return Buffer.concat([head, mask, masked])
    }
    function send(obj) {
      const id = ++seq
      socket.write(frame(JSON.stringify({ ...obj, id })))
      return new Promise((res) => pending.set(id, res))
    }
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!handshake) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = buffer.slice(0, end).toString()
        if (!/101/.test(head)) return reject(new Error(head.split('\r\n')[0]))
        handshake = true
        buffer = buffer.slice(end + 4)
        resolve({ send, close: () => socket.end() })
      }
      for (;;) {
        if (buffer.length < 2) return
        let len = buffer[1] & 0x7f
        let off = 2
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); off = 4 }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); off = 10 }
        if (buffer.length < off + len) return
        const opcode = buffer[0] & 0x0f
        const payload = buffer.slice(off, off + len).toString()
        buffer = buffer.slice(off + len)
        if (opcode === 1) {
          try {
            const msg = JSON.parse(payload)
            if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id) }
          } catch { /* ignore */ }
        }
      }
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitEndpoint(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json())
      const page = pages.find((p) => p.type === 'page')
      if (page) return page
    } catch { /* not up */ }
    await sleep(300)
  }
  throw new Error('CDP endpoint not ready')
}

async function main() {
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  const child = spawn(EXE, [`--remote-debugging-port=${PORT}`], { env, stdio: 'ignore' })
  let ws
  try {
    const page = await waitEndpoint(PORT)
    ws = await wsConnect(page.webSocketDebuggerUrl)
    const call = (method, params = {}) => ws.send({ method, params })
    await call('Runtime.enable')
    await sleep(3000)

    // 切到设备页：点击导航里标题为「设备」的按钮
    await call('Runtime.evaluate', { expression: `
      (() => {
        const btn = [...document.querySelectorAll('.rail-btn')].find(b => b.title === '设备');
        if (btn) btn.click();
        return !!btn;
      })()` })
    await sleep(1500)
    // 切到 WiFi/TCP：点击文本为 "WiFi / TCP" 的按钮
    await call('Runtime.evaluate', { expression: `
      (() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('WiFi'));
        if (btn) btn.click();
        return !!btn;
      })()` })
    await sleep(600)
    // 启动模拟设备
    await call('Runtime.evaluate', { expression: `
      (() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('启动模拟设备'));
        if (btn) btn.click();
        return !!btn;
      })()` })
    await sleep(1000)
    // 建立 TCP 连接
    await call('Runtime.evaluate', { expression: `
      (() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('建立 TCP 连接'));
        if (btn) btn.click();
        return !!btn;
      })()` })
    await sleep(4000)

    const result = await call('Runtime.evaluate', {
      expression: `(() => {
        const btns = [...document.querySelectorAll('button')].map(b => b.textContent.trim());
        const dds = [...document.querySelectorAll('.kv dd')].map(d => d.textContent.trim());
        const chans = document.querySelectorAll('.channel').length;
        const status = document.querySelector('.badge')?.textContent?.trim();
        const angles = [...document.querySelectorAll('.angle-value')].map(a => a.textContent.trim());
        const hasImu = [...document.querySelectorAll('.badge')].some(b => b.textContent.trim() === '在线');
        const globals = {
          bridge: !!window.tcpBridge,
          bridgeAvail: window.tcpBridge?.available === true,
        };
        return JSON.stringify({ btns: btns.slice(0, 24), dds, chans, status, angles, hasImu, globals });
      })()`,
      returnByValue: true,
    })
    console.log('验证状态:', JSON.stringify(JSON.parse(result.result.value), null, 2))

    const shot = await call('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
    console.log('截图:', SHOT)
  } finally {
    ws?.close()
    child.kill()
  }
}
main().catch((e) => { console.error('验证失败:', e.message); process.exit(1) })
