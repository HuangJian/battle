/**
 * HTTP 路由（W4-1/W4-2）：真实 Request/Response，直接调 handler —— 不起 server、不 spawn。
 *
 * 覆盖三类语义：
 *  - 401 先于一切（含已删除的公开池页）；方法/路径不匹配仍回 404（不改成 405）；
 *  - 权重门的 400/413/204/200 逐字节文案；
 *  - `/v1/task` 的 400 → 409 → 503 顺序、异步 202、同步流「缓存 == 对外」，
 *    以及 `/v1/result` 的一次性消费与 `/v1/cancel` 的 400/404。
 */
import { describe, expect, it } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { createActiveCodeStore } from '../agent/active-code'
import { CAPABILITIES, STATUS_WIRE_KEYS, type AgentFacts } from '../agent/capabilities'
import { createAgentRuntime } from '../agent/runtime'
import { createResultCache, serveResult } from '../agent/result-cache'
import { createRouter } from '../agent/router'
import { createControlRoute } from '../agent/routes/control'
import { createResultRoute } from '../agent/routes/result'
import { createStatusRoute } from '../agent/routes/status'
import { createTaskRoute } from '../agent/routes/task'
import { createWeightsRoute } from '../agent/routes/weights'
import { createTaskRunState, newInflightTask } from '../agent/task-state'
import { taskKeyOf, taskKeyPartsOf, parseTaskQuery } from '../agent/task-request'
import type { WeightsState } from '../agent/weights'

const AUTH = { authorization: 'Bearer test-secret' }

function sha(body: Buffer): string {
  return new Bun.CryptoHasher('sha256').update(body).digest('hex')
}

const FACTS: AgentFacts = {
  pid: 1234,
  bootId: 'boot-test',
  instanceGuard: 'fresh',
  codeHash: 'f'.repeat(64),
  codeSource: 'repo',
  agentCodeHash: 'f'.repeat(64),
  bunVersion: '1.2.3',
  agentVersion: 'abc1234',
  cpus: 8,
  workers: 4,
  admission: {
    active: 0,
    waiting: 0,
    admitted: 0,
    rejected: 0,
    queueFull: 0,
    timedOut: 0,
    peakWaiting: 0,
  },
  rolloutEngine: 'bun',
  nodeVersion: null,
  disk: {
    diskFreeMB: 5000,
    diskLevel: 'ok',
    diskWarnMB: 4096,
    diskFloorMB: 2048,
    diskLevelSince: 0,
  },
}

interface Harness {
  handle: (req: Request) => Promise<Response>
  calls: {
    put: { kind: string; sha: string; iterId: string; course?: string; bytes: number }[]
    swept: number
    rejected: number
    logs: string[]
    runGame: string[]
    admitted: number
    released: number
    begun: string[]
    cancelled: string[]
  }
  runtime: ReturnType<typeof createAgentRuntime>
  tasks: ReturnType<typeof createTaskRunState>
  setCached: (v: WeightsState | null) => void
  setDiskFree: (mb: number | null) => void
  setRunGame: (fn: (req: Request) => Promise<Buffer>) => void
  setAdmit: (fn: () => Promise<void>) => void
  setCodeUpdating: (v: boolean) => void
}

