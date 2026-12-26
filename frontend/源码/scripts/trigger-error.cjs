/**
 * 连到正在运行的应用（CDP 9425），制造"端口占用"异常：
 * 断开连接 → 切服务端模式 → 端口填 9100（已被模拟设备占用）→ 连接 → 截图红色错误条。
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const PORT = 9425
const SHOT = path.join(__dirname, '..', 'release-judge-final', 'sim-data-error.png')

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
async function main() {
  const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json())
  const page = pages.find((p) => p.type === 'page')
  if (!page) throw new Error('应用未运行或 CDP 不可用')
  const ws = await wsConnect(page.webSocketDebuggerUrl)
  const call = (method, params = {}) => ws.send({ method, params })
  await call('Runtime.enable')
  await sleep(500)

  // 1. 断开当前连接（若有）
  await call('Runtime.evaluate', { expression: `
    (() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '断开');
      if (btn && !btn.disabled) btn.click();
      return !!btn;
    })()` })
  await sleep(800)

  // 2. 确保客户端模式（原生 setter + change 事件，触发 Vue v-model）
  await call('Runtime.evaluate', { expression: `
    (() => {
      const sel = document.querySelector('select');
      if (!sel) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'client');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return sel.value;
    })()` })
  await sleep(600)

  // 3. 端口填 59999（无人监听，连接必被拒绝）
  await call('Runtime.evaluate', { expression: `
    (() => {
      const inputs = [...document.querySelectorAll('input[type=number]')];
      const portInput = inputs.find(i => !i.disabled);
      if (!portInput) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(portInput, '59999');
      portInput.dispatchEvent(new Event('input', { bubbles: true }));
      return portInput.value;
    })()` })
  await sleep(600)

  // 4. 点建立 TCP 连接 → 应触发端口占用错误
  await call('Runtime.evaluate', { expression: `
    (() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('建立 TCP 连接'));
      if (btn && !btn.disabled) btn.click();
      return !!btn;
    })()` })
  await sleep(2000)

  const result = await call('Runtime.evaluate', {
    expression: `(() => {
      const err = document.querySelector('.alert.error');
      const badge = document.querySelector('.badge')?.textContent?.trim();
      const notice = document.querySelector('.notice')?.textContent?.trim();
      return JSON.stringify({ error: err ? err.textContent.trim() : null, badge, notice });
    })()`,
    returnByValue: true,
  })
  console.log('异常状态:', JSON.stringify(JSON.parse(result.result.value), null, 2))

  const shot = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
  console.log('截图:', SHOT)
  ws.close()
}
main().catch((e) => { console.error('制造异常失败:', e.message); process.exit(1) })
