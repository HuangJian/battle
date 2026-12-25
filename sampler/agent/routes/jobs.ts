/**
 * ad-hoc 作业路由（plan/ad-hoc-sim-jobs.plan.md §5.2）。
 *
 *   GET  /v1/bundle?sha=   缓存探测（命中 = 无需传字节）
 *   POST /v1/bundle?sha=   上传 gzip dev-json-v1 bundle（只存不激活）
 *   GET  /v1/code?sha=     训练侧 dev 快照探测（与 bundle 同格式）
 *   POST /v1/code          上传并**切换** activeCode（generation + 1）
 *   POST /v1/job           建作业（bundle 必须已上传）
 *   POST /v1/job/task      {jobId, task} → 202 + token（同 key 幂等）
 *   GET  /v1/job/result    ?jobId=&token= → 200 完成 / 202 在跑 / 404 未知
 *   GET  /v1/job/:id       作业状态
 *   DELETE /v1/job/:id     停止接单、回收池、清可写根
 *
 * 方法不匹配仍回 404（与既有路由一致）；训练优先由 route 层 429 `training-busy`。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  bundleErrorStatus,
  DevBundleError,
  verifyAgentRoot,
  verifySnapshotCodeHash,
  type SnapshotBootGuard,
} from '../../code-snapshot'
import type { ActiveCodeStore } from '../active-code'
import type { BundleStore } from '../dev-bundles'
import { jsonResponse } from '../http'
import { JobsError, type JobManager } from '../jobs'
import type { RouteHandler } from '../router'

const MAX_JSON_BYTES = 256 * 1024
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024

export interface JobsRouteDeps {
  bundles: BundleStore
  jobs: JobManager
  activeCode: ActiveCodeStore
  /** 训练 lease 有效或在飞训练任务 > 0。 */
  isTrainingBusy: () => boolean
  /** 当前在飞训练任务数（切换 dev 代码前必须为 0）。 */
  inflightCount?: () => number
  /** 训练池槽数（`X-Prewarm-Workers` 的缺省/上界）。 */
  workers: number
  /** 当前 active generation 已就绪的 worker 数（`/v1/code.pool.ready`）。 */
  poolReady?: () => number
  /** 切换后按新代码根预热；target 已由路由夹到 0..workers。 */
  prewarm?: (target: number) => Promise<void>
  /** 切代码不是 worker 故障：清停补位熔断。 */
  resetPersistBreaker?: () => void
  /** bundle 保留个数（active 之外的 LRU）。 */
  bundleKeep: number
  /** `--dev-code`：关闭时 `/v1/code` 与旧 agent 一样返回 404（不支持）。 */
  devCode: boolean
  /** activeCode 切换闸门（不切时缺省 no-op）。 */
  setCodeUpdating?: (value: boolean) => void
  isCodeUpdating?: () => boolean
  /** 切换成功后清结果缓存/失败表。 */
  onCodeSwitch?: () => void
  /** 启动时锁存的 agent 清单/字节；缺省只验清单与 codeHash（测试可注入）。 */
  bootGuard?: SnapshotBootGuard
  log: (line: string) => void
}

function errorResponse(code: string, message: string, status: number): Response {
  return jsonResponse({ error: code, detail: message }, status)
}

function busyResponse(reason: 'inflight' | 'updating'): Response {
  return jsonResponse({ error: 'busy', reason }, 409)
}

/** `X-Prewarm-Workers`：缺省 = workers；非数字回退缺省；越界夹到 0..workers。 */
function prewarmTarget(req: Request, workers: number): number {
  const raw = req.headers.get('x-prewarm-workers')
  if (raw === null || raw.trim() === '') return workers
  const n = Number(raw)
  if (!Number.isFinite(n)) return workers
  return Math.max(0, Math.min(workers, Math.trunc(n)))
}

function asError(e: unknown): Response {
  if (e instanceof JobsError) return errorResponse(e.code, e.message, e.status)
  if (e instanceof DevBundleError)
    return errorResponse(e.code, e.message, bundleErrorStatus(e.code))
  if (e instanceof SyntaxError) return errorResponse('bad-json', e.message, 400)
  return errorResponse('internal-error', e instanceof Error ? e.message : String(e), 500)
}

async function readBody(req: Request, max: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > max)
    throw new JobsError('bad-request', `body ${declared} > ${max}`, 413)
  const buf = new Uint8Array(await req.arrayBuffer())
  if (buf.length > max) throw new JobsError('bad-request', `body ${buf.length} > ${max}`, 413)
  return buf
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const raw = await readBody(req, MAX_JSON_BYTES)
  const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new JobsError('bad-request', 'body must be a JSON object', 400)
  return parsed as Record<string, unknown>
}

