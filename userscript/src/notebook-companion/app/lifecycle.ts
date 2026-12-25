/**
 * lifecycle.ts — 一个角色（host / frame / single）的计时器、事件监听与卸载登记。
 *
 * 为什么要有：`boot.ts` 里两个角色各自 5–6 个 `setInterval` + 4 个监听，卸载闭包手写
 * 10–15 行 `clearInterval/removeEventListener`。新增一拍时漏一行清理，在换帧/长驻页上
 * 就是「双跑」或泄漏，而现有测试看不见。这里把「注册」与「清理」绑在同一处：
 * 句柄由 `dispose()` 统一收，任何新加的拍子都不会漏。
 *
 * 语义（与裸 `setInterval` 逐条一致，**不改节奏**）：
 *   · `every(ms, fn)` 首拍在 ms 之后（不是立刻）；
 *   · `after(ms, fn)` 只跑一次；
 *   · `listen()` 返回退订函数（同一目标重复注册是调用方的事）；
 *   · `dispose()` 幂等：清计时器 → 退监听 → 逆序跑 `onDispose` 回调（后注册的先收）；
 *   · dispose 之后再注册：计时器/监听不落地；`onDispose` 立即执行（卸载语义更可预期）。
 */

/** `win`（浏览器 Window）天然满足；测试注入假计时器。 */
export interface TimerHost {
  setInterval(handler: () => void, timeout?: number): number
  clearInterval(id?: number): void
  setTimeout(handler: () => void, timeout?: number): number
  clearTimeout(id?: number): void
}

export interface Lifecycle {
  /** 定拍；返回退订函数（dispose 后调用是 no-op）。 */
  every(ms: number, fn: () => void): () => void
  /** 一次性延时；返回取消函数。 */
  after(ms: number, fn: () => void): () => void
  /** 注册监听；返回退订函数（dispose 后调用是 no-op）。 */
  listen(
    target: EventTarget,
    type: string,
    fn: EventListener,
    opts?: AddEventListenerOptions,
  ): () => void
  /** 卸载时的额外清理（逆序执行）。 */
  onDispose(fn: () => void): void
  /** 清计时器 → 退监听 → 逆序执行 onDispose。幂等。 */
  dispose(): void
  /** 诊断/测试：还活着的计时器数量。 */
  readonly timers: number
  /** 诊断/测试：还挂着的监听数量。 */
  readonly listeners: number
  readonly disposed: boolean
}

interface ListenerEntry {
  target: EventTarget
  type: string
  fn: EventListener
  capture: boolean
}

export function createLifecycle(timers: TimerHost): Lifecycle {
  /** 计时器 id → 类型（dispose 时走对应的 clear）。 */
  const intervals = new Set<number>()
  const timeouts = new Set<number>()
  const listeners: ListenerEntry[] = []
  const disposers: Array<() => void> = []
  let disposed = false

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const id of intervals) timers.clearInterval(id)
    for (const id of timeouts) timers.clearTimeout(id)
    intervals.clear()
    timeouts.clear()
    // 逆序退监听：与注册顺序相反，先撤外层/临时的
    for (let i = listeners.length - 1; i >= 0; i--) {
      const l = listeners[i]!
      l.target.removeEventListener(l.type, l.fn, { capture: l.capture })
    }
    listeners.length = 0
    for (let i = disposers.length - 1; i >= 0; i--) {
      const fn = disposers[i]!
      try {
        fn()
      } catch {
        /* 单个清理失败不拖累其余（页面正在卸载，没有恢复路径） */
      }
    }
    disposers.length = 0
  }

  return {
    every(ms, fn) {
      if (disposed) return () => {}
      const id = timers.setInterval(fn, ms)
      intervals.add(id)
      return () => {
        if (!intervals.delete(id)) return
        timers.clearInterval(id)
      }
    },
    after(ms, fn) {
      if (disposed) return () => {}
      // 先占位再清：定时器回调里也可以安全退订
      const id = timers.setTimeout(() => {
        timeouts.delete(id)
        fn()
      }, ms)
      timeouts.add(id)
      return () => {
        if (!timeouts.delete(id)) return
        timers.clearTimeout(id)
      }
    },
    listen(target, type, fn, opts) {
      if (disposed) return () => {}
      const capture = opts?.capture === true
      target.addEventListener(type, fn, opts)
      const entry: ListenerEntry = { target, type, fn, capture }
      listeners.push(entry)
      return () => {
        const at = listeners.indexOf(entry)
        if (at < 0) return
        listeners.splice(at, 1)
        target.removeEventListener(type, fn, { capture })
      }
    },
    onDispose(fn) {
      if (disposed) {
        fn()
        return
      }
      disposers.push(fn)
    },
    dispose,
    get timers() {
      return intervals.size + timeouts.size
    },
    get listeners() {
      return listeners.length
    },
    get disposed() {
      return disposed
    },
  }
}