function harness(): Harness {
  const calls: Harness['calls'] = {
    put: [],
    swept: 0,
    rejected: 0,
    logs: [],
    runGame: [],
    admitted: 0,
    released: 0,
    begun: [],
    cancelled: [],
  }
  let cached: WeightsState | null = null
  let diskFree: number | null = 5000
  let runGame: (req: Request) => Promise<Buffer> = async () => Buffer.from('stub-result')
  let admitGate: (() => Promise<void>) | null = null
  const putCache = new Set<string>()

  const weights = {
    put(kind: string, digest: string, bytes: Buffer, iterId: string, course?: string) {
      calls.put.push({ kind, sha: digest, iterId, course, bytes: bytes.length })
      if (putCache.has(`${kind}:${digest}`)) return { cache: 'kept' as const }
      putCache.add(`${kind}:${digest}`)
      return { cache: 'purged' as const, bucketSize: 3 }
    },
  }
  const weightsOf = (kind: string, digest: string, course?: string): WeightsState | null => {
    if (cached?.sha === digest) return cached
    if (putCache.has(`${kind}:${digest}`))
      return {
        sha: digest,
        iterId: course ?? '',
        file: `weights-${kind}-${digest.slice(0, 16)}.json`,
      }
    return null
  }

  const runtime = createAgentRuntime({
    cache: createResultCache({ maxBytes: 1024 * 1024, maxItems: 8 }),
    startedAt: Date.now() - 120_000,
    bootId: 'boot-test',
  })
  const tasks = createTaskRunState()
  const controlCancelled = new Map<string, 'cancelled' | 'already'>()

  const routes = {
    weights: createWeightsRoute({
      weights,
      weightsOf,
      sweepWorkdir: () => {
        calls.swept++
      },
      log: (line) => calls.logs.push(line),
      onRejected: () => {
        calls.rejected++
      },
    }),
    task: createTaskRoute({
      runtime,
      tasks,
      weightsOf,
      latestWeightsOfKind: () => cached,
      diskFreeMB: () => diskFree,
      diskFloorMb: 2048,
      admit: async () => {
        calls.admitted++
        if (admitGate) await admitGate()
        return null
      },
      releaseAdmission: () => {
        calls.released++
      },
      beginTask: (key) => {
        calls.begun.push(key)
      },
      runGame: async (req) => {
        calls.runGame.push(`${req.stage}/${req.seed}`)
        return runGame(new Request('http://127.0.0.1/'))
      },
      recordSuccess: (key, _req, buf) => serveResult(runtime.cache, key, buf),
      recordFailure: (_key, _req, e) => (e instanceof Error ? e.message : String(e)),
      cancelTask: (key) => {
        calls.cancelled.push(key)
        return tasks.inflight.has(key) ? 'cancelled' : 'not-found'
      },
      noteTrainingLease: () => {},
      isCodeUpdating: () => runtime.codeUpdating,
      logErr: (line) => calls.logs.push(line),
    }),
    result: createResultRoute({
      cache: runtime.cache,
      failedTasks: tasks.failedTasks,
      inflight: tasks.inflight,
      missLog: runtime.missLog,
      log: (line) => calls.logs.push(line),
      now: () => 1_700_000_000_000,
    }),
    control: createControlRoute({
      runtime,
      cancelTask: (key) => {
        calls.cancelled.push(key)
        if (!tasks.inflight.has(key)) return 'not-found'
        const prev = controlCancelled.get(key)
        controlCancelled.set(key, 'already')
        return prev === 'already' ? 'already' : 'cancelled'
      },
      runGitPull: (branch) => ({
        branch: branch ?? 'main',
        oldSha: 'a'.repeat(40),
        newSha: 'b'.repeat(40),
        changed: true,
      }),
      log: (line) => calls.logs.push(line),
      logErr: (line) => calls.logs.push(line),
      killPersistPool: () => {},
      removeInstanceLock: () => {},
      writeInstanceLock: () => {},
      restartArgv: { script: '/repo/sampler/sampler-agent.ts', args: [] },
      repoRoot: '/repo',
      workDir: '/tmp',
      spawnFn: (() => ({ pid: 999, unref() {} })) as never,
      env: {},
      execPath: '/usr/bin/bun',
    }),
    status: createStatusRoute({
      facts: () => FACTS,
      runtime,
      tasks,
      persistEnabled: true,
      persistStats: () => ({
        size: 2,
        ready: 2,
        readyCurrent: 2,
        failStreak: 0,
        stopped: false,
      }),
      persistFloor: 4,
      poolIdleMs: 1_800_000,
      activeCode: createActiveCodeStore({
        generation: 0,
        root: '/repo',
        codeHash: 'f'.repeat(64),
        source: 'repo',
      }),
      bundles: { has: () => false, stats: () => ({ snapshots: 0, bytes: 0 }) },
      jobs: { list: () => [] },
      allowJobs: false,
      jobWorkers: 0,
      devCode: false,
    }),
    jobs: () => new Response(JSON.stringify({ error: 'not found' }), { status: 404 }),
  }

  return {
    handle: createRouter({
      authKey: () => 'test-secret',
      onRejected: () => {
        calls.rejected++
      },
      routes,
    }),
    calls,
    runtime,
    tasks,
    setCached: (v) => {
      cached = v
    },
    setDiskFree: (mb) => {
      diskFree = mb
    },
    setRunGame: (fn) => {
      runGame = fn
    },
    setAdmit: (fn) => {
      admitGate = fn
    },
    setCodeUpdating: (v) => {
      runtime.codeUpdating = v
    },
  }
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1:8901${path}`, init)
}

function taskQuery(extra = ''): string {
  return `/v1/task?iterId=i1&wver=${'a'.repeat(64)}&stage=7&seed=11&maxTicks=100${extra}`
}

describe('router：鉴权先于分派', () => {
  it('无 Authorization / 非 Bearer / 错 token / 空 token ⇒ 401，且不进任何路由', async () => {
    const h = harness()
    const cases: Record<string, string>[] = [
      {},
      { authorization: 'Basic xyz' },
      { authorization: 'Bearer wrong' },
      { authorization: 'Bearer ' },
    ]
    for (const headers of cases) {
      const res = await h.handle(req('/v1/status', { headers }))
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
    expect(h.calls.runGame).toEqual([])
    expect(h.calls.logs).toEqual([])
  })

  it('/pool 已删除：即使带 auth 也 404（公开池页不再存在）', async () => {
    const h = harness()
    for (const path of ['/pool', '/pool/']) {
      const res = await h.handle(req(path, { headers: AUTH }))
      expect(res.status).toBe(404)
    }
  })

  it('未知路径 404；方法不匹配仍 404（不改 405）', async () => {
    const h = harness()
    expect((await h.handle(req('/v1/nope', { headers: AUTH }))).status).toBe(404)
    expect((await h.handle(req('/v1/task', { method: 'POST', headers: AUTH }))).status).toBe(404)
    expect((await h.handle(req('/v1/status', { method: 'POST', headers: AUTH }))).status).toBe(404)
    expect((await h.handle(req('/v1/result', { method: 'POST', headers: AUTH }))).status).toBe(404)
  })
})

describe('router：权重 cached 探针', () => {
  it('缺 x-weights-sha256 ⇒ 400；命中/未命中 ⇒ cached true/false', async () => {
    const h = harness()
    const bad = await h.handle(req('/v1/weights/cached', { headers: AUTH }))
    expect(bad.status).toBe(400)

    const miss = await h.handle(
      req('/v1/weights/cached', { headers: { ...AUTH, 'x-weights-sha256': 'abc' } }),
    )
    expect(await miss.json()).toEqual({ ok: true, cached: false, kind: 'rollout' })

    h.setCached({ sha: 'abc', iterId: 'i1', file: 'f' })
    const hit = await h.handle(
      req('/v1/weights/cached', {
        headers: { ...AUTH, 'x-weights-sha256': 'abc', 'x-kind': 'intent' },
      }),
    )
    expect(await hit.json()).toEqual({ ok: true, cached: true, kind: 'intent' })
  })
})

describe('router：POST/GET 权重门', () => {
  it('缺 sha/iter ⇒ 400；非法 gzip ⇒ 400；超 64MB content-length ⇒ 413', async () => {
    const h = harness()
    const missing = await h.handle(req('/v1/weights', { method: 'POST', headers: AUTH }))
    expect(missing.status).toBe(400)

    const notGzip = await h.handle(
      req('/v1/weights', {
        method: 'POST',
        headers: { ...AUTH, 'x-weights-sha256': 'x', 'x-iter-id': 'i' },
        body: 'not gzip',
      }),
    )
    expect(notGzip.status).toBe(400)

    const tooBig = await h.handle(
      req('/v1/weights', {
        method: 'POST',
        headers: { ...AUTH, 'content-length': String(65 * 1024 * 1024) },
      }),
    )
    expect(tooBig.status).toBe(413)
  })

  it('sha 不符 ⇒ 400 且 rejected+1；不写桶', async () => {
    const h = harness()
    const body = gzipSync(Buffer.from('weights'))
    const res = await h.handle(
      req('/v1/weights', {
        method: 'POST',
        headers: { ...AUTH, 'x-weights-sha256': 'deadbeef', 'x-iter-id': 'i1' },
        body,
      }),
    )
    expect(res.status).toBe(400)
    expect(h.calls.rejected).toBe(1)
    expect(h.calls.put).toEqual([])
  })

  it('合法 gzip + sha ⇒ purged 200，带上 kind/course/iter，sweep/log 各一次', async () => {
    const h = harness()
    const raw = Buffer.from('weights-bytes')
    const digest = sha(raw)
    const res = await h.handle(
      req('/v1/weights', {
        method: 'POST',
        headers: {
          ...AUTH,
          'x-weights-sha256': digest,
          'x-iter-id': 'iter-7',
          'x-kind': 'intent',
          'x-course': 'c1',
        },
        body: gzipSync(raw),
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      cache: 'purged',
      course: 'c1',
      bucket: 3,
    })
    expect(h.calls.put).toEqual([
      { kind: 'intent', sha: digest, iterId: 'iter-7', course: 'c1', bytes: raw.length },
    ])
    expect(h.calls.swept).toBe(1)
    expect(h.calls.logs.length).toBe(1)
    expect(h.calls.logs[0]).toContain('course=c1 kind=intent')
  })

  it('同 sha 再 POST ⇒ 204 kept（不再 sweep/log）', async () => {
    const h = harness()
    const raw = Buffer.from('again')
    const digest = sha(raw)
    const headers = {
      ...AUTH,
      'x-weights-sha256': digest,
      'x-iter-id': 'iter-8',
      'x-kind': 'rollout',
    }
    const first = await h.handle(
      req('/v1/weights', { method: 'POST', headers, body: gzipSync(raw) }),
    )
    expect(first.status).toBe(200)
    const second = await h.handle(
      req('/v1/weights', { method: 'POST', headers, body: gzipSync(raw) }),
    )
    expect(second.status).toBe(204)
    expect(await second.text()).toBe('')
    expect(h.calls.swept).toBe(1)
    expect(h.calls.logs.length).toBe(1)
  })

  it('GET /v1/weights：空 sha 恒 false；写入后按 kind+course 命中', async () => {
    const h = harness()
    const raw = Buffer.from('get-me')
    const digest = sha(raw)
    const empty = await h.handle(req('/v1/weights?sha=', { headers: AUTH }))
    expect((await empty.json()).cached).toBe(false)

    await h.handle(
      req('/v1/weights', {
        method: 'POST',
        headers: {
          ...AUTH,
          'x-weights-sha256': digest,
          'x-iter-id': 'i',
          'x-kind': 'goal',
          'x-course': 'c2',
        },
        body: gzipSync(raw),
      }),
    )
    const hit = await h.handle(
      req(`/v1/weights?sha=${digest}&kind=goal&course=c2`, { headers: AUTH }),
    )
    expect(await hit.json()).toEqual({ sha: digest, kind: 'goal', course: 'c2', cached: true })
    const miss = await h.handle(
      req(`/v1/weights?sha=${digest}&kind=other&course=c2`, { headers: AUTH }),
    )
    expect((await miss.json()).cached).toBe(false)
  })
})

describe('router：/v1/task 校验顺序', () => {
  it('缺参数 ⇒ 400（语法先于权重）', async () => {
    const h = harness()
    const res = await h.handle(req('/v1/task', { headers: AUTH }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'missing/invalid query params' })
  })

  it('语法通过但权重未缓存 ⇒ 409', async () => {
    const h = harness()
    const res = await h.handle(req(taskQuery(), { headers: AUTH }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'wver not cached here' })
  })

  it('权重命中但后段参数非法 ⇒ 400（409 之后）', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    const res = await h.handle(req(taskQuery('&decisionK=0'), { headers: AUTH }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'decisionK invalid: 0' })
  })

  it('磁盘低于地板 ⇒ 503（权重与后段都通过之后）', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    h.setDiskFree(2047)
    const res = await h.handle(req(taskQuery(), { headers: AUTH }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'low disk: 2047MB' })
  })

  it('dev 代码切换中 ⇒ 503 code-updating（入口闸门，不进准入）', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    h.setCodeUpdating(true)
    const res = await h.handle(req(taskQuery(), { headers: AUTH }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'code-updating', retryAfter: 2 })
    expect(h.calls.admitted).toBe(0)
    expect(h.calls.released).toBe(0)
    h.setCodeUpdating(false)
  })

  it('准入 await 后才开始切代码 ⇒ 归还槽位并 503，不 spawn', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    h.setAdmit(async () => {
      h.setCodeUpdating(true)
    })
    const res = await h.handle(req(taskQuery(), { headers: AUTH }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'code-updating', retryAfter: 2 })
    expect(h.calls.admitted).toBe(1)
    expect(h.calls.released).toBe(1)
    expect(h.calls.runGame).toEqual([])
    expect(h.tasks.inflight.size).toBe(0)
    h.setCodeUpdating(false)
  })

  it('异步提交在准入后才开始切代码 ⇒ 归还槽位并 503，不 begin', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    h.setAdmit(async () => {
      h.setCodeUpdating(true)
    })
    const res = await h.handle(req(taskQuery(), { headers: { ...AUTH, 'x-async': '1' } }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'code-updating', retryAfter: 2 })
    expect(h.calls.admitted).toBe(1)
    expect(h.calls.released).toBe(1)
    expect(h.calls.begun).toEqual([])
    h.setCodeUpdating(false)
  })

  it('x-async:1 ⇒ 202 accepted；同键在飞 ⇒ 202 running（不重复 begin）', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    const parsed = parseTaskQuery(new URL(`http://x${taskQuery()}`).searchParams)
    if (!parsed.ok) throw new Error('fixture invalid')
    const key = taskKeyOf(taskKeyPartsOf(parsed.request))

    const first = await h.handle(req(taskQuery(), { headers: { ...AUTH, 'x-async': '1' } }))
    expect(first.status).toBe(202)
    expect(await first.json()).toEqual({ status: 'accepted', token: key })
    expect(h.calls.begun).toEqual([key])

    h.tasks.inflight.set(key, newInflightTask(7, 11))
    const again = await h.handle(req(taskQuery(), { headers: { ...AUTH, 'x-async': '1' } }))
    expect(await again.json()).toEqual({ status: 'running', token: key })
    expect(h.calls.begun).toEqual([key])
  })

  it('同步流：缓存值 == 对外值（stub runGame，零拷贝出口）', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    const payload = Buffer.from('pack-bytes')
    h.setRunGame(async () => payload)

    const res = await h.handle(req(taskQuery(), { headers: AUTH }))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.equals(payload)).toBe(true)

    const parsed = parseTaskQuery(new URL(`http://x${taskQuery()}`).searchParams)
    if (!parsed.ok) throw new Error('fixture invalid')
    const key = taskKeyOf(taskKeyPartsOf(parsed.request))
    expect(h.runtime.cache.get(key)?.equals(body)).toBe(true)
    expect(h.calls.admitted).toBe(1)
    expect(h.calls.released).toBe(1)
  })

  it('同步流：runGame 失败 ⇒ 流错误且释放槽位', async () => {
    const h = harness()
    h.setCached({ sha: 'a'.repeat(64), iterId: 'i1', file: 'w.json' })
    h.setRunGame(async () => {
      throw new Error('boom')
    })
    const res = await h.handle(req(taskQuery(), { headers: AUTH }))
    expect(res.status).toBe(200)
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(res.arrayBuffer()).rejects.toThrow('boom')
    expect(h.calls.released).toBe(1)
  })
})

