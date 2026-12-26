/**
 * 一次性收尾脚本：
 *  1) 启动已打包的 EESIX.exe，通过 CDP 删除验证残留的 eesix.lastTcpConnect；
 *  2) 优雅退出让 localStorage(leveldb) 正常落盘；
 *  3) 重启读取该 key 确认为空，并顺带做一次干净状态渲染检查。
 */
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const EXE = process.argv[2] || 'C:/Users/29549/Desktop/EESIX-ePath-50Hz/EESIX.exe'
const PORT = 9412
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function wsConnect(url) {
  const m = url.match(/^ws:\/\/([^/:]+):(\d+)(\/.*)$/)
  if (!m) throw new Error('bad ws url: ' + url)
  const [, host, port, pathname] = m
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
    function close() { socket.end() }
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!handshaked) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = buffer.slice(0, end).toString()
        if (!/101/.test(head)) return reject(new Error('handshake failed: ' + head.split('\r\n')[0]))
        handshaked = true
        buffer = buffer.slice(end + 4)
        resolve({ send, close, onMessage: (fn) => listeners.push(fn) })
      }
      for (;;) {
        if (buffer.length < 2) return
        const opcode = buffer[0] & 0x0f
        const masked = (buffer[1] & 0x80) !== 0
        let length = buffer[1] & 0x7f
        let offset = 2
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4 }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10 }
        const maskLen = masked ? 4 : 0
        if (buffer.length < offset + maskLen + length) return
        let payload = buffer.slice(offset + maskLen, offset + maskLen + length)
        if (masked) {
          const mask = buffer.slice(offset, offset + 4)
          payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))
        }
        buffer = buffer.slice(offset + maskLen + length)
        if (opcode === 0x1) listeners.forEach((fn) => fn(payload.toString()))
        if (opcode === 0x8) { socket.end(); return }
      }
    })
    function send(text) {
      const payload = Buffer.from(text)
      const mask = crypto.randomBytes(4)
      let header
      if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length])
      else if (payload.length < 65536) {
        header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2)
      } else {
        header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0x80 | 127
        header.writeUInt32BE(0, 2); header.writeUInt32BE(payload.length, 6)
      }
      const masked = Buffer.alloc(payload.length)
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4]
      socket.write(Buffer.concat([header, mask, masked]))
    }
  })
}

function makeClient(ws) {
  let id = 1
  const pending = new Map()
  ws.onMessage((text) => {
    const msg = JSON.parse(text)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  })
  return (method, params = {}) => new Promise((resolve, reject) => {
    const n = id++
    pending.set(n, { resolve, reject })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
}

async function waitForEndpoint(port, timeout = 30000) {
  const started = Date.now()
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page')
      if (page) return page
    } catch { /* 未就绪 */ }
    if (Date.now() - started > timeout) throw new Error('等待调试端口超时')
    await sleep(400)
  }
}

function launch() {
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  return spawn(EXE, [`--remote-debugging-port=${PORT}`], { env, stdio: 'ignore' })
}

async function gracefulClose(child, call, ws) {
  try { await call('Browser.close') } catch { /* 兜底 */ }
  await sleep(600)
  ws?.close()
  if (child.exitCode === null) child.kill()
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    sleep(5000),
  ])
}

async function main() {
  if (!fs.existsSync(EXE)) throw new Error('找不到 exe: ' + EXE)

  // ---- 阶段 1：删除残留配置 + 优雅退出 ----
  let child = launch()
  let ws
  try {
    const page = await waitForEndpoint(PORT)
    ws = await wsConnect(page.webSocketDebuggerUrl)
    const call = makeClient(ws)
    await call('Runtime.enable')
    await sleep(1200)
    const r = await call('Runtime.evaluate', {
      expression: `(() => {
        const before = localStorage.getItem('eesix.lastTcpConnect');
        localStorage.removeItem('eesix.lastTcpConnect');
        const after = localStorage.getItem('eesix.lastTcpConnect');
        return JSON.stringify({ before, after });
      })()`,
      returnByValue: true,
    })
    console.log('清理:', r.result.value)
    await sleep(1500) // 等待 leveldb 落盘
    await gracefulClose(child, call, ws)
    ws = null
  } finally {
    ws?.close()
    if (child.exitCode === null) child.kill()
  }

  // ---- 阶段 2：重启验证配置为空 + 干净渲染 ----
  child = launch()
  let ws2
  try {
    const page = await waitForEndpoint(PORT)
    ws2 = await wsConnect(page.webSocketDebuggerUrl)
    const call = makeClient(ws2)
    await call('Runtime.enable')
    await sleep(3000)
    const r = await call('Runtime.evaluate', {
      expression: `(() => {
        const canvas = document.querySelector('.chart-canvas');
        let painted = false;
        if (canvas) {
          const ctx = canvas.getContext('2d');
          const d = ctx.getImageData(0, 0, canvas.width, Math.min(200, canvas.height)).data;
          for (let i = 3; i < d.length; i += 4) { if (d[i] > 0) { painted = true; break } }
        }
        return JSON.stringify({
          lastTcpConnect: localStorage.getItem('eesix.lastTcpConnect'),
          rail: document.querySelectorAll('.rail-btn').length,
          title: document.querySelector('.page-title')?.textContent?.trim(),
          painted,
        });
      })()`,
      returnByValue: true,
    })
    console.log('重启验证:', r.result.value)
    await gracefulClose(child, call, ws2)
    ws2 = null
  } finally {
    ws2?.close()
    if (child.exitCode === null) child.kill()
  }
}

main().catch((e) => { console.error('清理脚本失败:', e.message); process.exit(1) })
