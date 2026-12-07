/**
 * 进程退出接线（W4 收尾）：SIGTERM/SIGINT 时取消未完成的 restart 交接。
 *
 * 事故（2026-08-30 用户报告）：「手动停了服务，重启交接的 detached 子进程又把服务
 * 拉起来」——所以退出前必须 kill pending child、收池、删锁，再 exit(0)。
 */
import type { AgentRuntime } from './runtime'

export interface ShutdownDeps {
  runtime: Pick<AgentRuntime, 'pendingChildPid' | 'restartPending'>
  log: (line: string) => void
  shutdownPool: () => void
  removeLock: () => void
}

export function installShutdownHandlers(deps: ShutdownDeps): void {
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      deps.log(
        `[sampler-agent] ${sig} received — exiting (pending child: ${deps.runtime.pendingChildPid ?? 'none'})`,
      )
      if (deps.runtime.restartPending && deps.runtime.pendingChildPid) {
        try {
          process.kill(deps.runtime.pendingChildPid, 'SIGTERM')
        } catch {
          /* already gone */
        }
      }
      deps.shutdownPool()
      deps.removeLock()
      process.exit(0)
    })
  }
}
