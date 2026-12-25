import { describe, expect, it } from 'bun:test'
import { changeEvent, createWiring, tickAsync } from './kit'

/**
 * autosave-page.test.ts — 自动保存设置按页隔离的行为守卫（W2-4）。
 *
 * 存储层隔离由 config.test.ts 覆盖；这里钉住共享接线：面板改动只写本页键
 * `bnc:autoSave:<page>`、绝不回写全局 `bnc:config`，并下发到角色端口。
 */
describe('自动保存设置：按页接线（行为）', () => {
  for (const role of ['host', 'single'] as const) {
    it(`${role}：面板改动写本页键、不写全局 bnc:config，并下发端口`, async () => {
      const k = createWiring({
        role,
        config: { autoSaveEnabled: false, autoSaveIntervalSec: 1800 },
      })
      const shadow = k.shadow()
      const enabled = shadow.querySelector('[data-auto="enabled"]') as HTMLInputElement
      const minutes = shadow.querySelector('[data-auto="minutes"]') as HTMLInputElement
      expect(enabled.checked).toBe(false)
      minutes.value = '5'
      enabled.checked = true
      enabled.dispatchEvent(changeEvent(k.dom))
      await tickAsync()
      expect(k.stored.get('bnc:autoSave:p1')).toEqual({ enabled: true, intervalSec: 300 })
      expect(k.stored.has('bnc:config')).toBe(false)
      expect(k.calls.autoSave).toEqual([{ enabled: true, intervalSec: 300 }])
      await k.flushOps()
      expect(k.ops.some((l) => l.op === 'autosave' && l.detail === 'on 5min ok')).toBe(true)
      k.cleanup()
    })

    it(`${role}：端口失败 ⇒ 状态栏给出角色文案，op 记原因`, async () => {
      const k = createWiring({
        role,
        config: { autoSaveEnabled: false, autoSaveIntervalSec: 1800 },
        applyAutoSave: () => ({ ok: false, reason: 'frame 没连上' }),
      })
      const shadow = k.shadow()
      const enabled = shadow.querySelector('[data-auto="enabled"]') as HTMLInputElement
      enabled.checked = true
      enabled.dispatchEvent(changeEvent(k.dom))
      await tickAsync()
      const status = shadow.querySelector('.status')?.textContent ?? ''
      expect(status).toContain(`${role} 未生效（frame 没连上）`)
      await k.flushOps()
      expect(k.ops.some((l) => l.op === 'autosave' && l.detail?.includes('frame 没连上'))).toBe(
        true,
      )
      k.cleanup()
    })
  }
})
