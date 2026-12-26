/**
 * 内嵌数据库：随安装包分发的 SQLite 单文件库（database/eesix.db）。
 *
 * 打包时 database/eesix.db 被写进 app.asar，程序启动后：
 *   1) 从 app.asar 里读出内嵌的 eesix.db；
 *   2) 首次启动释放一份可写副本到用户目录（userData/eesix.db）；
 *   3) 用 sql.js（WASM 版 SQLite，免原生编译）打开这份副本；
 *   4) 通过 IPC 向界面提供只读查询与「恢复内置副本」能力。
 *
 * 主进程是 CommonJS（见 electron/package.json），sql.js 直接 require 即可。
 */
const fs = require('node:fs')
const path = require('node:path')
const { app, ipcMain } = require('electron')

const MAX_ROWS = 500
const SQLITE_MAGIC = 'SQLite format 3\0'

let SQL = null          // sql.js 模块
let db = null           // 当前打开的 SQL.Database
let initError = ''      // 初始化失败原因（界面展示用）
let embeddedPath = ''   // app.asar 内的库路径
let runtimePath = ''    // 用户目录里的可写副本

/** 只在只读语义下放行的语句开头 */
const READONLY_HEADS = new Set(['select', 'with', 'pragma', 'explain', 'values'])

function resolveSqlJsDir() {
  let dir = path.dirname(require.resolve('sql.js'))
  // asarUnpack 之后实际文件在 app.asar.unpacked，优先用解包目录
  if (dir.includes('app.asar')) {
    const unpacked = dir.replace('app.asar', 'app.asar.unpacked')
    if (fs.existsSync(unpacked)) dir = unpacked
  }
  return dir
}

async function loadSqlJs() {
  if (SQL) return SQL
  const initSqlJs = require('sql.js')
  const sqlDir = resolveSqlJsDir()
  SQL = await initSqlJs({ locateFile: (file) => path.join(sqlDir, file) })
  return SQL
}

function readEmbeddedBytes() {
  const buf = fs.readFileSync(embeddedPath)
  if (buf.length < 16 || buf.subarray(0, 16).toString('latin1') !== SQLITE_MAGIC) {
    throw new Error('内嵌库文件不是有效的 SQLite 数据库')
  }
  return buf
}

/** 用给定字节重建内存数据库句柄 */
function openDatabase(bytes) {
  if (db) {
    try { db.close() } catch { /* ignore */ }
    db = null
  }
  db = new SQL.Database(new Uint8Array(bytes))
}

/**
 * 去掉注释与字符串字面量后，判断是否只有一条语句。
 * 返回 { head, multi }，head 是首个关键字（小写）。
 */
function inspectSql(text) {
  let i = 0
  const n = text.length
  let cleaned = ''
  let quote = '' // ' " ` [ ] 之一
  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    if (quote) {
      if (quote === ']' && ch === ']') { quote = ''; cleaned += ' '; i += 1; continue }
      if (quote !== ']' && ch === quote) {
        if (next === quote) { i += 2; continue } // 转义的双写引号
        quote = ''
      }
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cleaned += ' '; i += 1; continue }
    if (ch === '[') { quote = ']'; cleaned += ' '; i += 1; continue }
    if (ch === '-' && next === '-') {
      while (i < n && text[i] !== '\n') i += 1
      cleaned += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      cleaned += ' '
      continue
    }
    cleaned += ch
    i += 1
  }
  const body = cleaned.trim().replace(/;+\s*$/, '')
  const multi = body.includes(';')
  const head = (body.match(/^[a-zA-Z]+/) || [''])[0].toLowerCase()
  return { head, multi }
}

