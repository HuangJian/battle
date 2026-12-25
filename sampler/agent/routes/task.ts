/**
 * `/v1/task`（W4-2）：同步流式 + 异步提交共用同一套解析/权重/磁盘/缓存判据。
 *
 * 顺序是跨端契约（评审 R16）：400（语法）→ 409（权重）→ 400（后段）→ 409（intent/goal）
 * → 503（低磁盘）→ 缓存 → 202（异步）/同步流。方法不匹配回 404。
 *
 * 同步流保持旧形态：20s 空格心跳、`recordSuccess` 唯一出口、`controller.enqueue(served)`
 * 零拷贝；客户端断连（cancel）会停掉远端算力。
 */
import { binaryResponse, jsonResponse } from '../http'
import type { RouteHandler } from '../router'
import type { AgentRuntime } from '../runtime'
import { newInflightTask, type CancelVerdict, type TaskRunState } from '../task-state'
import {
  taskKeyOf,
  taskKeyPartsOf,
  parseTaskQuery,
  validateTaskRequestLate,
  type TaskRequest,
} from '../task-request'
import { acceptAsyncTask } from '../async-result'
import { decideTaskAdmission } from '../disk'
import type { WeightsState } from '../weights'

export interface TaskRouteDeps {
  runtime: AgentRuntime
  tasks: TaskRunState
  weightsOf: (kind: string, sha: string, course?: string) => WeightsState | null
  latestWeightsOfKind: (kind: string) => WeightsState | null
  diskFreeMB: () => number | null
  diskFloorMb: number
  /** 准入；返回非 null = 已生成的 503/排队响应。 */
  admit: (signal?: AbortSignal) => Promise<Response | null>
  releaseAdmission: () => void
  beginTask: (key: string, req: TaskRequest) => void
  runGame: (
    req: TaskRequest,
    opts?: { signal?: AbortSignal; startedAtMs?: number },
  ) => Promise<Buffer>
  recordSuccess: (key: string, req: TaskRequest, buf: Buffer) => Buffer
  recordFailure: (
    key: string,
    req: TaskRequest,
    e: unknown,
    opts: { storeForPoll: boolean },
  ) => string
  cancelTask: (key: string) => CancelVerdict
  /** 训练任务接单时刷新 lease：ad-hoc 作业在 lease 有效期内让路。 */
  noteTrainingLease: () => void
  /** 训练到达：回收空闲 ad-hoc worker（不杀在飞）。 */
  reclaimIdleJobs?: () => void
  /** dev activeCode 切换中：停新准入。 */
  isCodeUpdating?: () => boolean
  logErr: (line: string) => void
}

function codeUpdatingResponse(): Response {
  return jsonResponse({ error: 'code-updating', retryAfter: 2 }, 503)
}

