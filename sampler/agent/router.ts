/**
 * HTTP 路由（W3b）：鉴权、公开池页、权重 cached/POST/GET 三门先过这里；
 * 其余（cancel/update/restart/task/result/status/ping）交给 `rest`。
 *
 * 拆出来的目的：鉴权与权重门可以用真实 `Request` 做集成测试，不必起 `Bun.serve`
 * 或 spawn worker。
 */
import { timingSafeEqual } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { jsonResponse } from './http'
import type { WeightsState, WeightStore } from './weights'

export interface RouterOptions {
  authKey: () => string
  weights: Pick<WeightStore, 'put'>
  weightsOf: (kind: string, sha: string, course?: string) => WeightsState | null
  sweepWorkdir: () => void
  log: (line: string) => void
  onRejected: () => void
  /** 公开池页（无鉴权）；返回 null = 404。 */
  poolPage: () => Promise<Response | null>
  /** 已鉴权的其余路由。 */
  rest: (req: Request) => Promise<Response>
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export function createRouter(opts: RouterOptions): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url)
    // 节点池监控页（③）：公开只读、无密钥渲染；仅主控机（配置含 nodes）有内容。
    if (req.method === 'GET' && (url.pathname === '/pool' || url.pathname === '/pool/')) {
      return (
        (await opts.poolPage()) ??
        new Response('pool page disabled (no nodes in rl-config.json)', { status: 404 })
      )
    }

    const auth = req.headers.get('authorization') ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!token || !safeEqual(token, opts.authKey()))
      return jsonResponse({ error: 'unauthorized' }, 401)

    // kept 短路径探针（2026-09-19）：只查内存桶/磁盘回查，不读 body。
    if (req.method === 'GET' && url.pathname === '/v1/weights/cached') {
      const claimedSha = req.headers.get('x-weights-sha256') ?? ''
      const kind = req.headers.get('x-kind') ?? 'rollout'
      if (!claimedSha) return jsonResponse({ error: 'missing x-weights-sha256' }, 400)
      // 探针头不带 course（旧 trainer 也不带）⇒ 第三跳「任意同 kind 桶」兜底。
      const cached = opts.weightsOf(kind, claimedSha) !== null
      return jsonResponse({ ok: true, cached, kind }, 200)
    }

    if (req.method === 'POST' && url.pathname === '/v1/weights') {
      const declared = req.headers.get('content-length') ?? '0'
      if (parseInt(declared, 10) > 64 * 1024 * 1024)
        return jsonResponse({ error: 'payload too large' }, 413)
      const claimedSha = req.headers.get('x-weights-sha256') ?? ''
      const iterId = req.headers.get('x-iter-id') ?? ''
      if (!claimedSha || !iterId)
        return jsonResponse({ error: 'missing x-weights-sha256/x-iter-id' }, 400)
      const raw = Buffer.from(await req.arrayBuffer())
      let weightsBytes: Buffer
      try {
        weightsBytes = gunzipSync(raw)
      } catch {
        return jsonResponse({ error: 'body is not valid gzip' }, 400)
      }
      const actualSha = new Bun.CryptoHasher('sha256').update(weightsBytes).digest('hex')
      if (actualSha !== claimedSha) {
        opts.onRejected()
        return jsonResponse(
          { error: `sha mismatch: header=${claimedSha} actual=${actualSha}` },
          400,
        )
      }
      const kind = req.headers.get('x-kind') ?? 'rollout'
      const course = req.headers.get('x-course') ?? ''
      const stored = opts.weights.put(kind, actualSha, weightsBytes, iterId, course)
      // 204 不带 body（HTTP 语义；旧实现经 jsonResponse 带了一小段 JSON）。
      if (stored.cache === 'kept') return new Response(null, { status: 204 })
      opts.sweepWorkdir()
      opts.log(
        `[sampler-agent] weights[course=${course || '-'} kind=${kind}] ` +
          `switched -> ${actualSha.slice(0, 12)}… (buckets=${stored.bucketSize})`,
      )
      return jsonResponse({ ok: true, cache: 'purged', course, bucket: stored.bucketSize }, 200)
    }

    // ---- 权重预检（2026-09-18 多课程）：“你有这个 sha 吗” ----
    if (req.method === 'GET' && url.pathname === '/v1/weights') {
      const sha = url.searchParams.get('sha') ?? ''
      const kind = url.searchParams.get('kind') ?? 'rollout'
      const course = url.searchParams.get('course') ?? ''
      return jsonResponse({
        sha,
        kind,
        course,
        cached: Boolean(sha) && opts.weightsOf(kind, sha, course) !== null,
      })
    }

    return opts.rest(req)
  }
}
