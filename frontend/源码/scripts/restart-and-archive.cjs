/** 干净重启应用 → 连模拟设备收数 → 资产页立即存档 → 截图。 */
const { spawn } = require('node:child_process')
const crypto = require('node:crypto'), fs = require('node:fs'), net = require('node:net'), path = require('node:path')
const PORT = 9425
const EXE = path.join(__dirname, '..', 'release-judge-final', 'win-unpacked', 'EESIX.exe')
const SHOT = path.join(__dirname, '..', 'release-judge-final', 'verify-archive.png')
function wsConnect(url) {
  const m = url.match(/^ws:\/\/([^/:]+):(\d+)(\/.*)$/), [, h, p, pathname] = m
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: h, port: +p }), key = crypto.randomBytes(16).toString('base64')
    let hs = false, buf = Buffer.alloc(0), seq = 0
    const pend = new Map()
    s.once('error', reject)
    s.on('connect', () => s.write(`GET ${pathname} HTTP/1.1\r\nHost: ${h}:${p}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`))
    function frame(str) {
      const pl = Buffer.from(str), mk = crypto.randomBytes(4)
      let hd
      if (pl.length < 126) hd = Buffer.from([0x81, 0x80 | pl.length])
      else { hd = Buffer.alloc(4); hd[0] = 0x81; hd[1] = 0x80 | 126; hd.writeUInt16BE(pl.length, 2) }
      const mkd = Buffer.alloc(pl.length)
      for (let i = 0; i < pl.length; i++) mkd[i] = pl[i] ^ mk[i % 4]
      return Buffer.concat([hd, mk, mkd])
    }
    function send(o) { const id = ++seq; s.write(frame(JSON.stringify({ ...o, id }))); return new Promise(r => pend.set(id, r)) }
    s.on('data', c => {
      buf = Buffer.concat([buf, c])
      if (!hs) {
        const e = buf.indexOf('\r\n\r\n'); if (e < 0) return
        const hd = buf.slice(0, e).toString()
        if (!/101/.test(hd)) return reject(new Error(hd.split('\r\n')[0]))
        hs = true; buf = buf.slice(e + 4); resolve({ send, close: () => s.end() })
      }
      for (;;) {
        if (buf.length < 2) return
        let len = buf[1] & 0x7f, off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
        if (buf.length < off + len) return
        const op = buf[0] & 0x0f, pl = buf.slice(off, off + len).toString(); buf = buf.slice(off + len)
        if (op === 1) { try { const msg = JSON.parse(pl); if (msg.id && pend.has(msg.id)) { pend.get(msg.id)(msg.result); pend.delete(msg.id) } } catch {} }
      }
    })
  })
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitEndpoint(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const p = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()); if (p.find(x => x.type === 'page')) return } catch {}
    await sleep(300)
  }
  throw new Error('CDP not ready')
}
async function main() {
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '0' }
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS
  const child = spawn(EXE, [`--remote-debugging-port=${PORT}`], { env, stdio: 'ignore' })
  await waitEndpoint(PORT)
  const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then(r => r.json())
  const ws = await wsConnect(pages.find(p => p.type === 'page').webSocketDebuggerUrl)
  const call = (m, p = {}) => ws.send({ method: m, params: p })
  await call('Runtime.enable'); await sleep(2500)
  const click = async (txt) => call('Runtime.evaluate', { expression: `(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes(${JSON.stringify(txt)}));if(b&&!b.disabled){b.click();return true}return false})()`, returnByValue: true })

  // 探测 IndexedDB
  const probe = await call('Runtime.evaluate', { expression: `(async()=>{try{const r=await new Promise((res,rej)=>{const q=indexedDB.open('eesix-data',2);q.onerror=()=>rej('open:'+(q.error?.name||'?'));q.onsuccess=()=>{res('ok:'+[...q.result.objectStoreNames].join(','));q.result.close()}});return r}catch(e){return 'err:'+e}})()`, returnByValue: true, awaitPromise: true })
  console.log('IndexedDB:', probe.result.value)

  await call('Runtime.evaluate', { expression: `(()=>{const b=[...document.querySelectorAll('.rail-btn')].find(x=>x.title==='设备');if(b)b.click();return!!b})()` })
  await sleep(1200)
  console.log('WiFi/TCP:', (await click('WiFi / TCP')).result?.value)
  await sleep(500)
  console.log('启动模拟设备:', (await click('启动模拟设备')).result?.value)
  await sleep(900)
  console.log('建立连接:', (await click('建立 TCP 连接')).result?.value)
  await sleep(9000)
  // 切资产页存档
  await call('Runtime.evaluate', { expression: `(()=>{const b=[...document.querySelectorAll('.rail-btn')].find(x=>x.title==='资产');if(b)b.click();return!!b})()` })
  await sleep(1000)
  console.log('立即存档:', (await click('立即存档')).result?.value)
  await sleep(2500)
  const r = await call('Runtime.evaluate', { expression: `(()=>({head:document.querySelector('.storage-head')?.textContent?.trim(),nums:[...document.querySelectorAll('.storage-numbers b')].map(b=>b.textContent.trim()),notice:document.querySelector('.summary .small')?.textContent?.trim(),status:document.querySelector('.badge')?.textContent?.trim()}))()`, returnByValue: true })
  console.log('存档状态:', JSON.stringify(r.result.value, null, 2))
  const shot = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
  console.log('截图:', SHOT)
  ws.close()
  // 保持应用运行
  await new Promise(() => {})
}
main().catch(e => { console.error('失败:', e.message); process.exit(1) })