export function createTaskRoute(deps: TaskRouteDeps): RouteHandler {
  return async (req, url) => {
    if (req.method !== 'GET' || url.pathname !== '/v1/task')
      return jsonResponse({ error: 'not found' }, 404)

    if (deps.runtime.updating)
      return jsonResponse({ error: 'agent updating (git pull in progress)', retryAfter: 30 }, 503)
    if (deps.isCodeUpdating?.()) return codeUpdatingResponse()
    const parsed = parseTaskQuery(url.searchParams)
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400)
    const taskReq = parsed.request
    const isBcLegacy = taskReq.mode === 'bc'
    const ws = isBcLegacy ? null : deps.weightsOf(taskReq.kind, taskReq.wver, taskReq.course)
    if (!ws && !isBcLegacy) return jsonResponse({ error: 'wver not cached here' }, 409)
    const optionKind = taskReq.optionLayer?.kind ?? 'option'
    if (
      (taskReq.kind === 'option-low' || taskReq.mode === 'eval-gate') &&
      !deps.weightsOf(optionKind, taskReq.optionLayer?.wver ?? '', taskReq.course)
    )
      return jsonResponse(
        {
          error: `option weights not cached here (kind=${optionKind} wver=${(taskReq.optionLayer?.wver ?? '').slice(0, 12)}…)`,
        },
        409,
      )
    // 后段 400 必须在权重 409 之后：保持旧 handler 的「409 先于后段 400」顺序。
    const lateError = validateTaskRequestLate(taskReq)
    if (lateError) return jsonResponse({ error: lateError }, 400)
    if (
      taskReq.mode === 'eval' &&
      taskReq.policy === 'intent-exec' &&
      !deps.latestWeightsOfKind('intent')
    )
      return jsonResponse(
        { error: 'intent weights not cached (POST /v1/weights x-kind=intent)' },
        409,
      )
    if (taskReq.mode === 'eval' && taskReq.policy === 'goal' && !deps.latestWeightsOfKind('goal'))
      return jsonResponse({ error: 'goal weights not cached (POST /v1/weights x-kind=goal)' }, 409)
    const free = deps.diskFreeMB()
    // 地板缺省冻结 2048（plan/self-node-disk-alert §4.1），可被 CFG/CLI 覆盖（P3）；
    // 判据住纯函数（守门用例吃它）。
    if (decideTaskAdmission(free, deps.diskFloorMb) === 'low-disk')
      return jsonResponse({ error: `low disk: ${free}MB` }, 503)
    const key = taskKeyOf(taskKeyPartsOf(taskReq))
    const cached = deps.runtime.cache.get(key)
    if (cached) {
      return binaryResponse(cached)
    }

    // v3.6 异步模式（plan/distributed-rollout.md §4.2）：带 x-async:1 的提交立即返回
    // 202+token，游戏后台执行，trainer 轮询 /v1/result 取包。同 key 在跑 → 幂等回同一
    // token（不重复 spawn）；旧 trainer 不发此头，走下方同步流式路径，行为不变。
    if (req.headers.get('x-async') === '1') {
      deps.noteTrainingLease()
      deps.reclaimIdleJobs?.()
      // 202/running/accepted 的状态码与 body 由纯路由模块生产（HTTP 集成测试同源）。
      return acceptAsyncTask(key, req, {
        isRunning: (k) => deps.tasks.inflight.has(k),
        admit: deps.admit,
        begin: (k) => deps.beginTask(k, taskReq),
        release: deps.releaseAdmission,
        canBegin: () => !deps.isCodeUpdating?.(),
      })
    }

    const noticed = await deps.admit(req.signal)
    if (noticed) return noticed
    // 准入 await 打开过窗口：切换可能刚好在这里开始。必须在 spawn 前复查，
    // 且把刚拿到的槽位归还，否则一次被拒绝的任务会永久占住并发额度。
    if (deps.isCodeUpdating?.()) {
      deps.releaseAdmission()
      return codeUpdatingResponse()
    }
    deps.noteTrainingLease()
    deps.reclaimIdleJobs?.()
    const task = newInflightTask(taskReq.stage, taskReq.seed)
    deps.tasks.inflight.set(key, task)
    // 保活流式响应：单局可能长达 ~480s，而 Bun.serve idleTimeout 上限仅 255s。若连接全程静默，
    // server 回收连接 → trainer 端报 "Remote end closed"。用合法 chunk 字节(' '空格)每 20s 发一次
    // 保活，防 server 空闲回收；单局完成后追加 gzip payload 并结束。trainer 在 gunzip 前 strip 空格
    // （见 common.distribution.fetch_task）。注意不能用非法 chunk(如 ':\n')——那会让 urllib 丢弃整个 body。
    const enc = new TextEncoder()
    let hb: ReturnType<typeof setInterval> | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        hb = setInterval(() => {
          try {
            controller.enqueue(enc.encode(' '))
          } catch {
            /* client gone */
          }
        }, 20_000)
        deps
          .runGame(taskReq, { signal: task.signal, startedAtMs: task.startedAt })
          .then((buf) => {
            if (hb) clearInterval(hb)
            // 唯一出口（2026-09-21 修；2026-11-14 起不再盖章，只保证缓存 == 对外）：
            // Buffer 本身就是 Uint8Array：不需再 `new Uint8Array(buf)` 全量复制一遍。
            const served = deps.recordSuccess(key, taskReq, buf)
            try {
              controller.enqueue(served)
              controller.close()
            } catch {
              /* client gone */
            }
          })
          .catch((e: unknown) => {
            if (hb) clearInterval(hb)
            if (task.signal.aborted) {
              controller.error(new Error('task cancelled'))
              return
            }
            deps.recordFailure(key, taskReq, e, { storeForPoll: false })
            deps.logErr(`[sampler-agent] task failed: ${deps.runtime.lastError}`)
            controller.error(e instanceof Error ? e : new Error(String(e)))
          })
          .finally(() => {
            deps.releaseAdmission()
            deps.tasks.inflight.delete(key)
          })
      },
      cancel() {
        if (hb) clearInterval(hb)
        // 客户端断连（含 trainer 收工断连）也停掉这一局的远端算力。
        deps.cancelTask(key)
      },
    })
    return new Response(stream, { headers: { 'Content-Type': 'application/octet-stream' } })
  }
}
