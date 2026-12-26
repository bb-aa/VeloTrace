
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { expect, it, vi } from 'vitest'
import HomeView from '../src/views/HomeView.vue'

it('renders the workbench with a saved vehicle selected', async () => {
  const data = {
    'eesix.currentVehicleDir': 'Trail——01',
    'eesix.vehicles': JSON.stringify([{ dir: 'Trail——01', name: 'Trail 测试车', code: '01' }]),
  }
  vi.stubGlobal('localStorage', { getItem: key => data[key] ?? null })
  try {
    const html = await renderToString(createSSRApp(HomeView))
    expect(html).toMatch(/<option value="Trail——01"[^>]* selected>Trail 测试车 · 01<\/option>/)
    expect(html).toContain('开始记录')
    expect(html).toContain('最近保存')
  } finally {
    vi.unstubAllGlobals()
  }
})

