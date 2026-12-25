/**
 * 进程级可变状态骨架（W3-3b）。路由还没拆，所以入口暂时持有一个模块级 runtime；
 * 后续 W3b/W4 再把 runtime 传给 task-run / instance / routes。
 *
 * 这里只放**进程生命周期/计数**状态；权重（WeightStore）、磁盘（DiskMonitor）、持久池
 * （W3b）各自有模块，避免把业务状态继续堆进入口。
 */
import { randomBytes } from 'node:crypto'
import type { InstanceGuard } from '../single-instance'
import type { RolloutRunner } from '../rollout-runner'
import type { ResultCache } from './result-cache'

/** 只暴露退出所需的停止面；Bun.serve 的返回值结构兼容。 */
export interface StoppableServer {
  stop(force?: boolean): void
}

export interface AgentRuntime {
  startedAt: number
  bootId: string
  cache: ResultCache
  activeServer: StoppableServer | null
  restartPending: boolean
  pendingChildPid: number | null
  updating: boolean
  /** dev activeCode 切换中：停新准入，避免旧代码缓存被回放。 */
  codeUpdating: boolean
  instanceGuard: InstanceGuard
  authKey: string | null
  /** rollout 子进程运行时单例（node/V8 vs bun/JSC；首次使用时创建）。 */
  runner: RolloutRunner | null
  /** 训练 lease 到期时刻：ad-hoc 作业在此前一律让路（429 training-busy）。 */
  trainingLeaseUntil: number
  /** 已产出/取消/拒收计数与最近一次失败摘要（/v1/status 与日志共用）。 */
  gamesDoneTotal: number
  cancelledTotal: number
  rejectedCount: number
  lastError: string
  /** /v1/task 的单调局序号（异步 token 的防碰撞后缀）。 */
  gameSeq: number
  /** /v1/result 404 调试窗口：30s 一条 + suppressed 汇总。 */
  missLog: { at: number; suppressed: number }
}

/** 训练 lease 时长（ms）：每个训练任务接单时刷新；到期后 ad-hoc 作业恢复可用。 */
export const TRAINING_LEASE_MS = 90_000

/** 训练任务接单：把 lease 刷新到 now + 90s。 */
export function noteTrainingLease(runtime: AgentRuntime, now = Date.now()): void {
  runtime.trainingLeaseUntil = now + TRAINING_LEASE_MS
}

/** 训练优先判据：在飞训练 > 0 或 lease 未过期 ⇒ ad-hoc 作业让路。 */
export function trainingBusy(runtime: AgentRuntime, inflight: number, now = Date.now()): boolean {
  return inflight > 0 || now < runtime.trainingLeaseUntil
}

export interface AgentRuntimeOptions {
  cache: ResultCache
  startedAt?: number
  /** 测试注入；生产缺省为 4 字节随机 hex。 */
  bootId?: string
}

export function createAgentRuntime(opts: AgentRuntimeOptions): AgentRuntime {
  return {
    startedAt: opts.startedAt ?? Date.now(),
    bootId: opts.bootId ?? randomBytes(4).toString('hex'),
    cache: opts.cache,
    activeServer: null,
    restartPending: false,
    pendingChildPid: null,
    updating: false,
    codeUpdating: false,
    instanceGuard: 'fresh',
    authKey: null,
    runner: null,
    trainingLeaseUntil: 0,
    gamesDoneTotal: 0,
    cancelledTotal: 0,
    rejectedCount: 0,
    lastError: '',
    gameSeq: 0,
    missLog: { at: 0, suppressed: 0 },
  }
}