export function createJobsRoute(deps: JobsRouteDeps): RouteHandler {
  /** 引用计数：活跃作业的 bundle + 训练 dev 快照的 bundle 永不按 LRU 删。 */
  const pruneBundles = (): void => {
    const pinned = new Set(deps.jobs.list().map((job) => job.bundleHash))
    const active = deps.activeCode.current()
    if (/^[0-9a-f]{64}$/.test(active.codeHash)) pinned.add(active.codeHash)
    deps.bundles.prune(deps.bundleKeep, pinned)
  }

  return async (req, url) => {
    try {
      if (url.pathname === '/v1/bundle') {
        if (req.method === 'GET') {
          const sha = url.searchParams.get('sha') ?? ''
          return jsonResponse({ cached: deps.bundles.has(sha), codeHash: sha })
        }
        if (req.method !== 'POST') return jsonResponse({ error: 'not found' }, 404)
        const sha = url.searchParams.get('sha') ?? ''
        const raw = await readBody(req, MAX_BUNDLE_BYTES)
        const stored = deps.bundles.ensure(raw, sha && /^[0-9a-f]{64}$/.test(sha) ? sha : undefined)
        pruneBundles()
        return jsonResponse({
          ok: true,
          codeHash: stored.codeHash,
          cached: stored.cached,
          entries: stored.entries,
        })
      }

      if (url.pathname === '/v1/code') {
        if (!deps.devCode) return jsonResponse({ error: 'not found' }, 404)
        if (req.method === 'GET') {
          const sha = url.searchParams.get('sha') ?? ''
          const active = deps.activeCode.current().codeHash
          return jsonResponse({
            cached: deps.bundles.has(sha),
            codeHash: active,
            active: active === sha,
          })
        }
        if (req.method !== 'POST') return jsonResponse({ error: 'not found' }, 404)
        if (deps.isCodeUpdating?.()) return busyResponse('updating')
        // 先关闸再读 body：读包/校验/落盘期间到达的训练任务必须吃到 503，
        // 不能等 body 读完才把“切换中”告诉 /v1/task。
        deps.setCodeUpdating?.(true)
        try {
          if ((deps.inflightCount?.() ?? 0) > 0) return busyResponse('inflight')
          const headerSha = req.headers.get('x-code-sha256') ?? ''
          const sha = headerSha || url.searchParams.get('sha') || ''
          const raw = await readBody(req, MAX_BUNDLE_BYTES)
          const stored = deps.bundles.ensure(
            raw,
            sha && /^[0-9a-f]{64}$/.test(sha) ? sha : undefined,
          )
          const manifest = path.join(stored.root, 'sampler', 'codehash-files.txt')
          let manifestSha: string
          try {
            manifestSha = new Bun.CryptoHasher('sha256')
              .update(readFileSync(manifest))
              .digest('hex')
          } catch {
            throw new DevBundleError(
              'manifest-changed',
              'dev snapshot is missing sampler/codehash-files.txt',
              manifest,
            )
          }
          if (deps.bootGuard && manifestSha !== deps.bootGuard.manifestSha256)
            throw new DevBundleError(
              'manifest-changed',
              'snapshot manifest differs from the agent boot manifest',
              manifest,
            )
          try {
            verifySnapshotCodeHash(stored.root, manifest, stored.codeHash)
          } catch (e) {
            if (e instanceof DevBundleError && e.code === 'digest-mismatch')
              throw new DevBundleError('codehash-mismatch', e.message, e.path)
            throw e
          }
          if (deps.bootGuard) {
            const guard = verifyAgentRoot(stored.root, deps.bootGuard.agentDigests)
            if (!guard.ok)
              throw new DevBundleError(
                'agent-code-changed',
                `snapshot changes running agent files (missing=${guard.missing.join(',')} ` +
                  `mismatched=${guard.mismatched.join(',')} unexpected=${guard.unexpected.join(',')})`,
              )
          }
          const previous = deps.activeCode.current()
          const code = deps.activeCode.activate({
            root: stored.root,
            codeHash: stored.codeHash,
            source: 'dev',
          })
          // 同 root+hash 是幂等空操作：不清缓存、不重建池、不重复预热。
          const changed = code !== previous
          const target = changed ? prewarmTarget(req, deps.workers) : 0
          // 幂等空操作不预热，但仍报告池的实际目标（不是「本次请求预热的 0」）。
          const poolTarget = changed ? target : deps.workers
          const wait = changed && url.searchParams.get('prewarm') === 'wait'
          let warming: Promise<void> | null = null
          if (changed) {
            // 同一 key 的旧结果绝不能跨代码代数回放；切代码不是 worker 故障。
            deps.onCodeSwitch?.()
            deps.resetPersistBreaker?.()
            warming = target > 0 && deps.prewarm ? deps.prewarm(target) : null
            if (warming) {
              if (wait) {
                try {
                  await warming
                } catch (e) {
                  deps.log(`[sampler-agent] code prewarm failed: ${String(e)}`)
                }
              } else {
                void warming.catch((e) =>
                  deps.log(`[sampler-agent] code prewarm failed: ${String(e)}`),
                )
              }
            }
          }
          pruneBundles()
          deps.log(
            `[sampler-agent] activeCode generation=${code.generation} ` +
              `codeHash=${code.codeHash.slice(0, 16)}… cached=${stored.cached} ` +
              `prewarm=${target}`,
          )
          return jsonResponse({
            ok: true,
            codeHash: code.codeHash,
            generation: code.generation,
            cached: stored.cached,
            entries: stored.entries,
            files: stored.entries,
            bytes: raw.length,
            prewarm: warming ? (wait ? 'done' : 'started') : 'skipped',
            // 预热是异步的：响应时 ready 可能还没涨上来，协调器可据此做有界轮询。
            pool: { ready: deps.poolReady?.() ?? 0, target: poolTarget },
          })
        } finally {
          deps.setCodeUpdating?.(false)
        }
      }

      if (url.pathname === '/v1/job') {
        if (req.method !== 'POST') return jsonResponse({ error: 'not found' }, 404)
        if (deps.isTrainingBusy())
          return jsonResponse({ error: 'training-busy', retryAfter: 5 }, 429)
        const body = await readJson(req)
        const job = await deps.jobs.create({
          jobId: stringField(body.jobId),
          bundleHash: stringField(body.bundleHash),
          entry: stringField(body.entry),
          workers: Number(body.workers ?? 1),
          freshEvery: Number(body.freshEvery ?? 0),
        })
        return jsonResponse({ ok: true, jobId: job.jobId, job })
      }

      if (url.pathname === '/v1/job/task') {
        if (req.method !== 'POST') return jsonResponse({ error: 'not found' }, 404)
        if (deps.isTrainingBusy())
          return jsonResponse({ error: 'training-busy', retryAfter: 5 }, 429)
        const body = await readJson(req)
        const jobId = stringField(body.jobId)
        const result = deps.jobs.submit(jobId, body.task)
        return jsonResponse({ status: result.status, token: result.token }, 202)
      }

      if (url.pathname === '/v1/job/result') {
        if (req.method !== 'GET') return jsonResponse({ error: 'not found' }, 404)
        const jobId = url.searchParams.get('jobId') ?? ''
        const token = url.searchParams.get('token') ?? ''
        if (!jobId || !token)
          return jsonResponse({ error: 'bad-request', detail: 'jobId and token are required' }, 400)
        const poll = deps.jobs.poll(jobId, token)
        if (poll.state === 'running')
          return jsonResponse({ status: 'running', id: poll.id, elapsedMs: poll.elapsedMs }, 202)
        return jsonResponse(
          poll.ok
            ? { id: poll.id, ok: true, result: poll.result, elapsedMs: poll.elapsedMs }
            : { id: poll.id, ok: false, error: poll.error, elapsedMs: poll.elapsedMs },
        )
      }

      if (url.pathname.startsWith('/v1/job/')) {
        const jobId = url.pathname.slice('/v1/job/'.length)
        if (!jobId || jobId.includes('/')) return jsonResponse({ error: 'not found' }, 404)
        if (req.method === 'GET') {
          const job = deps.jobs.get(jobId)
          if (!job) return jsonResponse({ error: 'unknown-job', detail: jobId }, 404)
          return jsonResponse({ ok: true, job })
        }
        if (req.method === 'DELETE') {
          const removed = deps.jobs.remove(jobId)
          if (!removed) return jsonResponse({ error: 'unknown-job', detail: jobId }, 404)
          // 作业根与引用一起释放：这个 bundle 现在才回到 LRU 候选里。
          pruneBundles()
          return jsonResponse({ ok: true, removed: true })
        }
        return jsonResponse({ error: 'not found' }, 404)
      }

      return jsonResponse({ error: 'not found' }, 404)
    } catch (e) {
      return asError(e)
    }
  }
}
