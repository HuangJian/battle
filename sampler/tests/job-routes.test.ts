/**
 * ad-hoc 作业路由（/v1/bundle、/v1/code、/v1/job*）：真实 Request/Response，直接调路由 ——
 * 不起 server、不 spawn（执行器与入口探针注入）。覆盖：
 *  - 内容寻址探测/上传/哈希不符；
 *  - `/v1/code` 切换 generation；
 *  - 建作业的入口契约、训练优先 429、任务幂等（同 id 只跑一次）、结果轮询、删除；
 *  - 未知 job/坏 task 的 4xx。
 */
import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { createActiveCodeStore } from '../agent/active-code'
import { createBundleStore } from '../agent/dev-bundles'
import { createJobManager, sweepOrphanJobRoots, type JobTask } from '../agent/jobs'
import { createJobsRoute } from '../agent/routes/jobs'
import { bundleDigest, type SnapshotBootGuard } from '../code-snapshot'
import { computeCodeHashFromFiles } from '../codehash-files'

const AUTH = { authorization: 'Bearer test-secret' }

function sha(content: Buffer): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex')
}

function makeBundle(
  files: Record<string, string>,
  opts: { codeHash?: string; digest?: boolean } = {},
): {
  raw: Uint8Array<ArrayBuffer>
  hash: string
} {
  const contents = Object.entries(files).map(([p, text]) => ({
    path: p,
    content: Buffer.from(text),
  }))
  const digest = bundleDigest(contents)
  const hash = opts.codeHash ?? digest
  const entries = contents.map((file) => ({
    p: file.path,
    sha256: sha(file.content),
    d: file.content.toString('base64'),
  }))
  const json = JSON.stringify({
    v: 1,
    codeHash: hash,
    ...(opts.digest ? { digest } : {}),
    entries,
  })
  return { raw: new Uint8Array(gzipSync(Buffer.from(json))), hash }
}

function makeDevBundle(files: Record<string, string>): {
  raw: Uint8Array<ArrayBuffer>
  hash: string
} {
  const codeHash = computeCodeHashFromFiles(
    Object.entries(files)
      .filter(([p]) => p !== 'sampler/codehash-files.txt')
      .map(([p, text]) => ({ relPath: p, content: Buffer.from(text) })),
  )
  return makeBundle(files, { codeHash, digest: true })
}

function bootGuard(manifest: string, agent: Record<string, string> = {}): SnapshotBootGuard {
  return {
    manifestSha256: sha(Buffer.from(manifest)),
    agentDigests: new Map(Object.entries(agent).map(([p, text]) => [p, sha(Buffer.from(text))])),
  }
}

