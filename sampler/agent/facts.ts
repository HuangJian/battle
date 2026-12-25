/**
 * `/v1/ping` 与 `/v1/status` 共享的进程事实（W4 收尾）。
 *
 * 每请求构造一次：`diskReport()` 是磁盘五字段的单点，codeHash/gitShort 走 memo。
 * 路由只消费 `AgentFacts`，不再各自拼基础字段。
 */
import type { Admission } from '../admission-queue'
import type { AgentFacts } from './capabilities'
import type { DiskMonitor } from './disk'
import type { AgentRuntime } from './runtime'
import type { RolloutRunner } from '../rollout-runner'

export interface AgentFactsDeps {
  runtime: AgentRuntime
  admission: Pick<Admission, 'active' | 'waiting' | 'counters'>
  diskMonitor: Pick<DiskMonitor, 'report'>
  runner: () => RolloutRunner
  cpus: number
  workers: number
  codeHash: () => string
  codeSource: () => 'repo' | 'dev'
  agentCodeHash: () => string
  agentVersion: () => string
}

export function createAgentFacts(deps: AgentFactsDeps): () => AgentFacts {
  return () => {
    const runner = deps.runner()
    return {
      pid: process.pid,
      bootId: deps.runtime.bootId,
      instanceGuard: deps.runtime.instanceGuard,
      codeHash: deps.codeHash(),
      codeSource: deps.codeSource(),
      agentCodeHash: deps.agentCodeHash(),
      bunVersion: Bun.version,
      agentVersion: deps.agentVersion(),
      cpus: deps.cpus,
      workers: deps.workers,
      admission: {
        active: deps.admission.active(),
        waiting: deps.admission.waiting(),
        ...deps.admission.counters(),
      },
      rolloutEngine: runner.engine,
      nodeVersion: runner.node?.version ?? null,
      disk: deps.diskMonitor.report(),
    }
  }
}
