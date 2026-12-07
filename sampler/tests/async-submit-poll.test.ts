import { describe, expect, it } from 'bun:test'
import { createResultCache } from '../agent/result-cache'
import { parseTaskQuery, pollTaskKeyParts, taskKeyOf, taskKeyPartsOf } from '../agent/task-request'

/**
 * 异步任务的真实取包路径是「提交算 key → 结果落 cache → trainer 用轮询 query 再算 key」。
 * 这里直接跑两个生产 mapper + 生产 ResultCache，不 mock 键配方；覆盖 2026-12-07 修复的
 * `replanTicks=0120` 旧客户端形态（旧提交端已写 rp120，轮询端现在也规范化）。
 */
const BASE = 'iterId=it-async&wver=abc123&stage=2000&seed=7&maxTicks=1000&mode=rollout&kind=rollout'

function submitKey(query: string): string {
  const parsed = parseTaskQuery(new URLSearchParams(query))
  if (!parsed.ok) throw new Error(parsed.error)
  return taskKeyOf(taskKeyPartsOf(parsed.request))
}

function pollKey(query: string): string {
  return taskKeyOf(pollTaskKeyParts(new URLSearchParams(query)))
}

function cache() {
  return createResultCache({ maxBytes: 1 << 20, maxItems: 8 })
}

describe('异步任务 submit→poll 结果缓存', () => {
  it('提交的容器能被同一 query 的轮询取回（零拷贝）', () => {
    const c = cache()
    const q = `${BASE}&optionAlpha=0.250`
    const container = Buffer.from('fake-result-container')
    const key = submitKey(q)
    c.put(key, container)
    expect(pollKey(q)).toBe(key)
    expect(c.get(pollKey(q))).toBe(container)
  })

  it('旧客户端 replanTicks=0120：提交写 rp120，轮询仍命中同一 Buffer', () => {
    const c = cache()
    const q = `${BASE}&replanTicks=0120`
    const container = Buffer.from('legacy-replan-result')
    c.put(submitKey(q), container)
    expect(submitKey(q)).toBe('it-async:rollout:rollout:2000:7:rp120')
    expect(c.get(pollKey(q))).toBe(container)
    expect(c.stats().hits).toBe(1)
  })

  it('replanTicks=0：提交无后缀，轮询不再生成 rp0', () => {
    const c = cache()
    const q = `${BASE}&replanTicks=0`
    const container = Buffer.from('zero-replan-result')
    c.put(submitKey(q), container)
    expect(c.get(pollKey(q))).toBe(container)
  })

  it('轮询端 miss 不消耗命中计数（未知任务仍回 404 语义）', () => {
    const c = cache()
    c.put(submitKey(BASE), Buffer.from('x'))
    expect(c.get(pollKey(BASE.replace('seed=7', 'seed=8')))).toBeNull()
    expect(c.stats().hits).toBe(0)
  })
})
