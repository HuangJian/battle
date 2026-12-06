/**
 * 磁盘水位（W3-5）：档位 + 回差 + 阈值，进程内状态只住 `DiskMonitor`。
 *
 * 纯函数（`classifyDiskFree` / `decideTaskAdmission`）保持可单测；monitor 只负责
 * 「上一次档位」与「换档时刻」这两个回差/告警身份所需的状态。freeMB 与时钟都注入，
 * 测试不碰真实 statfs / 墙钟。
 */
import type { DiskSnapshot } from './capabilities'

/** 拒收地板：低于它，agent 拒绝接受任何作业（HTTP 503）。**值冻结**。 */
export const DISK_FLOOR_MB = 2048
/** 预警档：低于它只是告诉操作员，agent 照常收活。 */
export const DISK_WARN_MB = 4096
/** 回差：入档严格 `<`、出档 `>= 阈值 + 回差`。 */
export const DISK_HYST_MB = 512

export type DiskLevel = 'ok' | 'warn' | 'critical'

export function classifyDiskFree(
  freeMB: number,
  prevLevel: DiskLevel,
  opts: { floor?: number; warn?: number; hyst?: number } = {},
): DiskLevel {
  const floor = opts.floor ?? DISK_FLOOR_MB
  const warn = opts.warn ?? DISK_WARN_MB
  const hyst = opts.hyst ?? DISK_HYST_MB
  if (freeMB < (prevLevel === 'critical' ? floor + hyst : floor)) return 'critical'
  return freeMB < (prevLevel === 'ok' ? warn : warn + hyst) ? 'warn' : 'ok'
}

/** 作业准入：拒收地板的唯一判据（不可知不拒单）。 */
export function decideTaskAdmission(
  freeMB: number | null,
  floor = DISK_FLOOR_MB,
): 'accept' | 'low-disk' {
  return freeMB !== null && freeMB < floor ? 'low-disk' : 'accept'
}

export interface DiskMonitor {
  report(): DiskSnapshot
  thresholds(): { floorMB: number; warnMB: number }
}

export interface DiskMonitorOptions {
  freeMB: () => number | null
  floorMB?: number
  warnMB?: number
  /** 换档时刻来源；缺省墙钟。 */
  now?: () => number
}

export function createDiskMonitor(opts: DiskMonitorOptions): DiskMonitor {
  const floorMB = opts.floorMB ?? DISK_FLOOR_MB
  const warnMB = opts.warnMB ?? DISK_WARN_MB
  const now = opts.now ?? (() => Date.now())
  let level: DiskLevel = 'ok'
  let levelSince = 0

  return {
    report() {
      const free = opts.freeMB()
      if (free === null)
        return {
          diskFreeMB: null,
          diskLevel: null,
          diskWarnMB: warnMB,
          diskFloorMB: floorMB,
          diskLevelSince: null,
        }
      const next = classifyDiskFree(free, level, { floor: floorMB, warn: warnMB })
      if (next !== level) {
        level = next
        levelSince = now()
      }
      return {
        diskFreeMB: free,
        diskLevel: level,
        diskWarnMB: warnMB,
        diskFloorMB: floorMB,
        diskLevelSince: levelSince,
      }
    },
    thresholds() {
      return { floorMB, warnMB }
    },
  }
}
