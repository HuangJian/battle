/**
 * 异步任务路由原语（W3a 后续）：提交 202 / 轮询 200·202·500·404。
 *
 * 抽出来只为可测：任务执行仍由调用方注入（生产 = `beginTask` / `admit`），这里不 spawn、
 * 不读全局 runtime。状态码、响应体字段、`replanTicks` 键配方与旧 handler 保持逐字节一致。
 */
import { pollTaskKeyParts, taskKeyOf } from './task-request'
import type { ResultCache } from './result-cache'
import { binaryResponse, jsonResponse } from './http'

export interface AsyncSubmitDeps {
  isRunning: (key: string) => boolean
  /** 准入；返回非 null = 已经生成的 503/排队响应。 */
  admit: (signal: AbortSignal) => Promise<Response | null>
  begin: (key: string) => void
  release: () => void
  /** 准入后、begin 前的最后一道闸（dev 代码切换中 ⇒ 503）。 */
  canBegin?: () => boolean
}

/** `x-async:1` 的提交分支：已有同键 → running；否则准入后 begin 并回 accepted。 */
export async function acceptAsyncTask(
  key: string,
  req: Request,
  deps: AsyncSubmitDeps,
): Promise<Response> {
  if (deps.isRunning(key)) return jsonResponse({ status: 'running', token: key }, 202)
  const noticed = await deps.admit(req.signal)
  if (noticed) return noticed
  // 排队期间同键可能已经被别的人开跑（await 打开了窗口）：幂等回 running 并归还槽位。
  if (deps.isRunning(key)) {
    deps.release()
    return jsonResponse({ status: 'running', token: key }, 202)
  }
  if (deps.canBegin && !deps.canBegin()) {
    deps.release()
    return jsonResponse({ error: 'code-updating', retryAfter: 2 }, 503)
  }
  deps.begin(key)
  return jsonResponse({ status: 'accepted', token: key }, 202)
}

export interface AsyncPollState {
  cache: ResultCache
  failedTasks: Map<string, string>
  inflight: Map<string, { startedAt: number; cancelled: boolean }>
  /** 404 调试窗口（30s 一条 + suppressed 汇总）。 */
  missLog: { at: number; suppressed: number }
  log: (line: string) => void
  now?: () => number
}

/** `/v1/result`：200=容器 | 202=在跑 | 500=失败（一次性） | 404=过期/未知。 */
export function pollAsyncResult(query: URLSearchParams, state: AsyncPollState): Response {
  const iterId = query.get('iterId') ?? ''
  const stage = parseInt(query.get('stage') ?? '', 10)
  const seed = parseInt(query.get('seed') ?? '', 10)
  if (!iterId || !Number.isInteger(stage) || !Number.isInteger(seed))
    return jsonResponse({ error: 'missing/invalid query params' }, 400)

  const pollParts = pollTaskKeyParts(query)
  const key = taskKeyOf(pollParts)
  const cached = state.cache.get(key)
  if (cached) return binaryResponse(cached)

  const failed = state.failedTasks.get(key)
  if (failed !== undefined) {
    state.failedTasks.delete(key)
    return jsonResponse({ error: failed }, 500)
  }

  const running = state.inflight.get(key)
  if (running && !running.cancelled)
    return jsonResponse(
      {
        status: 'running',
        elapsedSec: +(((state.now?.() ?? Date.now()) - running.startedAt) / 1000).toFixed(1),
      },
      202,
    )

  const nowMs = state.now?.() ?? Date.now()
  if (nowMs - state.missLog.at >= 30_000) {
    state.log(
      `[sampler-agent] /v1/result MISS key=${key} iterId=${iterId} ` +
        `stage=${stage} seed=${seed} mode=${pollParts.mode} kind=${pollParts.kind} ` +
        `sjHash=${pollParts.sjHash} courseFp=${pollParts.courseFp} ` +
        `resultCache.size=${state.cache.stats().items} failedTasks.size=${state.failedTasks.size} ` +
        `inflight.size=${state.inflight.size}` +
        (state.missLog.suppressed > 0 ? ` suppressed=${state.missLog.suppressed}` : ''),
    )
    state.missLog.at = nowMs
    state.missLog.suppressed = 0
  } else {
    state.missLog.suppressed++
  }
  return jsonResponse({ error: 'unknown task (expired/purged/restart)' }, 404)
}
