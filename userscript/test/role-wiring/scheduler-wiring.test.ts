import { describe, expect, it } from 'bun:test'
import { createWiring, tickAsync } from './kit'

/**
 * scheduler-wiring.test.ts — 调度接线（W2-4 行为版）。
 *
 * 钉住：面板「设为下一次」→ captureTarget → 任务表按本页分桶 → 徽标下发端口；
 * 到点 stop-session 走 ports.stopSession 并落执行历史；retry 不进历史、任务保留。
 */
describe('调度器接线：页面身份 + 操作日志（行为）', () => {
  for (const role of ['host', 'single'] as const) {
    it(`${role}：添加 run-cell 任务 → captureTarget + 本页任务表 + 徽标`, async () => {
      const k = createWiring({ role })
      const shadow = k.shadow()
      const at = shadow.querySelector('[data-sched="at"]') as HTMLInputElement
      const action = shadow.querySelector('[data-sched="action"]') as HTMLSelectElement
      const add = shadow.querySelector('[data-sched="add"]') as HTMLElement
      at.value = '23:59'
      action.value = 'run-cell'
      add.click()
      await tickAsync()
      expect(k.calls.commands).toContain('captureTarget')
      const tasks = [...k.stored.entries()].filter(([key]) => key.startsWith('bnc:tasks:'))
      expect(tasks.length).toBe(1)
      expect(tasks[0][0]).toContain('owner/notebook')
      expect(tasks[0][0]).toContain('p1')
      expect(k.calls.marks.at(-1)?.some((m) => m.uuid === 'u-1' && m.index === 2)).toBe(true)
      await k.flushOps()
      expect(k.ops.some((l) => l.op === 'schedule:add:request')).toBe(true)
      expect(k.ops.some((l) => l.op === 'schedule:add')).toBe(true)
      expect(shadow.querySelector('[data-sched="list"]')?.textContent ?? '').toContain('运行 cell')
      k.cleanup()
    })

    it(`${role}：到点 stop-session 走端口停会话、记历史并移除任务`, async () => {
      const k = createWiring({ role })
      const shadow = k.shadow()
      const at = shadow.querySelector('[data-sched="at"]') as HTMLInputElement
      const action = shadow.querySelector('[data-sched="action"]') as HTMLSelectElement
      const ack = shadow.querySelector('[data-sched="ack"]') as HTMLInputElement
      const add = shadow.querySelector('[data-sched="add"]') as HTMLElement
      at.value = '23:59'
      action.value = 'stop-session'
      ack.checked = true
      add.click()
      await tickAsync()
      const entry = [...k.stored.entries()].find(([key]) => key.startsWith('bnc:tasks:'))
      expect(entry).toBeDefined()
      const task = (entry![1] as Array<{ nextAt: number }>)[0]
      expect(task).toBeDefined()
      Object.defineProperty(k.doc, 'hidden', { value: true, configurable: true })
      const realNow = Date.now
      Date.now = () => task.nextAt + 1
      try {
        await k.ctx.sched!.tick()
      } finally {
        Date.now = realNow
      }
      expect(k.calls.stops).toBe(1)
      await k.flushOps()
      expect(k.ops.some((l) => l.op === 'schedule:confirm:background')).toBe(true)
      expect(k.ops.some((l) => l.op.startsWith('schedule:run') || l.op === 'schedule:done')).toBe(
        true,
      )
      const hist = shadow.querySelector('[data-hist]') as HTMLElement | null
      expect(hist?.hidden).not.toBe(true)
      expect(hist?.textContent ?? '').toContain('停会话')
      const left = (k.stored.get(entry![0]) as unknown[] | undefined) ?? []
      expect(left.length).toBe(0)
      k.cleanup()
    })

    it(`${role}：可重试失败不写历史、保留任务；成功后才移除`, async () => {
      let attempt = 0
      const k = createWiring({
        role,
        runScheduled: () => {
          attempt += 1
          return attempt === 1
            ? { ok: false, retry: true, reason: '笔记本未连接（等待 iframe）' }
            : { ok: true }
        },
      })
      const shadow = k.shadow()
      const at = shadow.querySelector('[data-sched="at"]') as HTMLInputElement
      const action = shadow.querySelector('[data-sched="action"]') as HTMLSelectElement
      const add = shadow.querySelector('[data-sched="add"]') as HTMLElement
      at.value = '23:59'
      action.value = 'run-all'
      add.click()
      await tickAsync()
      const entry = [...k.stored.entries()].find(([key]) => key.startsWith('bnc:tasks:'))!
      const task = (entry[1] as Array<{ nextAt: number }>)[0]
      Object.defineProperty(k.doc, 'hidden', { value: true, configurable: true })
      const realNow = Date.now
      Date.now = () => task.nextAt + 1
      try {
        await k.ctx.sched!.tick()
        expect(k.calls.scheduled.length).toBe(1)
        expect(((k.stored.get(entry[0]) as unknown[] | undefined) ?? []).length).toBe(1)
        const hist = shadow.querySelector('[data-hist]') as HTMLElement | null
        expect(hist?.hidden).toBe(true)
        await k.ctx.sched!.tick()
        expect(k.calls.scheduled.length).toBe(2)
      } finally {
        Date.now = realNow
      }
      expect(((k.stored.get(entry[0]) as unknown[] | undefined) ?? []).length).toBe(0)
      await k.flushOps()
      expect(k.ops.some((l) => l.op.includes('schedule:retry'))).toBe(true)
      k.cleanup()
    })
  }
})
