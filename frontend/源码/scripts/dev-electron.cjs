/**
 * 一条命令启动桌面开发环境：先起 Vite，等端口就绪后再拉 Electron。
 * 不引入 concurrently / wait-on，避免多两个依赖。
 */
const { spawn } = require('node:child_process')
const net = require('node:net')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const PORT = 5178
const HOST = '127.0.0.1'

function waitForPort(port, host, timeout = 40000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ port, host })
      socket.once('connect', () => { socket.destroy(); resolve() })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() - started > timeout) reject(new Error('Vite 启动超时'))
        else setTimeout(attempt, 250)
      })
    }
    attempt()
  })
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const vite = spawn(npmCmd, ['run', 'dev'], { cwd: ROOT, stdio: 'inherit', shell: true })

let electron = null

waitForPort(PORT, HOST)
  .then(() => {
    const electronPath = require('electron')
    electron = spawn(electronPath, ['.'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, VITE_DEV_SERVER_URL: `http://${HOST}:${PORT}` },
    })
    electron.on('close', (code) => {
      vite.kill()
      process.exit(code ?? 0)
    })
  })
  .catch((error) => {
    console.error(error.message)
    vite.kill()
    process.exit(1)
  })

const shutdown = () => {
  electron?.kill()
  vite.kill()
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
