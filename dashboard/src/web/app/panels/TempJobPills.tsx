/** TempJobPills.tsx — 顶栏「临时任务」pill 组（2026-12-07 用户口径）。
 *
 *  与 `TrainingPills` 并列：临时脚本 job（`kind=script`，工作根 `tmp/_temp-jobs/`）
 *  在总览区以 pill 显示**名称 + 状态**。自取数（`GET /api/temp-jobs`，5s），
 *  因为批次行不该塞进 5s 主快照陪跑 fs + hub 探测；无在途任务时自身不渲染。
 *  视觉复用 `.tc-tpills` / `.tc-tpill`；`--temp` 只加「左侧分隔 + 不可点」。
 */

import type { ComponentChildren } from 'preact'
import { useCallback, useEffect, useState } from 'preact/hooks'
import { fetchTempJobs } from '../lib/api-client'
import type { TempJobsView } from '../../view'
import { PILL_DOT } from './TrainingPills'
import { TEMP_PILL_STATE_TEXT, tempPillLabel, tempPillTone } from './temp-job-pill'

export interface TempJobPillsProps {
  /** 当前正在看日志的 jid（高亮）。 */
  selectedJid?: string
  /** 点 pill = 在首页显示该任务日志（2026-12-07 用户口径）。 */
  onSelect?: (jid: string) => void
}

export function TempJobPills({ selectedJid, onSelect }: TempJobPillsProps = {}): ComponentChildren {
  const [view, setView] = useState<TempJobsView | null>(null)
  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await fetchTempJobs())
    } catch {
      /* 读面坏不撒谎：保留上一次成功视图 */
    }
  }, [])
  useEffect(() => {
    void load()
    const id = setInterval(() => void load(), 5000)
    return () => clearInterval(id)
  }, [load])
  // 旧→新：新任务追加在右端，刷新不重排。
  const rows = [...(view?.rows ?? [])].sort(
    (a, b) =>
      (a.submittedAt ?? Number.POSITIVE_INFINITY) - (b.submittedAt ?? Number.POSITIVE_INFINITY),
  )
  if (rows.length === 0) return null
  return (
    <div className="tc-tpills tc-tpills--temp" aria-label="临时任务">
      {rows.map((r) => (
        <span
          key={r.jid}
          className={`tc-tpill tc-tpill--temp${r.jid === selectedJid ? ' tc-tpill--active' : ''}`}
          role="button"
          tabIndex={0}
          title={`${r.jid} · ${r.script} · ${r.argv.join(' ')}`}
          onClick={() => onSelect?.(r.jid)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onSelect?.(r.jid)
            }
          }}
        >
          <span className={PILL_DOT[tempPillTone(r.state)]} />
          <span className="tc-tpill__kind">临时</span>
          <b>{tempPillLabel(r)}</b>
          <span className="tc-tpill__state">{TEMP_PILL_STATE_TEXT[r.state]}</span>
        </span>
      ))}
    </div>
  )
}
