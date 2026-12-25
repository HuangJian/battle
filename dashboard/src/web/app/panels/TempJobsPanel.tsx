/** TempJobsPanel.tsx — 「临时任务」只读列表 + 取消（plan/temp-training-jobs.plan.md §4.6，2026-12-07）。
 *
 *  数据源 = `GET /api/temp-jobs`（本地提交记录 × hub `/jobs/{id}/status`；服务端合并，
 *  前端不碰 token）。**不做提交表单**——提交走 CLI，避免把任意 argv 变成 UI 表单。
 *
 *  自取数是本面板的特例（其余面板的数据在 /api/state 里）：临时任务是低频、按 jid 的
 *  小列表，塞进主快照会让每次 5s 轮询都陪跑一遍 fs + hub 探测。取消 = 一个动作 POST，
 *  语义由 hub 裁决（在飞 409 不撤，只撤没领的），界面把原话显示出来。
 */

import { useCallback, useEffect, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import { fetchTempJobs, postAction } from '../lib/api-client'
import { DataTable, type Col } from '../../components/DataTable'
import { Empty } from '../../components/Empty'
import { Pill } from '../../components/Pill'
import { SectionHeader } from '../../components/SectionHeader'
import type { TempJobRow, TempJobsView } from '../../view'
import { TEMP_PANEL_TONE, TEMP_PILL_STATE_TEXT, tempPillArchivable } from './temp-job-pill'

function fmtSubmitted(ts: number | null): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

export function TempJobsPanel({
  readOnly = false,
}: {
  /** 只读模式（评审视图）：列表照读，取消按钮禁用。 */
  readOnly?: boolean
} = {}): ComponentChildren {
  const [view, setView] = useState<TempJobsView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyJid, setBusyJid] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await fetchTempJobs())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const cancel = useCallback(
    async (jid: string): Promise<void> => {
      setBusyJid(jid)
      setNotice(null)
      try {
        const r = await postAction('temp-job-cancel', { jobId: jid })
        setNotice(`[${jid}] ${r.ok ? '✓ ' : '✗ '}${r.message}`)
      } catch (e) {
        setNotice(`[${jid}] ✗ ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setBusyJid(null)
        await load()
      }
    },
    [load],
  )

  const setArchived = useCallback(
    async (jid: string, archived: boolean): Promise<void> => {
      setBusyJid(jid)
      setNotice(null)
      try {
        const r = await postAction('temp-job-archive', { jobId: jid, archived })
        setNotice(`[${jid}] ${r.ok ? '✓ ' : '✗ '}${r.message}`)
      } catch (e) {
        setNotice(`[${jid}] ✗ ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setBusyJid(null)
        await load()
      }
    },
    [load],
  )

  const cols: Col<TempJobRow>[] = [
    {
      key: 'state',
      label: '状态',
      sortValue: (r) => r.state,
      cell: (r) => (
        <span className="tc-tpj-state">
          <Pill tone={TEMP_PANEL_TONE[r.state]} title={`hub 状态映射：${r.state}`}>
            {TEMP_PILL_STATE_TEXT[r.state]}
          </Pill>
          {r.archived ? <span className="tc-muted">已归档</span> : null}
        </span>
      ),
    },
    {
      key: 'jid',
      label: 'jid',
      cell: (r) => <code>{r.jid.slice(0, 8)}</code>,
    },
    {
      key: 'script',
      label: '脚本 / 参数',
      sortValue: (r) => r.script,
      cell: (r) => (
        <span>
          <div>{r.script || '—'}</div>
          {r.argv.length > 0 ? <div className="tc-muted">{r.argv.join(' ')}</div> : null}
        </span>
      ),
    },
    {
      key: 'submittedAt',
      label: '提交时间',
      align: 'num',
      sortValue: (r) => r.submittedAt ?? -1,
      cell: (r) => fmtSubmitted(r.submittedAt),
    },
    {
      key: 'artifacts',
      label: '产物',
      align: 'num',
      sortValue: (r) => r.artifacts.length,
      cell: (r) =>
        r.exitCode === null && r.durationSec === null ? (
          '—'
        ) : (
          <span title={r.artifacts.join('\n') || '（无命中）'}>
            exit={r.exitCode ?? '—'} · {r.durationSec !== null ? `${r.durationSec}s` : '—'} ·{' '}
            {r.artifacts.length} 个
          </span>
        ),
    },
    {
      key: 'actions',
      label: '操作',
      cell: (r) =>
        r.archived ? (
          <button
            type="button"
            className="tc-btn tc-btn--sm"
            disabled={readOnly || busyJid === r.jid}
            title={readOnly ? '只读模式：不能恢复任务' : '恢复：重新显示在总览 pill 行'}
            onClick={() => void setArchived(r.jid, false)}
          >
            {busyJid === r.jid ? '恢复中…' : '恢复'}
          </button>
        ) : tempPillArchivable(r.state) ? (
          <button
            type="button"
            className="tc-btn tc-btn--sm"
            disabled={readOnly || busyJid === r.jid}
            title={readOnly ? '只读模式：不能归档任务' : '归档：从总览隐藏（不删数据）'}
            onClick={() => void setArchived(r.jid, true)}
          >
            {busyJid === r.jid ? '归档中…' : '归档'}
          </button>
        ) : (
          <button
            type="button"
            className="tc-btn tc-btn--sm"
            disabled={readOnly || busyJid === r.jid}
            title={readOnly ? '只读模式：不能作废任务' : '请求 hub 作废（在飞的不撤）'}
            onClick={() => void cancel(r.jid)}
          >
            {busyJid === r.jid ? '取消中…' : '取消'}
          </button>
        ),
    },
  ]

  const allRows = view?.rows ?? []
  const archivedCount = allRows.filter((r) => r.archived).length
  const rows = showArchived ? allRows : allRows.filter((r) => !r.archived)
  return (
    <section className="tc-wreg">
      <SectionHeader
        title="临时任务"
        count={view ? rows.length : undefined}
        hint="一次性脚本 job（kind=script）：CLI 提交、云机跑一次、产物归档 tmp/temp-jobs/<jid>/（plan/temp-training-jobs §4.6；归档只影响总览显示，不删数据）"
        note={
          view
            ? view.hubReachable
              ? `状态来源 hub：${view.hubBase}`
              : 'hub 不可达——排队/在跑暂显「未知」，终态以本地结果为准'
            : undefined
        }
      />
      {error ? (
        <Empty kind="error" reason={`临时任务列表读取失败：${error}`} onRetry={() => void load()} />
      ) : !view ? (
        <Empty kind="loading" reason="正在读 nn-training/tmp/temp-jobs/ 与 hub 状态…" />
      ) : (
        <>
          {notice ? (
            <div className="tc-muted" role="status">
              {notice}
            </div>
          ) : null}
          <DataTable<TempJobRow>
            columns={cols}
            rows={rows}
            rowKey={(r) => r.jid}
            searchKeys={['script', 'argv', 'jid']}
            columnsMenu={false}
            emptyText={
              archivedCount > 0 && !showArchived
                ? '没有未归档的临时任务——用上方「显示已归档」查看'
                : '还没有临时任务：提交走 CLI（启动器 --remote 或 python -m remote.temp_submit）'
            }
            ariaLabel="临时任务列表"
            toolbarBeforeTop={
              <>
                <button type="button" className="tc-btn tc-btn--sm" onClick={() => void load()}>
                  刷新
                </button>
                {archivedCount > 0 ? (
                  <button
                    type="button"
                    className="tc-btn tc-btn--sm"
                    aria-pressed={showArchived}
                    onClick={() => setShowArchived((v) => !v)}
                  >
                    {showArchived
                      ? `隐藏已归档 (${archivedCount})`
                      : `显示已归档 (${archivedCount})`}
                  </button>
                ) : null}
              </>
            }
          />
        </>
      )}
    </section>
  )
}
