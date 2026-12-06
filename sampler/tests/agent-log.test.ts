/**
 * logger（W3-6）：时间戳前缀 + 输出端注入；不再替换全局 console。
 *
 * 为什么钉 console：旧实现改写了 `console.log/error` 全局方法，任何 import 本模块的测试/
 * 诊断工具都会连同调用方的日志一起加前缀，且顺序依赖 import。现在 createLogger 只写 sink。
 */
import { describe, expect, it } from 'bun:test'

describe('createLogger', () => {
  it('首次 import 本模块不替换全局 console', async () => {
    const original = console.log
    await import('../agent/log')
    expect(console.log).toBe(original)
  })

  it('log/err 都带同一 HH:MM:SS 前缀，且分别走注入的 sink', async () => {
    const { createLogger } = await import('../agent/log')
    const out: unknown[][] = []
    const err: unknown[][] = []
    const logger = createLogger({
      now: () => new Date(2026, 11, 7, 3, 4, 5),
      sink: {
        log: (...a: unknown[]) => out.push(a),
        error: (...a: unknown[]) => err.push(a),
      },
    })
    logger.log('hello', 1)
    logger.err('bad', { x: 2 })
    expect(out).toEqual([['[03:04:05]', 'hello', 1]])
    expect(err).toEqual([['[03:04:05]', 'bad', { x: 2 }]])
  })
})
