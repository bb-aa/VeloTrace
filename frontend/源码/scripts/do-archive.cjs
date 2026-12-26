/**
 * 连到运行中的应用（CDP 9425）：资产页载入演示会话 → 立即存档 → 存为快照 → 截图。
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const PORT = 9425
const SHOT = path.join(__dirname, '..', 'release-judge-final', 'verify-archive.png')

function wsConnect(url) {
  const m = url.match(/^ws:\/\/([^/:]+):(\d+)(\/.*)$/)
  const [, host, port, pathname] = m
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: Number(port) })
    const key = crypto.randomBytes(16).toString('base64')
    let handshake = false, buffer = Buffer.alloc(0), seq = 0
    const pending = new Map()
    socket.once('error', reject)
    socket.on('connect', () => socket.write(
      `GET ${pathname} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`))
    function frame(str) {
      const payload = Buffer.from(str), mask = crypto.randomBytes(4)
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
        handshake = true; buffer = buffer.slice(end + 4)
        resolve({ send, close: () => socket.end() })
      }
      for (;;) {
        if (buffer.length < 2) return
        let len = buffer[1] & 0x7f, off = 2
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); off = 4 }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); off = 10 }
        if (buffer.length < off + len) return
        const opcode = buffer[0] & 0x0f
        const payload = buffer.slice(off, off + len).toString()
        buffer = buffer.slice(off + len)
        if (opcode === 1) {
          try { const msg = JSON.parse(payload); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id) } } catch {}
        }
      }
    })
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function main() {
  const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json())
  const page = pages.find((p) => p.type === 'page')
  const ws = await wsConnect(page.webSocketDebuggerUrl)
  const call = (method, params = {}) => ws.send({ method, params })
  await call('Runtime.enable')
  await sleep(400)

  const click = async (text) => call('Runtime.evaluate', { expression: `
    (() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes(${JSON.stringify(text)})); if (b && !b.disabled) { b.click(); return true; } return false; })()` , returnByValue: true })

  // 资产页有"演示会话"按钮吗？没有就先去设备页载入演示会话
  console.log('载入演示会话:', JSON.stringify((await click('演示会话')).result?.value))
  await sleep(1500)
  console.log('立即存档:', JSON.stringify((await click('立即存档')).result?.value))
  await sleep(1500)
  console.log('存为对比快照:', JSON.stringify((await click('存为对比快照')).result?.value))
  await sleep(1200)

  const result = await call('Runtime.evaluate', {
    expression: `(() => {
      const nums = [...document.querySelectorAll('.storage-numbers b')].map(b => b.textContent.trim());
      const head = document.querySelector('.storage-head')?.textContent?.trim();
      const notice = [...document.querySelectorAll('.notice, .summary .small')].map(x=>x.textContent.trim()).filter(Boolean);
      const rows = document.querySelectorAll('.grid tbody tr').length;
      return JSON.stringify({ head, nums, notice, rows });
    })()`, returnByValue: true })
  console.log('存档状态:', JSON.stringify(JSON.parse(result.result.value), null, 2))

  const shot = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
  console.log('截图:', SHOT)
  ws.close()
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1) })
