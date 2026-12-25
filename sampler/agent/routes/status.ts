/**
 * 状态路由（W4-1）：`/v1/status` 与 `/v1/ping`。
 *
 * 共享字段由 `capabilities.ts` 的 `buildPing/buildStatus` 生成；能力位只在 ping。
 * 本模块只做「进程事实 → 载荷」的接线，字段名/顺序保持旧 handler 原样。
 */
import { buildPing, buildStatus, type AgentFacts } from '../capabilities'
import type { ActiveCodeStore } from '../active-code'
import type { BundleStore } from '../dev-bundles'
import { jsonResponse } from '../http'
import type { JobManager } from '../jobs'
import type { PersistStats } from '../persist-runtime'
import type { RouteHandler } from '../router'
import type { AgentRuntime } from '../runtime'
import { currentOutputWindow, type TaskRunState } from '../task-state'
import { formatOutputLine } from '../../output-window'

export interface StatusRouteDeps {
  facts: () => AgentFacts
  runtime: AgentRuntime
  tasks: TaskRunState
  persistEnabled: boolean
  persistStats: () => PersistStats
  persistFloor: number
  poolIdleMs: number
  activeCode: ActiveCodeStore
  bundles: Pick<BundleStore, 'has' | 'stats'>
  jobs: Pick<JobManager, 'list'>
  allowJobs: boolean
  jobWorkers: number
  /** `--dev-code`：运行期能力位（缺省关闭）。 */
  devCode: boolean
  trainingLeaseUntil?: () => number
}

export function createStatusRoute(deps: StatusRouteDeps): RouteHandler {
  return (req, url) => {
    if (req.method !== 'GET') return jsonResponse({ error: 'not found' }, 404)

    if (url.pathname === '/v1/status') {
      const cacheStats = deps.runtime.cache.stats()
      const persist = deps.persistStats()
      const output = currentOutputWindow(deps.tasks, deps.runtime.startedAt)
      const code = deps.activeCode.current()
      return jsonResponse(
        buildStatus({
          ...deps.facts(),
          nodeId: `bun-${process.pid}`,
          uptimeSec: Math.floor((Date.now() - deps.runtime.startedAt) / 1000),
          persist: deps.persistEnabled,
          // 池可观测（2026-09-28）：预热/熔断排障——stopped=停补位中（暖 worker 仍在服务）
          persistPoolSize: persist.size,
          persistReady: persist.ready,
          persistFailStreak: persist.failStreak,
          persistStopped: persist.stopped,
          // 空闲回收（2026-10-04）：floor 是夹取后的实际保底，idleMs=0 表示关闭
          persistFloor: deps.persistFloor,
          persistIdleMs: deps.poolIdleMs,
          gamesDoneTotal: deps.runtime.gamesDoneTotal,
          gamesDoneByIter: Object.fromEntries(deps.tasks.gamesDoneByIter),
          // 最近 30 分钟产出（2026-10-18 用户指令）：结构给程序读（dashboard / 断言），
          // `outputLine` 是**同一份数字**的人读行——云机侧（rollout_node）直接原样上屏，
          // 两侧逐字相同才好对账（格式只在一个地方实现一次，别在 python 里再拼一遍）。
          output,
          outputLine: formatOutputLine(output, {
            inflight: deps.tasks.inflight.size,
            total: deps.runtime.gamesDoneTotal,
            failedRecent: deps.tasks.failedTasks.size,
          }),
          codeGeneration: code.generation,
          codeRoot: code.root,
          codeCache: {
            active: deps.bundles.has(code.codeHash),
            ...deps.bundles.stats(),
          },
          jobs: deps.jobs.list(),
          trainingLeaseUntil: deps.trainingLeaseUntil?.() ?? 0,
          inflight: [...deps.tasks.inflight.entries()].map(([k, v]) => ({
            key: k,
            ...v,
            elapsedSec: +((Date.now() - v.startedAt) / 1000).toFixed(1),
          })),
          lastError: deps.runtime.lastError,
          recentFailed: deps.tasks.failedTasks.size,
          cacheHits: cacheStats.hits,
          cacheEvicted: cacheStats.evicted,
          rejectedCount: deps.runtime.rejectedCount,
          // 取消总数（2026-12-06）：上一版只自增不读（`/v1/status` 唯一计数器出口）。
          cancelledTotal: deps.runtime.cancelledTotal,
          resultCache: { items: cacheStats.items, bytes: cacheStats.bytes },
        }),
      )
    }

    if (url.pathname === '/v1/ping') {
      return jsonResponse(
        buildPing({
          ...deps.facts(),
          inflight: deps.tasks.inflight.size,
          startedAt: deps.runtime.startedAt,
          jobSupport: deps.allowJobs,
          jobWorkers: deps.jobWorkers,
          devCodeSupport: deps.devCode,
        }),
      )
    }

    return jsonResponse({ error: 'not found' }, 404)
  }
}