function req(pathname: string, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1:8901${pathname}`, {
    ...init,
    headers: { ...AUTH, ...(init.headers as Record<string, string> | undefined) },
  })
}

interface Harness {
  route: ReturnType<typeof createJobsRoute>
  bundles: ReturnType<typeof createBundleStore>
  activeCode: ReturnType<typeof createActiveCodeStore>
  runs: JobTask[]
  dir: string
  setBusy: (busy: boolean) => void
  setInflight: (n: number) => void
  isCodeUpdating: () => boolean
  prewarmCalls: number[]
  resetCalls: () => number
  setPrewarm: (fn: (target: number) => Promise<void>) => void
  setPoolReady: (n: number) => void
  switchCalls: () => number
  logs: string[]
}

function harness(bundleKeep = 5, guard?: SnapshotBootGuard, devCode = true): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sampler-jobs-'))
  const bundles = createBundleStore({ dir: path.join(dir, 'bundles') })
  const activeCode = createActiveCodeStore({
    generation: 0,
    root: '/repo',
    codeHash: 'f'.repeat(64),
    source: 'repo',
  })
  const runs: JobTask[] = []
  let busy = false
  let inflight = 0
  let codeUpdating = false
  let poolReady = 0
  let prewarmFn: ((target: number) => Promise<void>) | null = null
  const prewarmCalls: number[] = []
  let resetCalls = 0
  let switchCalls = 0
  const logs: string[] = []
  const jobs = createJobManager({
    bundles,
    jobsDir: path.join(dir, 'jobs'),
    allowJobs: true,
    maxConcurrent: 2,
    idleMs: 0,
    createRunner: () => ({
      run: async (task) => {
        runs.push(task)
        return { ok: true, result: { win: task.seed % 2 === 0, seed: task.seed } }
      },
      shutdown: () => {},
      stats: () => ({ workers: 0, busy: 0, queued: 0 }),
    }),
    probeEntry: async (_root, entry) =>
      entry.includes('no-runone') ? 'entry-contract: must export runOne(task)' : null,
  })
  const route = createJobsRoute({
    bundles,
    jobs,
    activeCode,
    isTrainingBusy: () => busy,
    inflightCount: () => inflight,
    workers: 2,
    poolReady: () => poolReady,
    prewarm: (target) => {
      prewarmCalls.push(target)
      return prewarmFn ? prewarmFn(target) : Promise.resolve()
    },
    resetPersistBreaker: () => {
      resetCalls++
    },
    bundleKeep,
    devCode,
    bootGuard: guard,
    setCodeUpdating: (value) => {
      codeUpdating = value
    },
    isCodeUpdating: () => codeUpdating,
    onCodeSwitch: () => {
      switchCalls++
    },
    log: (line) => logs.push(line),
  })
  return {
    route,
    bundles,
    activeCode,
    runs,
    dir,
    setBusy: (value) => {
      busy = value
    },
    setInflight: (n) => {
      inflight = n
    },
    isCodeUpdating: () => codeUpdating,
    prewarmCalls,
    resetCalls: () => resetCalls,
    setPrewarm: (fn) => {
      prewarmFn = fn
    },
    setPoolReady: (n) => {
      poolReady = n
    },
    switchCalls: () => switchCalls,
    logs,
  }
}

const JOB_ID = 'a'.repeat(16) + '-' + 'b'.repeat(16)

async function upload(h: Harness, files: Record<string, string>): Promise<string> {
  const bundle = makeBundle(files)
  const url = new URL(`http://127.0.0.1:8901/v1/bundle?sha=${bundle.hash}`)
  const res = await h.route(
    req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
    url,
  )
  expect(res.status).toBe(200)
  return bundle.hash
}

async function createJob(
  h: Harness,
  bundleHash: string,
  entry = 'tmp/entry.ts',
): Promise<Response> {
  const url = new URL('http://127.0.0.1:8901/v1/job')
  return h.route(
    req('/v1/job', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: JOB_ID, bundleHash, entry, workers: 2 }),
    }),
    url,
  )
}

async function poll(
  h: Harness,
  token: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  for (let i = 0; i < 50; i++) {
    const url = new URL(
      `http://127.0.0.1:8901/v1/job/result?jobId=${JOB_ID}&token=${encodeURIComponent(token)}`,
    )
    const res = await h.route(req(url.pathname + url.search), url)
    const body = (await res.json()) as Record<string, unknown>
    if (res.status !== 202) return { status: res.status, body }
    await Bun.sleep(2)
  }
  throw new Error('poll did not finish')
}