describe('router：/v1/result 一次性消费', () => {
  it('缺参数 ⇒ 400；未知任务 ⇒ 404（missLog 一条）', async () => {
    const h = harness()
    expect((await h.handle(req('/v1/result', { headers: AUTH }))).status).toBe(400)
    const miss = await h.handle(
      req('/v1/result?iterId=i1&stage=7&seed=11&wver=x&maxTicks=100', { headers: AUTH }),
    )
    expect(miss.status).toBe(404)
    expect(h.calls.logs.some((l) => l.includes('/v1/result MISS'))).toBe(true)
  })

  it('失败一次性：首次 500，第二次 404；在飞 202；缓存 200', async () => {
    const h = harness()
    const parsed = parseTaskQuery(new URL(`http://x${taskQuery()}`).searchParams)
    if (!parsed.ok) throw new Error('fixture invalid')
    const key = taskKeyOf(taskKeyPartsOf(parsed.request))
    const poll = `/v1/result?iterId=i1&stage=7&seed=11&wver=${'a'.repeat(64)}&maxTicks=100`

    h.tasks.failedTasks.set(key, 'export failed')
    expect((await h.handle(req(poll, { headers: AUTH }))).status).toBe(500)
    expect((await h.handle(req(poll, { headers: AUTH }))).status).toBe(404)

    const runningTask = newInflightTask(7, 11)
    runningTask.startedAt = 1_699_999_990_000
    h.tasks.inflight.set(key, runningTask)
    const running = await h.handle(req(poll, { headers: AUTH }))
    expect(running.status).toBe(202)
    expect((await running.json()).status).toBe('running')

    h.tasks.inflight.delete(key)
    h.runtime.cache.put(key, Buffer.from('done'))
    const done = await h.handle(req(poll, { headers: AUTH }))
    expect(done.status).toBe(200)
    expect(Buffer.from(await done.arrayBuffer()).toString()).toBe('done')
  })
})

