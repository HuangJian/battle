import { describe, expect, it } from 'bun:test'
import { createLifecycle, type TimerHost } from '../src/notebook-companion/app/lifecycle'

/** 可控假时钟：按 ms 推进，触发到点的 interval / timeout。 */
function fakeClock(): {
  host: TimerHost
  advance(ms: number): void
  activeTimers(): number
} {
  let now = 0
  let nextId = 1
  const intervals = new Map<number, { fn: () => void; every: number; next: number }>()
  const timeouts = new Map<number, { fn: () => void; at: number }>()
  const host: TimerHost = {
    setInterval(fn, timeout = 0) {
      const id = nextId++
      intervals.set(id, { fn, every: Math.max(1, timeout), next: now + Math.max(1, timeout) })
      return id
    },
    clearInterval(id) {
      if (id !== undefined) intervals.delete(id)
    },
    setTimeout(fn, timeout = 0) {
      const id = nextId++
      timeouts.set(id, { fn, at: now + Math.max(0, timeout) })
      return id
    },
    clearTimeout(id) {
      if (id !== undefined) timeouts.delete(id)
    },
  }
  const advance = (ms: number): void => {
    const target = now + ms
    for (;;) {
      let due: { at: number; run: () => void } | null = null
      for (const t of intervals.values()) {
        if (t.next <= target && (!due || t.next < due.at)) {
          const at = t.next
          due = {
            at,
            run: () => {
              t.next += t.every
              t.fn()
            },
          }
        }
      }
      for (const [id, t] of timeouts) {
        if (t.at <= target && (!due || t.at < due.at)) {
          const at = t.at
          due = {
            at,
            run: () => {
              timeouts.delete(id)
              t.fn()
            },
          }
        }
      }
      if (!due) break
      now = due.at
      due.run()
    }
    now = target
  }
  return { host, advance, activeTimers: () => intervals.size + timeouts.size }
}

describe('lifecycle：timer / listener / dispose 登记', () => {
  it('every 首拍在 ms 之后（不是立刻），按间隔重复，返回退订可单独收掉', () => {
    const clock = fakeClock()
    const lc = createLifecycle(clock.host)
    let hits = 0
    const off = lc.every(1000, () => {
      hits += 1
    })
    expect(hits).toBe(0)
    clock.advance(999)
    expect(hits).toBe(0)
    clock.advance(1)
    expect(hits).toBe(1)
    clock.advance(2000)
    expect(hits).toBe(3)
    off()
    clock.advance(5000)
    expect(hits).toBe(3)
    expect(lc.timers).toBe(0)
    lc.dispose()
  })

  it('after 只跑一次；取消后不跑', () => {
    const clock = fakeClock()
    const lc = createLifecycle(clock.host)
    let once = 0
    let cancelled = 0
    lc.after(3000, () => {
      once += 1
    })
    const off = lc.after(1000, () => {
      cancelled += 1
    })
    off()
    clock.advance(10_000)
    expect(once).toBe(1)
    expect(cancelled).toBe(0)
    expect(lc.timers).toBe(0)
    lc.dispose()
  })

  it('listen 登记并在 dispose 全部退订；listen 返回的退订函数可单收', () => {
    const lc = createLifecycle(fakeClock().host)
    const target = new EventTarget()
    let hits = 0
    const fn = (): void => {
      hits += 1
    }
    const off = lc.listen(target, 'ping', fn)
    target.dispatchEvent(new Event('ping'))
    target.dispatchEvent(new Event('ping'))
    expect(hits).toBe(2)
    expect(lc.listeners).toBe(1)
    off()
    target.dispatchEvent(new Event('ping'))
    expect(hits).toBe(2)
    expect(lc.listeners).toBe(0)

    lc.listen(target, 'ping', fn)
    expect(lc.listeners).toBe(1)
    lc.dispose()
    expect(lc.listeners).toBe(0)
    target.dispatchEvent(new Event('ping'))
    expect(hits).toBe(2)
    expect(lc.disposed).toBe(true)
  })

  it('dispose 清掉全部计时器与监听，逆序执行 onDispose，且幂等', () => {
    const clock = fakeClock()
    const lc = createLifecycle(clock.host)
    const order: string[] = []
    lc.every(100, () => {})
    lc.after(50, () => {})
    lc.listen(new EventTarget(), 'x', () => {})
    lc.onDispose(() => order.push('first'))
    lc.onDispose(() => {
      order.push('second')
      throw new Error('单个清理失败不拖累其余')
    })
    lc.onDispose(() => order.push('third'))
    expect(lc.timers).toBe(2)
    expect(lc.listeners).toBe(1)
    lc.dispose()
    expect(order).toEqual(['third', 'second', 'first'])
    expect(lc.timers).toBe(0)
    expect(lc.listeners).toBe(0)
    expect(clock.activeTimers()).toBe(0)
    lc.dispose()
    expect(order).toEqual(['third', 'second', 'first'])
  })

  it('dispose 后再注册：计时器/监听不落地，onDispose 立即执行', () => {
    const clock = fakeClock()
    const lc = createLifecycle(clock.host)
    lc.dispose()
    let hits = 0
    let disposed = 0
    const off = lc.every(1000, () => {
      hits += 1
    })
    lc.after(1000, () => {
      hits += 1
    })
    lc.listen(new EventTarget(), 'x', () => {})
    lc.onDispose(() => {
      disposed += 1
    })
    clock.advance(5000)
    off()
    expect(hits).toBe(0)
    expect(disposed).toBe(1)
    expect(lc.timers).toBe(0)
    expect(lc.listeners).toBe(0)
  })
})
