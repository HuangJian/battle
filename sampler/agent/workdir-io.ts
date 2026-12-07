/**
 * 工作目录 IO（W4 收尾）：磁盘剩余量 + 启动/权重切换时的收敛。
 *
 * 纯策略仍在 `workdir-cleanup.ts`（`sweepWeightFilePlan` / `staleOrphanPlan`）；
 * 这里只做 fs 与在飞权重枚举。`sweepWorkdirAtBoot` 只允许在 `import.meta.main` 里调用
 * （2026-10-20 事故：import 时清目录会删掉正在服务的权重）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { staleOrphanPlan, sweepWeightFilePlan } from '../workdir-cleanup'
import { WORK_DIR } from './paths'

/** 工作目录所在盘的剩余 MB；statfs 不可用/失败 ⇒ null（准入不拒单）。 */
export function diskFreeMB(): number | null {
  type StatFsLike = { bavail: number; bsize: number }
  const f = fs as unknown as { statfsSync?: (p: string) => StatFsLike }
  try {
    if (typeof f.statfsSync !== 'function') return null
    const s = f.statfsSync.call(fs, WORK_DIR)
    return Math.floor((s.bavail * s.bsize) / (1024 * 1024))
  } catch {
    return null
  }
}

/**
 * 工作目录磁盘收敛（boot + 权重切换时调用）：
 *  - 权重文件按 kind 各留最新 KEEP 份（修正则匹配 weights-<kind>-<sha16>.json）；
 *    在飞权重桶引用的文件跳过（删掉即 /v1/task 409/局失败）；
 *  - 清 mtime 早于 STALE_ORPHAN_MS 的 game-* 孤儿目录（被杀进程残留，finally 无法执行）
 *    与陈旧 agent.pid/agent-child.pid（年龄门防误删 /v1/restart 交接窗口内父进程在飞局）。
 */
export function sweepWorkdir(liveFiles: () => ReadonlySet<string>, nowMs = Date.now()): void {
  try {
    const live = liveFiles()
    const names = fs
      .readdirSync(WORK_DIR)
      .filter(
        (n) =>
          /^weights-[a-z]+-[0-9a-f]{16}\.json$/.test(n) ||
          /^game-\d+-\d+$/.test(n) ||
          n === 'agent.pid' ||
          n === 'agent-child.pid',
      )
    const entries = names.map((name) => ({
      name,
      mtimeMs: fs.statSync(path.join(WORK_DIR, name)).mtimeMs,
    }))
    const del = sweepWeightFilePlan(entries, live)
    const { games, pids } = staleOrphanPlan(entries, nowMs)
    for (const name of [...del, ...games, ...pids]) {
      try {
        fs.rmSync(path.join(WORK_DIR, name), { recursive: true, force: true })
      } catch {
        /* busy — next sweep */
      }
    }
  } catch {
    /* best effort */
  }
}

/** boot 收敛（§374）：**只能在 `import.meta.main` 里调用**（2026-10-20 事故）。 */
export function sweepWorkdirAtBoot(
  sweep: (nowMs?: number) => void,
  log: (line: string) => void,
): void {
  fs.mkdirSync(WORK_DIR, { recursive: true })
  const workdirBefore = fs.readdirSync(WORK_DIR).length
  try {
    sweep()
    const swept = workdirBefore - fs.readdirSync(WORK_DIR).length
    if (swept > 0) log(`[sampler-agent] workdir swept @boot (${swept} stale entries removed)`)
  } catch {
    /* best effort */
  }
}
