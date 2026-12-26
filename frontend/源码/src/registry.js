/** 本地会话登记表（localStorage），对应原应用的 SessionRegistry。 */

const KEY = 'eesix.sessions'
const LIMIT = 30

export function listSessions() {
  try {
    const raw = localStorage.getItem(KEY)
    const data = raw ? JSON.parse(raw) : []
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

export function recordSession(entry) {
  const records = listSessions().filter((item) => item.session !== entry.session)
  records.unshift({
    ...entry,
    added: new Date().toLocaleString('zh-CN', { hour12: false }),
  })
  localStorage.setItem(KEY, JSON.stringify(records.slice(0, LIMIT)))
  return records.slice(0, LIMIT)
}

export function clearSessions() {
  localStorage.removeItem(KEY)
}
