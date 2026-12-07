/**
 * task-run 进程状态（W3-8 的状态部分）：在飞表、失败表、按轮计数、产出窗口。
 *
 * 不在 HTTP handler 里散落 Map/环；工厂注入给路由与 ticker。取消判定保持纯函数。
 */
import {
  newOutputState,
  noteOutput,
  outputWindow,
  type OutputState,
  type OutputWindow,
} from '../output-window'

export interface InflightTask {
  stage: number
  seed: number
  startedAt: number
  cancelled: boolean
  signal: AbortSignal
  cancel: () => void
}

export interface TaskRunState {
  inflight: Map<string, InflightTask>
  /** 已完成但失败的任务（/v1/result 消费一次即删）。 */
  failedTasks: Map<string, string>
  gamesDoneByIter: Map<string, number>
  /** 最近 30 分钟的完成/失败事件环（顶部摘要行与 `/v1/status.output` 的唯一数据源）。 */
  outputState: OutputState
}

export function createTaskRunState(): TaskRunState {
  return {
    inflight: new Map(),
    failedTasks: new Map(),
    gamesDoneByIter: new Map(),
    outputState: newOutputState(),
  }
}

export function newInflightTask(stage: number, seed: number): InflightTask {
  const ac = new AbortController()
  return {
    stage,
    seed,
    startedAt: Date.now(),
    cancelled: false,
    signal: ac.signal,
    cancel: () => ac.abort(),
  }
}

/** /v1/cancel 的纯判定：只负责“标取消 + 调一次 cancel”。 */
export type CancelVerdict = 'cancelled' | 'already' | 'not-found'
export function cancelTaskState(
  task: { cancelled: boolean; cancel: () => void } | undefined,
): CancelVerdict {
  if (!task) return 'not-found'
  if (task.cancelled) return 'already'
  task.cancelled = true
  task.cancel()
  return 'cancelled'
}

/** 记一笔产出（完成或失败）——窗口的唯一入口。
 *
 *  `mode` 而不是 `kind` 分 rollout/eval：与看板 `pool-history` 同判据（`mode === 'eval'` 才
 *  是 eval；kind 是权重桶的维度，历史上有 goal/intent 等写法，拿它分列会与看板对不上）。
 */
export function noteTaskOutput(
  state: TaskRunState,
  mode: string,
  iterId: string,
  ok: boolean,
): void {
  noteOutput(state.outputState, { ms: Date.now(), mode, iterId, ok })
}

/** 当前窗口视图（`/v1/status` 与摘要行共用一次计算，避免两处数字漂开）。 */
export function currentOutputWindow(
  state: TaskRunState,
  startedAt: number,
  now = Date.now(),
): OutputWindow {
  return outputWindow(state.outputState, now, startedAt)
}
