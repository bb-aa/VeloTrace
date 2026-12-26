import { createApp } from 'vue'
import App from './App.vue'
import './styles/app.css'
import { PAGES, loadDemoSession, meta } from './store'

loadDemoSession()

// 用 hash 记住当前页，刷新和直接访问 #devices 都能落到对应页面
const initial = window.location.hash.replace(/^#\/?/, '')
if (PAGES.some((page) => page.key === initial)) meta.page = initial

createApp(App).mount('#app')
