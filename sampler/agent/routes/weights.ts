/**
 * 权重路由（W4-1）：kept 探针 / POST 落盘 / GET 预检。
 *
 * 从 `router.ts` 原样搬出；认证仍由 router 统一做，这里只处理已鉴权请求。
 * 三条路径的 400/413/204/200 文案与旧实现逐字节一致。
 */
import { gunzipSync } from 'node:zlib'
import { jsonResponse } from '../http'
import type { WeightsState, WeightStore } from '../weights'
import type { RouteHandler } from '../router'

export interface WeightsRouteDeps {
  weights: Pick<WeightStore, 'put'>
  weightsOf: (kind: string, sha: string, course?: string) => WeightsState | null
  sweepWorkdir: () => void
  log: (line: string) => void
  onRejected: () => void
}

export function createWeightsRoute(deps: WeightsRouteDeps): RouteHandler {
  return async (req, url) => {
    // kept 短路径探针（2026-09-19）：只查内存桶/磁盘回查，不读 body。
    if (req.method === 'GET' && url.pathname === '/v1/weights/cached') {
      const claimedSha = req.headers.get('x-weights-sha256') ?? ''
      const kind = req.headers.get('x-kind') ?? 'rollout'
      if (!claimedSha) return jsonResponse({ error: 'missing x-weights-sha256' }, 400)
      // 探针头不带 course（旧 trainer 也不带）⇒ 第三跳「任意同 kind 桶」兜底。
      const cached = deps.weightsOf(kind, claimedSha) !== null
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
        deps.onRejected()
        return jsonResponse(
          { error: `sha mismatch: header=${claimedSha} actual=${actualSha}` },
          400,
        )
      }
      const kind = req.headers.get('x-kind') ?? 'rollout'
      const course = req.headers.get('x-course') ?? ''
      const stored = deps.weights.put(kind, actualSha, weightsBytes, iterId, course)
      // 204 不带 body（HTTP 语义；旧实现经 jsonResponse 带了一小段 JSON）。
      if (stored.cache === 'kept') return new Response(null, { status: 204 })
      deps.sweepWorkdir()
      deps.log(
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
        cached: Boolean(sha) && deps.weightsOf(kind, sha, course) !== null,
      })
    }

    return jsonResponse({ error: 'not found' }, 404)
  }
}
