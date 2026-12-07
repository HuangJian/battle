/**
 * 鉴权 + 权重门 HTTP 集成（W3b）：真实 Request/Response，不起 server、不 spawn。
 */
import { describe, expect, it } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { createRouter, type RouterOptions } from '../agent/router'
import type { WeightsState, WeightStore } from '../agent/weights'

const AUTH = { authorization: 'Bearer test-secret' }

function sha(body: Buffer): string {
  return new Bun.CryptoHasher('sha256').update(body).digest('hex')
}

function harness(overrides: Partial<RouterOptions> = {}) {
  const calls: {
    put: { kind: string; sha: string; iterId: string; course?: string; bytes: number }[]
    swept: number
    rejected: number
    logs: string[]
    rest: string[]
  } = { put: [], swept: 0, rejected: 0, logs: [], rest: [] }

  let cached: WeightsState | null = null
  const putCache = new Set<string>()

  const weights: Pick<WeightStore, 'put'> = {
    put(kind, digest, bytes, iterId, course) {
      calls.put.push({ kind, sha: digest, iterId, course, bytes: bytes.length })
      if (putCache.has(`${kind}:${digest}`)) return { cache: 'kept' }
      putCache.add(`${kind}:${digest}`)
      return { cache: 'purged', bucketSize: 3 }
    },
  }

  const opts: RouterOptions = {
    authKey: () => 'test-secret',
    weights,
    weightsOf: (kind, digest, course) => {
      if (cached?.sha === digest) return cached
      if (putCache.has(`${kind}:${digest}`))
        return {
          sha: digest,
          iterId: course ?? '',
          file: `weights-${kind}-${digest.slice(0, 16)}.json`,
        }
      return null
    },
    sweepWorkdir: () => {
      calls.swept++
    },
    log: (line) => calls.logs.push(line),
    onRejected: () => {
      calls.rejected++
    },
    poolPage: async () => new Response('<html>pool</html>', { status: 200 }),
    rest: async (req) => {
      calls.rest.push(new URL(req.url).pathname)
      return new Response('rest', { status: 202 })
    },
    ...overrides,
  }
  const handle = createRouter(opts)
  return {
    handle,
    calls,
    setCached: (v: WeightsState | null) => {
      cached = v
    },
  }
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1:8901${path}`, init)
}

describe('router：鉴权', () => {
  it('无 Authorization / 非 Bearer / 错 token ⇒ 401，且不进 rest', async () => {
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
    expect(h.calls.rest).toEqual([])
  })

  it('公开池页不鉴权；无池页回调内容 ⇒ 200 HTML', async () => {
    const h = harness()
    for (const path of ['/pool', '/pool/']) {
      const res = await h.handle(req(path))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('<html>pool</html>')
    }
    expect(h.calls.rest).toEqual([])
  })

  it('池页回调返回 null ⇒ 404 disabled', async () => {
    const h = harness({ poolPage: async () => null })
    const res = await h.handle(req('/pool'))
    expect(res.status).toBe(404)
  })

  it('鉴权通过后非权重路由原样交给 rest，方法/路径不变', async () => {
    const h = harness()
    const res = await h.handle(req('/v1/status', { headers: AUTH }))
    expect(res.status).toBe(202)
    expect(h.calls.rest).toEqual(['/v1/status'])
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
