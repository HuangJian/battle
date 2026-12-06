/**
 * 进程级可变状态骨架（W3-3b）。路由还没拆，所以入口暂时持有一个模块级 runtime；
 * 后续 W3b/W4 再把 runtime 传给 task-run / instance / routes。
 *
 * 这里只放**进程生命周期**状态；权重/任务/持久池等业务状态继续留在各自模块，避免提前
 * 把 W3 的后半段（WeightStore / PersistPool）混进骨架。
 */
import { randomBytes } from 'node:crypto'
import type { InstanceGuard } from '../single-instance'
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
  instanceGuard: InstanceGuard
  authKey: string | null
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
    instanceGuard: 'fresh',
    authKey: null,
  }
}
