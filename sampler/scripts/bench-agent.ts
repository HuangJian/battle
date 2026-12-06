/**
 * bench-agent.ts — sampler-agent 的 W1 性能基线（plan/sampler-engineering-refactor.plan.md §5.3）。
 *
 * 运行：`cd sampler && bun run bench:agent`
 *
 * 纪律：
 *  - 只测「每请求 / 每局一次」的路径，不碰 per-tick 导出器（那在子进程里）。
 *  - taskKey 在 W2 会换签名：本脚本先钉旧实现；W2 同一轮用新旧 A/B。
 *  - LRU 目前是 sampler-agent 内的闭包实现，W3 抽成 ResultCache 后改成直接 import；
 *    这里复刻同一段 Map 逻辑，先给基线。
 *  - 脚本本身**不入 codeHash 集**（`sampler/scripts/**` 是测试/工具，不是节点行为）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdmission } from '../admission-queue'

function bench(name: string, iterations: number, run: () => void): void {
  const warmup = Math.min(iterations, 5_000)
  for (let i = 0; i < warmup; i++) run()
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) run()
  const ms = performance.now() - t0
  console.log(
    `BENCH ${name}\t${iterations}\t${ms.toFixed(1)}ms\t${((iterations / ms) * 1000).toFixed(0)} ops/s`,
  )
}

async function benchAsync(
  name: string,
  iterations: number,
  run: () => Promise<void>,
): Promise<void> {
  for (let i = 0; i < Math.min(iterations, 5_000); i++) await run()
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) await run()
  const ms = performance.now() - t0
  console.log(
    `BENCH ${name}\t${iterations}\t${ms.toFixed(1)}ms\t${((iterations / ms) * 1000).toFixed(0)} ops/s`,
  )
}

async function main(): Promise<void> {
  const previousWorkDir = process.env.SAMPLER_WORK_DIR
  const temporaryWorkDir = mkdtempSync(join(tmpdir(), 'sampler-bench-'))
  process.env.SAMPLER_WORK_DIR = temporaryWorkDir

  try {
    // 动态 import：sampler-agent 的 WORK_DIR 在模块装载时读取 env；先指到临时目录，
    // 避免 bench 在真实 tmp/dist-agent 上留下副作用。
    const { taskKey } = await import('../sampler-agent')

    bench('taskKey', 1_000_000, () => {
      taskKey(
        'it1',
        'rollout',
        'rollout',
        2000,
        7,
        'abcdef1234567890',
        'coursefp1234567890',
        'de1',
        '5',
        'argmax',
        '1',
        '1',
        '1',
        '1',
        '1',
        'cf',
        'defense',
        'ow1234567890abcdef',
        '0.25',
        '120',
      )
    })

    const gate = createAdmission({ capacity: () => 8, waitMs: 0 })
    await benchAsync('admission', 100_000, async () => {
      await gate.acquire()
      gate.release()
    })

    // 与 sampler-agent::lruPut 同语义：同 key 覆盖不双计；逐出最旧直到双限额满足。
    const lru = new Map<string, { bytes: number }>()
    const lruSample = Buffer.alloc(1024)
    const maxItems = 32
    const maxBytes = 2 * 1024 * 1024
    let lruBytes = 0
    let lruI = 0
    bench('lru-put', 200_000, () => {
      const key = `k${lruI++ % 4096}`
      const previous = lru.get(key)
      if (previous) {
        lruBytes -= previous.bytes
        lru.delete(key)
      }
      lru.set(key, { bytes: lruSample.length })
      lruBytes += lruSample.length
      while ((lru.size > maxItems || lruBytes > maxBytes) && lru.size > 0) {
        const oldest = lru.keys().next().value
        if (oldest === undefined) break
        const evicted = lru.get(oldest)
        if (evicted) lruBytes -= evicted.bytes
        lru.delete(oldest)
      }
    })

    // 与 persist stdout 切行同语义：一个 chunk 一次 split，残留半行留给下一拍。
    const chunk =
      Array.from({ length: 50 }, (_, i) => `line-${i}-${'x'.repeat(40)}`).join('\n') + '\n'
    let carry = ''
    bench('pool-split', 20_000, () => {
      const data = carry + chunk
      const lastNl = data.lastIndexOf('\n')
      if (lastNl < 0) {
        carry = data
        return
      }
      const lines = data.slice(0, lastNl).split('\n')
      carry = data.slice(lastNl + 1)
      if (lines.length === 0) carry = ''
    })
  } finally {
    if (previousWorkDir === undefined) delete process.env.SAMPLER_WORK_DIR
    else process.env.SAMPLER_WORK_DIR = previousWorkDir
    rmSync(temporaryWorkDir, { recursive: true, force: true })
  }
}

await main()
