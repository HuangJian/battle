/** TempJobLogPanel.tsx — 总览页的「临时任务日志」（2026-12-07 用户口径：
 *  点总览的临时任务 pill ⇒ 在首页显示该任务的 logs）。
 *
 *  数据 = `GET /api/temp-job-log?jid=`（服务端优先 `records/<jid>/log.txt`，
 *  其次 `result.json` 的 `log.tail`）；5s 自刷，切换 jid 立即清空重取。
 *  能力边界：云端**在跑时**没有实时日志通道——未 `--follow` 的排队/在跑任务
 *  本地没有日志，服务端会给出明确说明（不伪造空日志）。
 */

import { useCallback, useEffect, useState } from 'preact/hooks'
import { fetchTempJobLog, type TempJobLogView } from '../lib/api-client'

export interface TempJobLogPanelProps {
  jid: string
  onClose: () => void
}

export function TempJobLogPanel({ jid, onClose }: TempJobLogPanelProps) {
  const [view, setView] = useState<TempJobLogView | null>(null)
  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await fetchTempJobLog(jid))
    } catch (e) {
      setView({
        jid,
        log: '',
        source: 'none',
        message: e instanceof Error ? e.message : String(e),
      })
    }
  }, [jid])
  useEffect(() => {
    setView(null)
    void load()
    const id = setInterval(() => void load(), 5000)
    return () => clearInterval(id)
  }, [load])
  const hint =
    view?.source === 'local' ? '本地 log.txt' : view?.source === 'result' ? '结果回传' : ''
  return (
    <section className="tc-templog" aria-label="临时任务日志">
      <header className="tc-templog__head">
        <b>临时任务日志</b>
        <code>{jid}</code>
        <span className="tc-templog__hint">{hint}</span>
        <button type="button" className="tc-btn tc-btn--sm" onClick={onClose}>
          关闭
        </button>
      </header>
      <pre className="tc-templog__body">{view?.log || view?.message || '加载中…'}</pre>
    </section>
  )
}
