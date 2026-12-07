/** temp-jobs — 「临时任务」读面（plan/temp-training-jobs.plan.md §4.6，2026-12-07）。
 *
 *  一次性脚本 job（`kind=script`）的本地提交记录与云机状态合并视图。**只读 + 取消**：
 *  不做提交表单（提交走 CLI，避免把任意 argv 变成 UI 表单——计划 §4.6）。
 *
 *  本文件只有类型与纯函数（view 层纪律）：IO 在同主题的服务端 api 模块里（temp-jobs）。 */

export type TempJobState =
  | 'queued' // hub 里可领（pending）
  | 'running' // 已租出（leased）
  | 'done' // 结果已回传且 exit_code=0
  | 'failed' // 结果已回传但 exit_code≠0（含超时）
  | 'cancelled' // hub 已作废
  | 'unknown' // hub 不可达 / 旧 hub 没这个端点

export interface TempJobRow {
  jid: string
  script: string
  argv: string[]
  /** 提交时刻（epoch 秒）；坏记录为 null。 */
  submittedAt: number | null
  state: TempJobState
  exitCode: number | null
  durationSec: number | null
  /** 已归档产物（相对路径，来自 result.json 的 artifacts 索引）。 */
  artifacts: string[]
  timeoutSec: number | null
  /** 已归档 = 从总览 pill 行隐藏；记录/日志/产物仍在盘上（可恢复）。 */
  archived: boolean
  /** 归档时刻（epoch 秒）；未归档为 null。 */
  archivedAt: number | null
}

export interface TempJobsView {
  rows: TempJobRow[]
  /** 状态查询用的 hub 基址；空串 = 没有可用 hub（此时非终态一律 unknown）。 */
  hubBase: string
  hubReachable: boolean
}

/** hub `/jobs/{id}/status` 的 status → 读面状态；未知值一律 unknown（不编状态）。 */
export function hubStatusToTempState(status: string): TempJobState {
  switch (status) {
    case 'pending':
      return 'queued'
    case 'leased':
      return 'running'
    case 'done':
      return 'done'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'unknown'
  }
}

export interface TempJobResultMeta {
  exitCode?: unknown
  durationSec?: unknown
  artifacts?: unknown
}

export interface TempJobRecordInput {
  jid: string
  ts?: unknown
  script?: unknown
  argv?: unknown
  timeout_sec?: unknown
  result: TempJobResultMeta | null
  hubStatus: string | null
  /** `archived.json` 的 `archived_at`；`null`/缺省 = 未归档。 */
  archivedAt?: unknown
}

/** 归一化一条记录 → 行（纯函数；用例直接喂形状）。 */
export function summarizeTempJobRow(rec: TempJobRecordInput): TempJobRow {
  const result = rec.result ?? null
  let state: TempJobState
  if (result && typeof result.exitCode === 'number') {
    state = result.exitCode === 0 ? 'done' : 'failed'
  } else if (rec.hubStatus) {
    state = hubStatusToTempState(rec.hubStatus)
  } else {
    state = 'unknown'
  }
  const arts: string[] = []
  if (result && Array.isArray(result.artifacts)) {
    for (const a of result.artifacts) {
      if (a && typeof a === 'object' && typeof (a as { path?: unknown }).path === 'string') {
        arts.push((a as { path: string }).path)
      }
    }
  }
  return {
    jid: rec.jid,
    script: typeof rec.script === 'string' ? rec.script : '',
    argv: Array.isArray(rec.argv) ? rec.argv.filter((a): a is string => typeof a === 'string') : [],
    submittedAt: typeof rec.ts === 'number' && Number.isFinite(rec.ts) ? rec.ts : null,
    state,
    exitCode: result && typeof result.exitCode === 'number' ? result.exitCode : null,
    durationSec:
      result && typeof result.durationSec === 'number' && Number.isFinite(result.durationSec)
        ? result.durationSec
        : null,
    artifacts: arts,
    timeoutSec:
      typeof rec.timeout_sec === 'number' && Number.isFinite(rec.timeout_sec)
        ? rec.timeout_sec
        : null,
    archivedAt:
      typeof rec.archivedAt === 'number' && Number.isFinite(rec.archivedAt) ? rec.archivedAt : null,
    archived: typeof rec.archivedAt === 'number' && Number.isFinite(rec.archivedAt),
  }
}
