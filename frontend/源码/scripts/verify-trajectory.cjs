/**
 * 端到端验证「轨迹图」页：启动应用 → 载入演示会话 → 切到轨迹图 → 等绘制
 * → 检查 Canvas 有像素、统计卡片有值、XY 通道已选 → 截图。
 */
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const EXE = process.argv[2] || path.join(__dirname, '..', 'release-judge-final', 'win-unpacked', 'EESIX.exe')
const SHOT = path.join(__dirname, '..', 'release-judge-final', 'verify-trajectory.png')
const PORT = 9427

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

    // 先用 URL 载入演示会话（?demo=1），等数据灌入
    await call('Runtime.evaluate', { expression: `location.href='app://eesix/index.html?demo=1'` })
    await sleep(4000)

    // 切到轨迹图页
    await call('Runtime.evaluate', { expression: `
      (() => {
        const btn = [...document.querySelectorAll('.rail-btn')].find(b => b.title === '轨迹图');
        if (btn) btn.click();
        return !!btn;
      })()` })
    await sleep(2500)

    const result = await call('Runtime.evaluate', {
      expression: `(() => {
        const canvas = document.querySelector('.stage canvas');
        let painted = false;
        if (canvas) {
          const ctx = canvas.getContext('2d');
          const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 3; i < d.length; i += 4) { if (d[i] > 0) { painted = true; break } }
        }
        const selects = [...document.querySelectorAll('.pick select')].map(s => s.value);
        const options = [...document.querySelectorAll('.pick select')].map(s => s.options.length);
        const kvs = [...document.querySelectorAll('.kv dt')].map((dt,i) => dt.textContent.trim() + '=' +
          document.querySelectorAll('.kv dd')[i]?.textContent.trim());
        const title = document.querySelector('.page-title')?.textContent?.trim();
        const badge = document.querySelector('.badge')?.textContent?.trim();
        const hero = document.querySelector('.hero-value')?.textContent?.trim();
        const metrics = [...document.querySelectorAll('.metric')].map(m => m.querySelector('.m-label')?.textContent.trim() + '=' + m.querySelector('.m-value')?.textContent.trim());
        const legend = document.querySelector('.stage-legend')?.textContent?.trim();
        return JSON.stringify({ title, painted, selects, options, kvs, badge, hero, metrics, legend });
      })()`,
      returnByValue: true,
    })
    console.log('轨迹图验证:', JSON.stringify(JSON.parse(result.result.value), null, 2))

    const shot = await call('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
    console.log('截图:', SHOT)
  } finally {
    ws?.close()
    child.kill()
  }
}
main().catch((e) => { console.error('验证失败:', e.message); process.exit(1) })
