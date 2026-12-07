/**
 * 路由级异步 submit→poll（W3a 补测）：真实 Request/URL + 生产 route 原语。
 *
 * 边界：任务执行仍注入 fake（生产 = beginTask/admit），不 spawn 导出器；但 202 状态码、
 * `token` 字段、`/v1/result` 的 202→200、以及旧 `replanTicks=0120` 的键规范化都走真实代码。
 */
import { describe, expect, it } from 'bun:test'
import { acceptAsyncTask, pollAsyncResult } from '../agent/async-result'
import { createResultCache } from '../agent/result-cache'
import { parseTaskQuery, taskKeyOf, taskKeyPartsOf } from '../agent/task-request'

function query(extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    iterId: 'y22-a:it1',
    wver: 'a'.repeat(64),
    stage: '7',
    seed: '42',
    maxTicks: '900',
    // 旧 trainer 原样带前导零；提交端写 rp120，轮询端必须规范化成同一个键。
    replanTicks: '0120',
    ...extra,
  })
}

function resultQuery(): URLSearchParams {
  const p = query()
  // /v1/result 不读 wver；stageJson 以 hash 形式出现，本用例没有 stageJson。
  p.delete('wver')
  return p
}

describe('async route：submit 202 → poll 202 → poll 200', () => {
  it('带前导零的 replanTicks 两端同键；accepted token 就是缓存键', async () => {
    const parsed = parseTaskQuery(query())
    if (!parsed.ok) throw new Error(parsed.error)
    const key = taskKeyOf(taskKeyPartsOf(parsed.request))
    const cache = createResultCache({ maxBytes: 1024 * 1024, maxItems: 8 })
    const inflight = new Map<string, { startedAt: number; cancelled: boolean }>()
    const failedTasks = new Map<string, string>()
    const missLog = { at: 0, suppressed: 0 }
    let beginCalls = 0
    let releaseCalls = 0

    const post = async (): Promise<Response> =>
      acceptAsyncTask(
        key,
        new Request(`http://node/v1/task?${query().toString()}`, {
          headers: { 'x-async': '1' },
        }),
        {
          isRunning: (k) => inflight.has(k),
          admit: async () => null,
          begin: (k) => {
            beginCalls++
            inflight.set(k, { startedAt: 1_000, cancelled: false })
          },
          release: () => {
            releaseCalls++
          },
        },
      )

    const first = await post()
    expect(first.status).toBe(202)
    expect(await first.json()).toEqual({ status: 'accepted', token: key })
    expect(beginCalls).toBe(1)

    // 同键重复提交：幂等 running，不重复 begin、不占新槽。
    const second = await post()
    expect(second.status).toBe(202)
    expect(await second.json()).toEqual({ status: 'running', token: key })
    expect(beginCalls).toBe(1)
    expect(releaseCalls).toBe(0)

    const pollState = {
      cache,
      failedTasks,
      inflight,
      missLog,
      log: () => {},
      now: () => 4_000,
    }
    const running = pollAsyncResult(resultQuery(), pollState)
    expect(running.status).toBe(202)
    expect(await running.json()).toEqual({ status: 'running', elapsedSec: 3 })

    const container = Buffer.from('BCV2 fake container bytes')
    cache.put(key, container)
    const done = pollAsyncResult(resultQuery(), pollState)
    expect(done.status).toBe(200)
    expect(done.headers.get('Content-Type')).toBe('application/octet-stream')
    expect(Buffer.from(await done.arrayBuffer())).toEqual(container)
  })

  it('failedTasks 一次性消费：第一次 500、第二次 404；missLog 30s 窗口计数', async () => {
    const cache = createResultCache({ maxBytes: 1024, maxItems: 4 })
    const failedTasks = new Map<string, string>()
    const inflight = new Map<string, { startedAt: number; cancelled: boolean }>()
    const missLog = { at: 0, suppressed: 0 }
    const logs: string[] = []
    const parsed = parseTaskQuery(query())
    if (!parsed.ok) throw new Error(parsed.error)
    const key = taskKeyOf(taskKeyPartsOf(parsed.request))
    failedTasks.set(key, 'child exited 1')

    const state = {
      cache,
      failedTasks,
      inflight,
      missLog,
      log: (line: string) => logs.push(line),
      now: () => 31_000,
    }
    const failed = pollAsyncResult(resultQuery(), state)
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'child exited 1' })

    const again = pollAsyncResult(resultQuery(), state)
    expect(again.status).toBe(404)
    expect(logs.some((l) => l.includes(`MISS key=${key}`))).toBe(true)
    expect(missLog.suppressed).toBe(0) // 首条 MISS 打行
    const third = pollAsyncResult(resultQuery(), state)
    expect(third.status).toBe(404)
    expect(logs.filter((l) => l.includes('MISS key=')).length).toBe(1)
    expect(missLog.suppressed).toBe(1) // 30s 窗口内第二条只计数，不再打行
  })
})
