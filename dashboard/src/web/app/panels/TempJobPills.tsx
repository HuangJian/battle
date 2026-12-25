/** TempJobPills.tsx — 顶栏「临时任务」pill 组（2026-12-07 用户口径）。
 *
 *  与 `TrainingPills` 并列：临时脚本 job（`kind=script`，工作根 `tmp/_temp-jobs/`）
 *  在总览区以 pill 显示**名称 + 状态**。自取数（`GET /api/temp-jobs`，5s），
 *  因为批次行不该塞进 5s 主快照陪跑 fs + hub 探测；无在途任务时自身不渲染。
 *  视觉复用 `.tc-tpills` / `.tc-tpill`；`--temp` 只加「左侧分隔」。
 *
 *  终态 pill 带「归档」小键：只写展示标记（`archived.json`），把该行从总览拿掉；
 *  记录/日志/产物保留，可在「临时任务」面板恢复（2026-12-07 用户口径）。
 */

import type { ComponentChildren } from 'preact'
import { useCallback, useEffect, useState } from 'preact/hooks'
import { fetchTempJobs, postAction } from '../lib/api-client'
import type { TempJobsView } from '../../view'
import { PILL_DOT } from './TrainingPills'
import {
  TEMP_PILL_STATE_TEXT,
  tempPillArchivable,
  tempPillLabel,
  tempPillTone,
} from './temp-job-pill'

export interface TempJobPillsProps {
  /** 当前正在看日志的 jid（高亮）。 */
  selectedJid?: string
  /** 点 pill = 在首页显示该任务日志（2026-12-07 用户口径）。 */
  onSelect?: (jid: string) => void
}

export function TempJobPills({ selectedJid, onSelect }: TempJobPillsProps = {}): ComponentChildren {
  const [view, setView] = useState<TempJobsView | null>(null)
  const [busyJid, setBusyJid] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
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
  const archive = useCallback(
    async (jid: string): Promise<void> => {
      setBusyJid(jid)
      setNotice(null)
      try {
        const r = await postAction('temp-job-archive', { jobId: jid, archived: true })
        if (!r.ok) throw new Error(r.message)
        // 正在看这条日志 ⇒ 收起日志面板，避免 pill 消失后还留着无入口的内容。
        if (jid === selectedJid) onSelect?.('')
        await load()
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e))
      } finally {
        setBusyJid(null)
      }
    },
    [load, onSelect, selectedJid],
  )
  // 旧→新：新任务追加在右端，刷新不重排；归档只影响总览，不删数据。
  const rows = [...(view?.rows ?? [])]
    .filter((r) => !r.archived)
    .sort(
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
          {tempPillArchivable(r.state) ? (
            <button
              type="button"
              className="tc-tpill__archive"
              disabled={busyJid === r.jid}
              aria-label={`归档临时任务 ${tempPillLabel(r)}`}
              title="从总览隐藏（不删记录/日志/产物；可在临时任务面板恢复）"
              onClick={(e) => {
                e.stopPropagation()
                void archive(r.jid)
              }}
              // 阻止外层 pill 把按钮的 Enter/Space 当成「打开日志」。
              onKeyDown={(e) => e.stopPropagation()}
            >
              {busyJid === r.jid ? '…' : '归档'}
            </button>
          ) : null}
        </span>
      ))}
      {notice ? (
        <span className="tc-tpill__err" role="status" title={notice}>
          归档失败
        </span>
      ) : null}
    </div>
  )
}
