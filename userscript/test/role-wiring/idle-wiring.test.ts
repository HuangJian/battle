import { describe, expect, it } from 'bun:test'
import { IDLE_POLL_MS } from '../../src/notebook-companion/app/idle-stop'
import { changeEvent, createWiring, tickAsync } from './kit'

/**
 * idle-wiring.test.ts — 「空闲自动停会话」接线（W2-4 行为版）。
 *
 * 选项在面板上，判据只问 dashboard 的 `/api/hubQueue`；开关是全局一个键（默认关）。
 * 共享接线由两角色共用，这里逐角色验证：拍子挂在 lifecycle 上、按 IDLE_POLL_MS 问一次，
 * 开关改动写 `bnc:idleStop`（不按页）并留 `idleStop:switch` op。
 */
describe('空闲停会话：接线（行为）', () => {
  for (const role of ['host', 'single'] as const) {
    it(`${role}：拍子按 IDLE_POLL_MS 问 hubQueue；开关写全局键并留 op`, async () => {
      const k = createWiring({ role })
      const shadow = k.shadow()
      expect(shadow.textContent).toContain('空闲自动停会话')
      const idle = shadow.querySelector('[data-idle="enabled"]') as HTMLInputElement
      expect(idle.checked).toBe(false)
      const before = k.requests.filter((r) => r.url.includes('/api/hubQueue')).length
      k.clock.advance(IDLE_POLL_MS)
      await tickAsync()
      expect(k.requests.filter((r) => r.url.includes('/api/hubQueue')).length).toBe(before)
      idle.checked = true
      idle.dispatchEvent(changeEvent(k.dom))
      await tickAsync()
      expect(k.stored.get('bnc:idleStop')).toBe(true)
      expect([...k.stored.keys()].some((key) => key.startsWith('bnc:idleStop:'))).toBe(false)
      k.clock.advance(IDLE_POLL_MS)
      await tickAsync()
      await tickAsync()
      expect(k.requests.filter((r) => r.url.includes('/api/hubQueue')).length).toBe(before + 1)
      await k.flushOps()
      expect(k.ops.some((l) => l.op === 'idleStop:switch' && l.detail === 'on')).toBe(true)
      expect(k.ops.some((l) => l.op === 'idleStop:on')).toBe(true)
      k.cleanup()
    })
  }
})
