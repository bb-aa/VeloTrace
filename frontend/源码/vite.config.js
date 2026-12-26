import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// Web Serial 只在安全上下文可用：localhost / 127.0.0.1 都满足，
// 所以开发与预览都固定在本机回环地址上。
export default defineConfig({
  // Electron 打包后以 file:// 加载，必须用相对路径
  base: './',
  plugins: [vue()],
  server: { host: '127.0.0.1', port: 5178, strictPort: true },
  preview: { host: '127.0.0.1', port: 4178, strictPort: true },
})
