/** 直接读 IndexedDB 与 localStorage，确认存档/快照各存了多少、为什么卡片是 0。 */
const crypto = require('node:crypto'), net = require('node:net'), path = require('node:path')
const PORT = 9425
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
async function main() {
  const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then(r => r.json())
  const page = pages.find(p => p.type === 'page')
  const ws = await wsConnect(page.webSocketDebuggerUrl)
  const call = (m, p = {}) => ws.send({ method: m, params: p })
  await call('Runtime.enable'); await sleep(300)
  const expr = `(async () => {
    const out = {};
    // localStorage 快照
    try { out.snapshotsLS = JSON.parse(localStorage.getItem('eesix.snapshots') || '[]').length; } catch(e){ out.snapshotsLS = 'err:'+e.message; }
    try { out.registriesLS = JSON.parse(localStorage.getItem('eesix.registry') || '[]').length; } catch(e){}
    // IndexedDB sessions
    out.idb = await new Promise((res) => {
      let req;
      try { req = indexedDB.open('eesix-data'); } catch(e) { return res('open threw: '+e.message); }
      req.onerror = (e) => { const err = req.error; res('open error: ' + (err ? (err.name + ': ' + err.message) : 'unknown') + ' | targetErr=' + (e.target.error?.name || '-')); };
      req.onsuccess = () => {
        const db = req.result;
        out.stores = [...db.objectStoreNames];
        if (!db.objectStoreNames.contains('sessions')) { db.close(); return res('no sessions store'); }
        try {
          const tx = db.transaction('sessions','readonly');
          const c = tx.objectStore('sessions').count();
          c.onsuccess = () => { const n = c.result; const g = tx.objectStore('sessions').getAll(); g.onsuccess=()=>{ out.samples=g.result.map(r=>({name:r.name,samples:r.samples,stored:r.storedBytes,auto:r.auto})); res(n); }; g.onerror=()=>res(n); };
          c.onerror = () => res('count error');
        } catch(e){ res('tx threw: '+e.message); }
      };
      req.onupgradeneeded = () => res('upgrade needed (fresh db)');
    });
    return JSON.stringify(out);
  })()`
  const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  console.log('存储诊断:', JSON.stringify(JSON.parse(r.result.value), null, 2))
  ws.close()
}
main().catch(e => { console.error('失败:', e.message); process.exit(1) })