/** sql.js 的值转成可经 IPC 传输、可渲染的 JSON 值 */
function normalizeValue(value) {
  if (value instanceof Uint8Array) return `⟨BLOB ${value.byteLength} 字节⟩`
  if (typeof value === 'bigint') return value.toString()
  return value
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`
}

function buildInfo() {
  const embeddedStat = fs.existsSync(embeddedPath) ? fs.statSync(embeddedPath) : null
  const runtimeStat = runtimePath && fs.existsSync(runtimePath) ? fs.statSync(runtimePath) : null
  const info = {
    ok: !!db,
    error: initError || undefined,
    packaged: app.isPackaged,
    sqlite: '',
    embedded: embeddedStat
      ? {
        path: app.isPackaged ? 'resources/app.asar/database/eesix.db' : embeddedPath,
        absPath: embeddedPath,
        size: embeddedStat.size,
      }
      : null,
    runtime: runtimeStat
      ? { path: runtimePath, size: runtimeStat.size, mtime: runtimeStat.mtime.toISOString() }
      : null,
    tables: [],
    totals: { tables: 0, rows: 0 },
    sessions: [],
  }
  if (!db) return info

  try {
    const version = db.exec('SELECT sqlite_version()')
    info.sqlite = version[0]?.values?.[0]?.[0] || ''
    const names = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    const tables = (names[0]?.values || []).map((row) => row[0])
    for (const name of tables) {
      let rows = 0
      try {
        const count = db.exec(`SELECT COUNT(*) FROM ${quoteIdent(name)}`)
        rows = count[0]?.values?.[0]?.[0] ?? 0
      } catch { /* 视图或虚拟表统计失败不影响列表 */ }
      info.tables.push({ name, rows })
      info.totals.rows += rows
    }
    info.totals.tables = info.tables.length
    if (tables.includes('sessions')) {
      const cols = db.exec('PRAGMA table_info(sessions)')[0]?.values?.map((r) => r[1]) || []
      const pick = ['id', 'name', 'vehicle', 'saved_at', 'samples'].filter((c) => cols.includes(c))
      if (pick.length) {
        const res = db.exec(`SELECT ${pick.map(quoteIdent).join(', ')} FROM sessions ORDER BY saved_ms DESC LIMIT 50`)
        info.sessions = (res[0]?.values || []).map((row) => Object.fromEntries(pick.map((c, i) => [c, normalizeValue(row[i])])))
      }
    }
  } catch (err) {
    info.error = `读取库结构失败：${err.message}`
  }
  return info
}

function handleQuery({ sql = '' } = {}) {
  const started = Date.now()
  if (!db) return { ok: false, error: initError || '内嵌数据库尚未就绪' }
  const text = String(sql ?? '').trim()
  if (!text) return { ok: false, error: 'SQL 不能为空' }
  if (text.length > 20000) return { ok: false, error: 'SQL 过长（上限 20000 字符）' }

  const { head, multi } = inspectSql(text)
  if (!READONLY_HEADS.has(head)) {
    return { ok: false, error: '界面内只读查询：仅支持 SELECT / WITH / PRAGMA / EXPLAIN 语句' }
  }
  if (multi) return { ok: false, error: '一次只能执行一条语句' }

  let stmt = null
  try {
    stmt = db.prepare(text)
    const columns = stmt.getColumnNames()
    const rows = []
    let truncated = false
    while (stmt.step()) {
      if (rows.length >= MAX_ROWS) { truncated = true; break }
      rows.push(stmt.get().map(normalizeValue))
    }
    return { ok: true, columns, rows, truncated, rowCount: rows.length, elapsedMs: Date.now() - started }
  } catch (err) {
    return { ok: false, error: `SQL 执行失败：${err.message}` }
  } finally {
    if (stmt) { try { stmt.free() } catch { /* ignore */ } }
  }
}

function handleReset() {
  try {
    const bytes = readEmbeddedBytes()
    fs.mkdirSync(path.dirname(runtimePath), { recursive: true })
    fs.writeFileSync(runtimePath, bytes)
    openDatabase(bytes)
    initError = ''
    return { ok: true, info: buildInfo() }
  } catch (err) {
    return { ok: false, error: `恢复内置副本失败：${err.message}` }
  }
}

async function initEmbeddedDb() {
  embeddedPath = path.join(app.getAppPath(), 'database', 'eesix.db')
  runtimePath = path.join(app.getPath('userData'), 'eesix.db')

  ipcMain.handle('db:info', async () => buildInfo())
  ipcMain.handle('db:query', async (_event, payload) => handleQuery(payload || {}))
  ipcMain.handle('db:reset', async () => handleReset())

  try {
    await loadSqlJs()
    const embedded = readEmbeddedBytes()
    // 首次启动（或副本缺失）时释放可写副本；之后一直用副本，保留用户改动
    if (!fs.existsSync(runtimePath) || fs.statSync(runtimePath).size < 16) {
      fs.mkdirSync(path.dirname(runtimePath), { recursive: true })
      fs.writeFileSync(runtimePath, embedded)
    }
    openDatabase(fs.readFileSync(runtimePath))
    initError = ''
  } catch (err) {
    initError = `内嵌数据库初始化失败：${err.message}`
    console.error(initError)
  }
}

function closeEmbeddedDb() {
  if (db) {
    try { db.close() } catch { /* ignore */ }
    db = null
  }
}

module.exports = { initEmbeddedDb, closeEmbeddedDb }
