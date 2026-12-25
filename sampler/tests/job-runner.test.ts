/**
 * ad-hoc worker 外壳的真实进程验收（不 mock spawn）：
 *   - `sim-job-serve.ts --check` 认 `runOne`，缺导出回 entry-contract；
 *   - `--serve` 逐行跑单局，结果按 `__JOB_RESULT__` 回传；
 *   - 一局抛错不杀 worker（下一条任务仍能成功）。
 *
 * 临时根里复制 wrapper（与 bundle 里的路径一致：`tools/sim/sim-job-serve.ts`）。
 */
import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createJobRunner,
  JOB_BREAKER_LIMIT,
  parseJobWorkerLine,
  probeJobEntry,
} from '../agent/job-runner'
import { REPO_ROOT } from '../codehash-files'

function makeRoot(entrySource: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-runner-'))
  fs.mkdirSync(path.join(dir, 'tools', 'sim'), { recursive: true })
  fs.copyFileSync(
    path.join(REPO_ROOT, 'tools', 'sim', 'sim-job-serve.ts'),
    path.join(dir, 'tools', 'sim', 'sim-job-serve.ts'),
  )
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tmp', 'entry.ts'), entrySource)
  return dir
}

const ENTRY = `
export function runOne(task: { seed: number }) {
  if (task.seed === 13) throw new Error('unlucky seed')
  return { seed: task.seed, doubled: task.seed * 2 }
}
`

describe('sim-job-serve 协议', () => {
  it('parseJobWorkerLine：ready / result / error / ok', () => {
    expect(parseJobWorkerLine('__SERVE_READY__')).toEqual({ type: 'ready' })
    expect(parseJobWorkerLine('__SERVE_OK__')).toEqual({ type: 'ok' })
    expect(parseJobWorkerLine('__JOB_RESULT__ {"ok":true,"result":{"x":1}}')).toEqual({
      type: 'result',
      outcome: { ok: true, result: { x: 1 } },
    })
    expect(parseJobWorkerLine('__JOB_RESULT__ {"ok":false,"error":"bad"}')).toEqual({
      type: 'result',
      outcome: { ok: false, error: 'bad' },
    })
    expect(parseJobWorkerLine('__SERVE_ERR__ boom')).toEqual({ type: 'error', message: 'boom' })
    expect(parseJobWorkerLine('ordinary log line')).toBeNull()
  })

  it('--check：有 runOne ⇒ null；没有 ⇒ entry-contract', async () => {
    const okRoot = makeRoot(ENTRY)
    expect(await probeJobEntry({ root: okRoot, entry: 'tmp/entry.ts' })).toBeNull()

    const badRoot = makeRoot('export const nope = 1\n')
    const error = await probeJobEntry({ root: badRoot, entry: 'tmp/entry.ts' })
    expect(error).toContain('entry-contract')
  })

  it('常驻 worker：逐局回传；一局抛错不杀 worker', async () => {
    const root = makeRoot(ENTRY)
    const runner = createJobRunner({
      root,
      entry: 'tmp/entry.ts',
      jobId: 'a'.repeat(16) + '-' + 'b'.repeat(16),
      workers: 1,
    })
    try {
      const first = await runner.run({ id: 1, game: 0, seed: 7, params: {} })
      expect(first).toEqual({ ok: true, result: { seed: 7, doubled: 14 } })

      const bad = await runner.run({ id: 2, game: 1, seed: 13, params: {} })
      expect(bad.ok).toBe(false)

      const after = await runner.run({ id: 3, game: 2, seed: 11, params: {} })
      expect(after).toEqual({ ok: true, result: { seed: 11, doubled: 22 } })
      expect(runner.stats().workers).toBe(1)
    } finally {
      runner.shutdown()
    }
  })

  it('prewarm：后台铺满 workers，且不阻塞后续任务', async () => {
    const root = makeRoot(ENTRY)
    const runner = createJobRunner({
      root,
      entry: 'tmp/entry.ts',
      jobId: 'e'.repeat(16) + '-' + 'f'.repeat(16),
      workers: 2,
    })
    try {
      await runner.prewarm!()
      expect(runner.stats().workers).toBe(2)
      expect(runner.recycleIdle!()).toBe(2)
      expect(runner.stats().workers).toBe(0)
      const out = await runner.run({ id: 1, game: 0, seed: 5, params: {} })
      expect(out).toEqual({ ok: true, result: { seed: 5, doubled: 10 } })
    } finally {
      runner.shutdown()
    }
  })

  it('--fresh-every：满 N 局后换新进程（不 mid-game、下一局才重 spawn）', async () => {
    const root = makeRoot(`
export function runOne() {
  return { pid: process.pid }
}
`)
    const log: string[] = []
    const runner = createJobRunner({
      root,
      entry: 'tmp/entry.ts',
      jobId: 'c'.repeat(16) + '-' + 'd'.repeat(16),
      workers: 1,
      freshEvery: 2,
      log: (line) => log.push(line),
    })
    try {
      const first = await runner.run({ id: 1, game: 0, seed: 1, params: {} })
      const second = await runner.run({ id: 2, game: 1, seed: 2, params: {} })
      const third = await runner.run({ id: 3, game: 2, seed: 3, params: {} })
      expect(first.ok && second.ok && third.ok).toBe(true)
      const pid = (r: { ok: boolean; result?: unknown }) =>
        r.ok ? (r.result as { pid: number }).pid : -1
      expect(pid(second)).toBe(pid(first))
      expect(pid(third)).not.toBe(pid(second))
      expect(log.some((line) => line.includes('refreshing worker after 2 task(s)'))).toBe(true)
    } finally {
      runner.shutdown()
    }
  })

  it('熔断（真进程）：ready worker 连续崩溃到阈值 ⇒ 停止补位，排队任务失败', async () => {
    const root = makeRoot(`
export function runOne(task: { seed: number }) {
  if (task.seed === 13) process.exit(1)
  return { seed: task.seed }
}
`)
    const logs: string[] = []
    const runner = createJobRunner({
      root,
      entry: 'tmp/entry.ts',
      jobId: '1'.repeat(16) + '-' + '2'.repeat(16),
      workers: 1,
      log: (line) => logs.push(line),
    })
    try {
      const runs = Array.from({ length: JOB_BREAKER_LIMIT + 1 }, (_, i) =>
        runner.run({ id: i, game: i, seed: 13, params: {} }),
      )
      const outcomes = await Promise.all(runs)
      expect(outcomes.slice(0, JOB_BREAKER_LIMIT).every((out) => !out.ok)).toBe(true)
      expect(outcomes[JOB_BREAKER_LIMIT]).toEqual({
        ok: false,
        error: 'job breaker open: workers keep failing',
      })
      expect(runner.stats().stopped).toBe(true)
      expect(runner.stats().workers).toBe(0)
      expect(logs.some((line) => line.includes('breaker open'))).toBe(true)
      // 熔断后新任务立即失败，不挂起
      expect(await runner.run({ id: 99, game: 99, seed: 1, params: {} })).toEqual({
        ok: false,
        error: 'job breaker open: workers keep failing',
      })
    } finally {
      runner.shutdown()
    }
  })
})