describe('ad-hoc 作业路由：bundle 与 code', () => {
  it('--dev-code 关闭：GET/POST /v1/code 都 404，且不落 bundle / 不切 active', async () => {
    const h = harness(5, undefined, false)
    const bundle = makeBundle({ 'tmp/entry.ts': 'export function runOne() { return 1 }' })
    const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}`)
    const post = await h.route(
      req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
      url,
    )
    expect(post.status).toBe(404)
    expect(h.activeCode.current().generation).toBe(0)
    expect(h.bundles.has(bundle.hash)).toBe(false)

    const get = await h.route(req(url.pathname + url.search), url)
    expect(get.status).toBe(404)
  })

  it('GET 探测未命中 → POST 上传 → 再探测命中；disc 不符 422', async () => {
    const h = harness()
    const bundle = makeBundle({ 'tmp/entry.ts': 'export function runOne() { return 1 }' })
    const probeUrl = new URL(`http://127.0.0.1:8901/v1/bundle?sha=${bundle.hash}`)
    const miss = await h.route(req(probeUrl.pathname + probeUrl.search), probeUrl)
    expect(((await miss.json()) as { cached: boolean }).cached).toBe(false)

    const postUrl = new URL(`http://127.0.0.1:8901/v1/bundle?sha=${bundle.hash}`)
    const stored = await h.route(
      req(postUrl.pathname + postUrl.search, { method: 'POST', body: bundle.raw }),
      postUrl,
    )
    expect(stored.status).toBe(200)
    const storedBody = (await stored.json()) as { codeHash: string; cached: boolean }
    expect(storedBody.codeHash).toBe(bundle.hash)
    expect(storedBody.cached).toBe(false)

    const hit = await h.route(req(probeUrl.pathname + probeUrl.search), probeUrl)
    expect(((await hit.json()) as { cached: boolean }).cached).toBe(true)

    const badUrl = new URL(`http://127.0.0.1:8901/v1/bundle?sha=${'0'.repeat(64)}`)
    const bad = await h.route(
      req(badUrl.pathname + badUrl.search, { method: 'POST', body: bundle.raw }),
      badUrl,
    )
    expect(bad.status).toBe(422)
  })

  it('/v1/code 上传后切换 activeCode generation（同 hash 幂等）', async () => {
    const manifest = 'src/a.ts\n'
    const h = harness(5, bootGuard(manifest))
    const bundle = makeDevBundle({
      'sampler/codehash-files.txt': manifest,
      'src/a.ts': 'export const a = 1',
    })
    const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}`)
    h.setPoolReady(1)
    const res = await h.route(
      req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
      url,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      generation: number
      codeHash: string
      pool: { ready: number; target: number }
    }
    expect(body.generation).toBe(1)
    expect(body.codeHash).toBe(bundle.hash)
    expect(body.pool).toEqual({ ready: 1, target: 2 })
    expect(h.activeCode.current().generation).toBe(1)
    expect(h.activeCode.current().source).toBe('dev')

    const again = await h.route(
      req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
      url,
    )
    const againBody = (await again.json()) as {
      generation: number
      pool: { ready: number; target: number }
    }
    expect(againBody.generation).toBe(1)
    expect(againBody.pool).toEqual({ ready: 1, target: 2 })

    const probe = await h.route(req(url.pathname + url.search), url)
    expect((await probe.json()) as { cached: boolean; active: boolean; codeHash: string }).toEqual({
      cached: true,
      codeHash: bundle.hash,
      active: true,
    })
  })

  it('bundle stats 只统计完整快照', async () => {
    const h = harness()
    const bundle = makeBundle({ 'tmp/entry.ts': 'export function runOne() { return 1 }' })
    const url = new URL(`http://127.0.0.1:8901/v1/bundle?sha=${bundle.hash}`)
    expect(
      (await h.route(req(url.pathname + url.search, { method: 'POST', body: bundle.raw }), url))
        .status,
    ).toBe(200)
    expect(h.bundles.stats().snapshots).toBe(1)
    expect(h.bundles.stats().bytes).toBeGreaterThan(0)
  })

  it('/v1/code 有在飞任务 ⇒ 409 busy/inflight，不读包也不切代码', async () => {
    const manifest = 'src/a.ts\n'
    const h = harness(5, bootGuard(manifest))
    h.setInflight(1)
    const bundle = makeDevBundle({
      'sampler/codehash-files.txt': manifest,
      'src/a.ts': 'export const a = 1',
    })
    const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}`)
    const res = await h.route(
      req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
      url,
    )
    expect(res.status).toBe(409)
    expect((await res.json()) as { error: string; reason: string }).toMatchObject({
      error: 'busy',
      reason: 'inflight',
    })
    expect(h.activeCode.current().generation).toBe(0)
    expect(h.isCodeUpdating()).toBe(false)
    expect(h.bundles.has(bundle.hash)).toBe(false)
  })

  it('读 body 前就置 codeUpdating：并发第二个 POST 直接 409 updating', async () => {
    const manifest = 'src/a.ts\n'
    const h = harness(5, bootGuard(manifest))
    const bundle = makeDevBundle({
      'sampler/codehash-files.txt': manifest,
      'src/a.ts': 'export const a = 1',
    })
    const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}`)
    let releaseBody!: (buf: ArrayBuffer) => void
    const slow = req(url.pathname + url.search, { method: 'POST' })
    Object.defineProperty(slow, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>((resolve) => (releaseBody = resolve)),
    })
    const first = h.route(slow, url)
    await Bun.sleep(0)
    expect(h.isCodeUpdating()).toBe(true)

    const second = await h.route(
      req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
      url,
    )
    expect(second.status).toBe(409)
    expect((await second.json()) as { reason: string }).toMatchObject({ reason: 'updating' })

    releaseBody(
      bundle.raw.buffer.slice(bundle.raw.byteOffset, bundle.raw.byteOffset + bundle.raw.byteLength),
    )
    const ok = await first
    expect(ok.status).toBe(200)
    expect(h.activeCode.current().generation).toBe(1)
    expect(h.isCodeUpdating()).toBe(false)
  })

  it('X-Prewarm-Workers 夹到 0..workers；prewarm=wait 保持闸门到预热完成', async () => {
    const manifest = 'src/a.ts\n'
    const h = harness(5, bootGuard(manifest))
    let releaseWarm!: () => void
    h.setPrewarm(
      () =>
        new Promise<void>((resolve) => {
          releaseWarm = resolve
        }),
    )
    const bundle = makeDevBundle({
      'sampler/codehash-files.txt': manifest,
      'src/a.ts': 'export const a = 1',
    })
    const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}&prewarm=wait`)
    const pending = h.route(
      req(url.pathname + url.search, {
        method: 'POST',
        headers: { 'x-prewarm-workers': '9' },
        body: bundle.raw,
      }),
      url,
    )
    await Bun.sleep(0)
    expect(h.prewarmCalls).toEqual([2])
    expect(h.isCodeUpdating()).toBe(true)
    releaseWarm()
    const res = await pending
    expect(res.status).toBe(200)
    expect((await res.json()) as { prewarm: string }).toMatchObject({ prewarm: 'done' })
    expect(h.resetCalls()).toBe(1)
    expect(h.isCodeUpdating()).toBe(false)
  })

  it('X-Prewarm-Workers 0 / 2 / workers（缺省）三档，且幂等不重复预热', async () => {
    const cases: Array<{ header?: string; want: number }> = [
      { header: '0', want: 0 },
      { header: '2', want: 2 },
      { want: 2 },
      { header: '99', want: 2 },
    ]
    for (const c of cases) {
      const manifest = 'src/a.ts\n'
      const h = harness(5, bootGuard(manifest))
      const bundle = makeDevBundle({
        'sampler/codehash-files.txt': manifest,
        'src/a.ts': `export const a = ${c.want}`,
      })
      const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}`)
      const res = await h.route(
        req(url.pathname + url.search, {
          method: 'POST',
          headers: c.header === undefined ? {} : { 'x-prewarm-workers': c.header },
          body: bundle.raw,
        }),
        url,
      )
      expect(res.status).toBe(200)
      expect(h.prewarmCalls).toEqual(c.want > 0 ? [c.want] : [])
      expect(((await res.json()) as { prewarm: string }).prewarm).toBe(
        c.want > 0 ? 'started' : 'skipped',
      )
      expect(h.switchCalls()).toBe(1)

      // 同 hash 幂等：不重置 breaker/不重复预热/不清缓存。
      const again = await h.route(
        req(url.pathname + url.search, {
          method: 'POST',
          headers: c.header === undefined ? {} : { 'x-prewarm-workers': c.header },
          body: bundle.raw,
        }),
        url,
      )
      expect(again.status).toBe(200)
      expect(h.prewarmCalls).toEqual(c.want > 0 ? [c.want] : [])
      expect(h.switchCalls()).toBe(1)
    }
  })

  it('预热失败：?prewarm=wait 仍回 200（只影响首波，不阻断代码切换）', async () => {
    const manifest = 'src/a.ts\n'
    const h = harness(5, bootGuard(manifest))
    h.setPrewarm(() => Promise.reject(new Error('weak box')))
    const bundle = makeDevBundle({
      'sampler/codehash-files.txt': manifest,
      'src/a.ts': 'export const a = 1',
    })
    const url = new URL(`http://127.0.0.1:8901/v1/code?sha=${bundle.hash}&prewarm=wait`)
    const res = await h.route(
      req(url.pathname + url.search, { method: 'POST', body: bundle.raw }),
      url,
    )
    expect(res.status).toBe(200)
    expect((await res.json()) as { prewarm: string }).toMatchObject({ prewarm: 'done' })
    expect(h.activeCode.current().generation).toBe(1)
    expect(h.isCodeUpdating()).toBe(false)
    expect(h.logs.some((line) => line.includes('code prewarm failed'))).toBe(true)
  })

  it('/v1/code 拒绝清单与 codeHash 不一致、agent/清单漂移', async () => {
    const manifest = 'src/a.ts\n'
    const files = { 'sampler/codehash-files.txt': manifest, 'src/a.ts': 'export const a = 1' }
    const wrongHash = makeBundle(files, { codeHash: 'f'.repeat(64), digest: true })
    const h = harness(5, bootGuard(manifest))
    const badHash = await h.route(
      req(`/v1/code?sha=${wrongHash.hash}`, { method: 'POST', body: wrongHash.raw }),
      new URL(`http://127.0.0.1:8901/v1/code?sha=${wrongHash.hash}`),
    )
    expect(badHash.status).toBe(422)
    expect(((await badHash.json()) as { error: string }).error).toBe('codehash-mismatch')
    expect(h.activeCode.current().generation).toBe(0)

    const changed = makeDevBundle({ ...files, 'sampler/codehash-files.txt': 'src/a.ts\n# x\n' })
    const changedRes = await h.route(
      req(`/v1/code?sha=${changed.hash}`, { method: 'POST', body: changed.raw }),
      new URL(`http://127.0.0.1:8901/v1/code?sha=${changed.hash}`),
    )
    expect(changedRes.status).toBe(409)
    expect(((await changedRes.json()) as { error: string }).error).toBe('manifest-changed')

    const agentChanged = makeBundle(
      { ...files, 'sampler/agent.ts': '// changed\n' },
      {
        codeHash: computeCodeHashFromFiles([
          { relPath: 'src/a.ts', content: Buffer.from(files['src/a.ts']) },
        ]),
        digest: true,
      },
    )
    const guard = bootGuard(manifest, { 'sampler/agent.ts': '// original\n' })
    const h2 = harness(5, guard)
    const agentRes = await h2.route(
      req(`/v1/code?sha=${agentChanged.hash}`, { method: 'POST', body: agentChanged.raw }),
      new URL(`http://127.0.0.1:8901/v1/code?sha=${agentChanged.hash}`),
    )
    expect(agentRes.status).toBe(409)
    expect(((await agentRes.json()) as { error: string }).error).toBe('agent-code-changed')
  })
})