describe('router：/v1/cancel 与 /v1/update', () => {
  it('cancel：缺 key ⇒ 400；未知 key ⇒ 404；在飞 ⇒ cancelled/already', async () => {
    const h = harness()
    expect((await h.handle(req('/v1/cancel', { method: 'POST', headers: AUTH }))).status).toBe(400)

    const unknown = await h.handle(req('/v1/cancel?key=nope', { method: 'POST', headers: AUTH }))
    expect(unknown.status).toBe(404)

    h.tasks.inflight.set('k1', newInflightTask(7, 11))
    const first = await h.handle(req('/v1/cancel?key=k1', { method: 'POST', headers: AUTH }))
    expect(await first.json()).toEqual({ status: 'cancelled', key: 'k1' })
    const again = await h.handle(req('/v1/cancel?key=k1', { method: 'POST', headers: AUTH }))
    expect(await again.json()).toEqual({ status: 'already', key: 'k1' })
  })

  it('update：成功 200 且 changing 期间 409；完成后可重试', async () => {
    const h = harness()
    const ok = await h.handle(req('/v1/update', { method: 'POST', headers: AUTH }))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ ok: true, branch: 'main', changed: true })

    h.runtime.updating = true
    const busy = await h.handle(req('/v1/update', { method: 'POST', headers: AUTH }))
    expect(busy.status).toBe(409)
    h.runtime.updating = false
  })

  it('restart 在 grace 窗口内 ⇒ 409（协调器回声，不重启）', async () => {
    const h = harness()
    h.runtime.startedAt = Date.now()
    const res = await h.handle(req('/v1/restart', { method: 'POST', headers: AUTH }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('restart-grace-period')
  })
})

describe('router：/v1/status 与 /v1/ping', () => {
  it('status：wire 键齐全，且不混入能力位', async () => {
    const h = harness()
    const res = await h.handle(req('/v1/status', { headers: AUTH }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual([...STATUS_WIRE_KEYS].sort())
    expect(body.persistPoolSize).toBe(2)
    expect(body.persistFloor).toBe(4)
    expect(body).not.toHaveProperty('cancelSupport')
  })

  it('ping：19 个能力位来自 CAPABILITIES 单表，inflight 是数量', async () => {
    const h = harness()
    h.tasks.inflight.set('k1', newInflightTask(7, 11))
    const res = await h.handle(req('/v1/ping', { headers: AUTH }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.inflight).toBe(1)
    expect(body.devCodeSupport).toBe(false)
    for (const [key, value] of Object.entries(CAPABILITIES)) expect(body[key]).toBe(value)
  })
})
