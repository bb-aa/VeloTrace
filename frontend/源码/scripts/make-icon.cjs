/**
 * 生成应用图标（无第三方依赖）：深蓝底 + 金色正弦曲线，呼应界面配色。
 * 用法：node scripts/make-icon.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const SIZE = 512

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i]
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const BG = [23, 43, 58]
const ACCENT = [241, 189, 99]
const GRID = [54, 81, 107]

const pixels = Buffer.alloc(SIZE * SIZE * 4)

function put(x, y, color, alpha) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return
  const i = (y * SIZE + x) * 4
  const a = Math.max(0, Math.min(1, alpha))
  for (let c = 0; c < 3; c++) {
    pixels[i + c] = Math.round(pixels[i + c] * (1 - a) + color[c] * a)
  }
  pixels[i + 3] = 255
}

// 背景
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) put(x, y, BG, 1)
}

// 顶部强调色带
for (let y = 0; y < 26; y++) {
  for (let x = 0; x < SIZE; x++) put(x, y, ACCENT, 1)
}

// 底部基准线
for (let x = 40; x < 472; x++) {
  for (let d = -1; d <= 1; d++) put(x, 396 + d, GRID, 0.55)
}

// 正弦曲线，按距离做抗锯齿
const HALF = 9
for (let x = 40; x <= 472; x++) {
  const t = (x - 40) / 432
  const y = 268 + 128 * Math.sin(t * 2 * Math.PI * 1.5 + 0.6) * (1 - 0.25 * t)
  const from = Math.floor(y - HALF - 1)
  const to = Math.ceil(y + HALF + 1)
  for (let py = from; py <= to; py++) {
    const dist = Math.abs(py - y)
    if (dist > HALF) continue
    const alpha = dist <= HALF - 1.5 ? 1 : 1 - (dist - (HALF - 1.5)) / 1.5
    put(x, py, ACCENT, alpha)
  }
}

const out = path.join(__dirname, '..', 'build', 'icon.png')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, encodePng(SIZE, SIZE, pixels))
console.log(`icon written: ${out} (${fs.statSync(out).size} bytes)`)
