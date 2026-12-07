import { describe, expect, it } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createResultCache, serveResult } from '../agent/result-cache'
import { buildPack, serviceElapsedSec } from '../../tools/sim/pack-container'

/**
 * 服务耗时戳（elapsedSec）的两个不变量。
 *
 * 背景（2026-09-21 真机归因，docs/nn/runtime-opt.md §5）：a95 上同一局「客户端看到 3.4s、
 * manifest 只记 0.7s」，第二次请求（命中缓存）却记 3.2s —— 根因是同步路径把盖章副本
 * 放进缓存、把原 buf 发给客户端（缓存里那份才带真值）。
 *
 * 2026-12-07（W4-4）：`stampServiceSec` 回滚档已删（出口只保证缓存 == 对外；elapsedSec
 * 由导出器写定）。本用例保留**事故守卫**：出口不得再盖章、不得整体复制 buffer。
 */
const REPO_ROOT = join(import.meta.dir, '..', '..')
const SAMPLER = join(REPO_ROOT, 'sampler')

const MANIFEST = { stage: 0, seed: 7, outcome: 'gameover', ticks: 120, mode: 'eval', wver: 'x' }

function pack(): Buffer {
  return buildPack(MANIFEST as unknown as Record<string, unknown>, [
    { name: 'obs.npy', data: Buffer.from([1, 2, 3, 4]) },
  ])
}

function productionSources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === 'tests' || name === 'scripts' || name === 'node_modules') continue
      out.push(...productionSources(full))
    } else if (name.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out
}

describe('服务计时前移（2026-11-14，真机容器实测）', () => {
  it('serviceElapsedSec：有服务起点用起点，缺席/非法值回退导出器 t0', () => {
    const t0 = 1_700_000_000_000
    const now = t0 + 9_400
    expect(serviceElapsedSec(t0, [], now)).toBe(9.4)
    expect(serviceElapsedSec(t0, ['--service-started-at-ms', String(t0 + 5_100)], now)).toBe(4.3)
    expect(serviceElapsedSec(t0, ['--service-started-at-ms', 'garbage'], now)).toBe(9.4)
    expect(serviceElapsedSec(t0, ['--service-started-at-ms'], now)).toBe(9.4)
  })

  it('serveResult 原样返回同一个 buffer（不再解包重压）', () => {
    const before = pack()
    expect(
      serveResult(
        createResultCache({ maxBytes: 1024, maxItems: 4 }),
        'service-clock-probe',
        before,
      ),
    ).toBe(before)
  })

  it('结果出口不得再调 stampServiceSec（13–44ms/局同步阻塞的回归钉子）', () => {
    const offenders = productionSources(SAMPLER).filter((f) =>
      readFileSync(f, 'utf8').includes('stampServiceSec'),
    )
    expect(offenders).toEqual([])
    const taskRun = readFileSync(join(SAMPLER, 'agent', 'task-run.ts'), 'utf8')
    expect(taskRun).toContain('--service-started-at-ms')
  })
})

describe('同步出口只发 recordSuccess 的返回值（结构钉子：缓存 == 对外 + 零拷贝）', () => {
  const route = readFileSync(join(SAMPLER, 'agent', 'routes', 'task.ts'), 'utf8')
  const taskRun = readFileSync(join(SAMPLER, 'agent', 'task-run.ts'), 'utf8')

  it('事故形态「缓存盖章、对外发原件」不得回来', () => {
    expect(route.includes('controller.enqueue(new Uint8Array(buf))')).toBe(false)
    expect(route.includes('new Uint8Array(served)')).toBe(false)
    expect(route.includes('new Uint8Array(cached.buf)')).toBe(false)
  })

  it('唯一出口：recordSuccess → serveResult，同一 buffer 进缓存并出站', () => {
    expect(route.includes('const served = deps.recordSuccess(key, taskReq, buf)')).toBe(true)
    expect(route.includes('controller.enqueue(served)')).toBe(true)
    expect(taskRun.includes('serveResult(deps.runtime.cache, key, buf)')).toBe(true)
  })

  it('容器在缓存里，命中回放不得整体复制一份', () => {
    expect(route.includes('binaryResponse(cached)')).toBe(true)
  })
})