describe('ad-hoc 作业路由：/v1/job*', () => {
  it('入口没有 runOne ⇒ 422 entry-contract，作业不建', async () => {
    const h = harness()
    const bundleHash = await upload(h, {
      'tmp/entry.ts': 'export const nope = 1',
      'tmp/no-runone.ts': 'export const nope = 1',
    })
    const res = await createJob(h, bundleHash, 'tmp/no-runone.ts')
    expect(res.status).toBe(422)
    expect(((await res.json()) as { error: string }).error).toBe('entry-contract')
  })

  it('提交 202 + token；同 (jobId,id) 幂等只跑一次；轮询 200 拿结果', async () => {
    const h = harness()
    const bundleHash = await upload(h, {
      'tmp/entry.ts': 'export function runOne() { return 1 }',
    })
    expect((await createJob(h, bundleHash)).status).toBe(200)

    const url = new URL('http://127.0.0.1:8901/v1/job/task')
    const task = { id: 7, game: 3, seed: 42, params: { arm: 'a' } }
    const first = await h.route(
      req('/v1/job/task', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId: JOB_ID, task }),
      }),
      url,
    )
    expect(first.status).toBe(202)
    const accepted = (await first.json()) as { token: string }
    expect(accepted.token).toBe(`${JOB_ID}:7`)

    const second = await h.route(
      req('/v1/job/task', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId: JOB_ID, task }),
      }),
      url,
    )
    expect(second.status).toBe(202)
    expect(((await second.json()) as { token: string }).token).toBe(accepted.token)
    expect(h.runs.length).toBe(1)

    const done = await poll(h, accepted.token)
    expect(done.status).toBe(200)
    expect(done.body.ok).toBe(true)
    expect(done.body.result).toEqual({ win: true, seed: 42 })
  })

  it('训练 lease 有效 ⇒ 429 training-busy；未知 job ⇒ 404；坏 task ⇒ 400', async () => {
    const h = harness()
    const bundleHash = await upload(h, {
      'tmp/entry.ts': 'export function runOne() { return 1 }',
    })
    expect((await createJob(h, bundleHash)).status).toBe(200)
    const url = new URL('http://127.0.0.1:8901/v1/job/task')
    const body = JSON.stringify({ jobId: JOB_ID, task: { id: 0, game: 0, seed: 1, params: {} } })
    h.setBusy(true)
    const busy = await h.route(
      req('/v1/job/task', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
      url,
    )
    expect(busy.status).toBe(429)
    expect(((await busy.json()) as { error: string }).error).toBe('training-busy')
    h.setBusy(false)

    const unknown = await h.route(
      req('/v1/job/task', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jobId: 'c'.repeat(16) + '-' + 'd'.repeat(16),
          task: { id: 0, game: 0, seed: 1, params: {} },
        }),
      }),
      url,
    )
    expect(unknown.status).toBe(404)

    const bad = await h.route(
      req('/v1/job/task', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId: JOB_ID, task: { id: -1, game: 0, seed: 1, params: {} } }),
      }),
      url,
    )
    expect(bad.status).toBe(400)
  })

  it('DELETE 回收作业；之后 GET / task 都是 404', async () => {
    const h = harness()
    const bundleHash = await upload(h, {
      'tmp/entry.ts': 'export function runOne() { return 1 }',
    })
    expect((await createJob(h, bundleHash)).status).toBe(200)
    const url = new URL(`http://127.0.0.1:8901/v1/job/${JOB_ID}`)
    const del = await h.route(req(url.pathname, { method: 'DELETE' }), url)
    expect(del.status).toBe(200)
    const get = await h.route(req(url.pathname), url)
    expect(get.status).toBe(404)
  })

  it('bundle 引用计数：活跃作业的 bundle 不被 LRU 删；作业删除后才进候选', async () => {
    const h = harness(5)
    const pinned = await upload(h, {
      'tmp/entry.ts': 'export function runOne() { return 1 }',
    })
    expect((await createJob(h, pinned)).status).toBe(200)
    // 把 pinned 目录钉成最旧（不靠上传顺序的 mtime 分辨率），再传满 keep。
    fs.utimesSync(h.bundles.rootFor(pinned), new Date(0), new Date(0))
    for (let i = 0; i < 6; i++)
      await upload(h, { 'tmp/entry.ts': `export function runOne() { return ${i + 2} }` })
    expect(h.bundles.has(pinned)).toBe(true)

    const del = await h.route(
      req(`/v1/job/${JOB_ID}`, { method: 'DELETE' }),
      new URL(`http://127.0.0.1:8901/v1/job/${JOB_ID}`),
    )
    expect(del.status).toBe(200)
    // DELETE 后引用解除，同一次 prune 就把最旧的 pinned 收回 LRU 候选。
    expect(h.bundles.has(pinned)).toBe(false)
  })

  it('启动孤儿清理：只删合法 jobId 根，保护集合与未知文件不动', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sampler-job-roots-'))
    const live = 'a'.repeat(16) + '-' + 'b'.repeat(16)
    const orphan = 'c'.repeat(16) + '-' + 'd'.repeat(16)
    fs.mkdirSync(path.join(dir, live))
    fs.mkdirSync(path.join(dir, orphan))
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me')
    expect(sweepOrphanJobRoots(dir, [live])).toEqual([orphan])
    expect(fs.existsSync(path.join(dir, live))).toBe(true)
    expect(fs.existsSync(path.join(dir, orphan))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'notes.txt'))).toBe(true)
  })
})
