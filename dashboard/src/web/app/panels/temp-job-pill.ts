/** temp-job-pill.ts — 临时任务 pill 的纯映射（2026-12-07 用户口径）。
 *
 *  单独成模块（而不是塞进 `web/view` 桶）：它只在「总览 pill 行」用，进 view 桶会让
 *  模块级常量跟着主 bundle 的 tree-shaking 边界走（预算 150KB 已贴顶）。
 */

import type { TempJobRow, TempJobState } from '../../view'

/** 状态词（面板与总览 pill 共用的唯一一份）。 */
export const TEMP_PILL_STATE_TEXT: Record<TempJobState, string> = {
  queued: '排队中',
  running: '运行中',
  done: '完成',
  failed: '失败',
  cancelled: '已作废',
  unknown: '未知',
}

/** 面板 `Pill` 的 Tone（running 用强调色 `a`；pill 行用绿色实心点，见 `tempPillTone`）。 */
export const TEMP_PANEL_TONE: Record<TempJobState, 'g' | 'a' | 'y' | 'r' | 'gray'> = {
  queued: 'y',
  running: 'a',
  done: 'g',
  failed: 'r',
  cancelled: 'gray',
  unknown: 'gray',
}

/** 状态点色调（与 `TrainingPills` 的 `tc-dot--*` 同一套色板）。 */
export function tempPillTone(state: TempJobState): 'g' | 'y' | 'r' | 'gray' {
  if (state === 'running' || state === 'done') return 'g'
  if (state === 'queued') return 'y'
  if (state === 'failed') return 'r'
  return 'gray'
}

/** 只有终态任务能归档：排队/运行中的任务从总览消失会掩盖正在发生的事。 */
export function tempPillArchivable(state: TempJobState): boolean {
  return state === 'done' || state === 'failed' || state === 'cancelled'
}

/** 显示名：优先 `--out` 末段（探针输出目录通常自带 seed/arm），否则脚本名去 `.py`。 */
export function tempPillLabel(row: TempJobRow): string {
  const i = row.argv.lastIndexOf('--out')
  const out = i >= 0 ? String(row.argv[i + 1] ?? '').trim() : ''
  if (out) {
    const base = out
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop()
    if (base) return base
  }
  return (row.script || '').split(/[\\/]/).pop()?.replace(/\.py$/, '') || row.jid.slice(0, 8)
}
