/**
 * HTTP 组合根（W4 收尾）：把已鉴权路由接成一个 handler。
 *
 * 入口只给依赖（runtime/tasks/weights/persist/runner/日志/进程事实），不再自己拼
 * 每个 route 的参数；新增一个路由 = 这里加一行 + `router.ts` 加一个 case。
 */
import type { AgentFacts } from './capabilities'
import type { AgentRuntime } from './runtime'
import { createRouter, type AgentRoutes } from './router'
import { createControlRoute, type PullResult } from './routes/control'
import { createResultRoute } from './routes/result'
import { createStatusRoute } from './routes/status'
import { createTaskRoute } from './routes/task'
import { createWeightsRoute } from './routes/weights'
import type { PersistStats } from './persist-runtime'
import type { TaskRunner } from './task-run'
import type { TaskRunState } from './task-state'
import type { WeightsState, WeightStore } from './weights'

export interface AgentHandlerDeps {
  authKey: () => string
  onRejected: () => void
  runtime: AgentRuntime
  tasks: TaskRunState
  weights: Pick<WeightStore, 'put'>
  weightsOf: (kind: string, sha: string, course?: string) => WeightsState | null
  latestWeightsOfKind: (kind: string) => WeightsState | null
  sweepWorkdir: () => void
  log: (line: string) => void
  logErr: (line: string) => void
  diskFreeMB: () => number | null
  diskFloorMb: number
  admit: (signal?: AbortSignal) => Promise<Response | null>
  releaseAdmission: () => void
  taskRunner: TaskRunner
  persistEnabled: boolean
  persistStats: () => PersistStats
  persistFloor: number
  poolIdleMs: number
  facts: () => AgentFacts
  runGitPull: (branch?: string) => PullResult
  killPersistPool: () => void
  removeInstanceLock: () => void
  writeInstanceLock: () => void
  restartArgv: { script: string; args: string[] }
  repoRoot: string
  workDir: string
}

export function createAgentHandler(deps: AgentHandlerDeps): (req: Request) => Promise<Response> {
  const routes: AgentRoutes = {
    weights: createWeightsRoute({
      weights: deps.weights,
      weightsOf: deps.weightsOf,
      sweepWorkdir: deps.sweepWorkdir,
      log: deps.log,
      onRejected: deps.onRejected,
    }),
    task: createTaskRoute({
      runtime: deps.runtime,
      tasks: deps.tasks,
      weightsOf: deps.weightsOf,
      latestWeightsOfKind: deps.latestWeightsOfKind,
      diskFreeMB: deps.diskFreeMB,
      diskFloorMb: deps.diskFloorMb,
      admit: deps.admit,
      releaseAdmission: deps.releaseAdmission,
      beginTask: (...a) => deps.taskRunner.beginTask(...a),
      runGame: (...a) => deps.taskRunner.runGame(...a),
      recordSuccess: (...a) => deps.taskRunner.recordSuccess(...a),
      recordFailure: (...a) => deps.taskRunner.recordFailure(...a),
      cancelTask: (...a) => deps.taskRunner.cancelTask(...a),
      logErr: deps.logErr,
    }),
    result: createResultRoute({
      cache: deps.runtime.cache,
      failedTasks: deps.tasks.failedTasks,
      inflight: deps.tasks.inflight,
      missLog: deps.runtime.missLog,
      log: deps.log,
    }),
    control: createControlRoute({
      runtime: deps.runtime,
      cancelTask: (...a) => deps.taskRunner.cancelTask(...a),
      runGitPull: deps.runGitPull,
      log: deps.log,
      logErr: deps.logErr,
      killPersistPool: deps.killPersistPool,
      removeInstanceLock: deps.removeInstanceLock,
      writeInstanceLock: deps.writeInstanceLock,
      restartArgv: deps.restartArgv,
      repoRoot: deps.repoRoot,
      workDir: deps.workDir,
    }),
    status: createStatusRoute({
      facts: deps.facts,
      runtime: deps.runtime,
      tasks: deps.tasks,
      persistEnabled: deps.persistEnabled,
      persistStats: deps.persistStats,
      persistFloor: deps.persistFloor,
      poolIdleMs: deps.poolIdleMs,
    }),
  }
  return createRouter({ authKey: deps.authKey, onRejected: deps.onRejected, routes })
}
