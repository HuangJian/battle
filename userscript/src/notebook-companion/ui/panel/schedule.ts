/** panel/schedule.ts — 定时任务列表与执行历史渲染（DOM 结构原样搬运）。 */
import type { PanelHistoryRow, PanelOptions, PanelScheduleRow } from './index'

export function renderSchedule(
  doc: Document,
  schedList: HTMLElement,
  rows: PanelScheduleRow[],
  options: Pick<PanelOptions, 'onScheduleToggle' | 'onScheduleRemove'>,
): void {
  schedList.textContent = ''
  for (const row of rows) {
    const item = doc.createElement('div')
    item.className = 'sitem'
    const cb = doc.createElement('input')
    cb.type = 'checkbox'
    cb.checked = row.enabled
    cb.title = row.enabled ? '停用（到点不再执行）' : '启用'
    cb.addEventListener('change', () => options.onScheduleToggle?.(row.id, cb.checked))
    const text = doc.createElement('span')
    text.className = 'stext'
    text.textContent = row.text
    const next = doc.createElement('span')
    next.className = 'snext'
    next.textContent = row.next
    const del = doc.createElement('button')
    del.type = 'button'
    del.textContent = '✕'
    del.title = '删除这个定时任务'
    del.addEventListener('click', () => options.onScheduleRemove?.(row.id))
    item.append(cb, text, next, del)
    schedList.append(item)
  }
  if (rows.length === 0) {
    const empty = doc.createElement('div')
    empty.className = 'snote'
    empty.textContent = '没有定时任务'
    schedList.append(empty)
  }
}

export function renderHistory(doc: Document, hist: HTMLElement, rows: PanelHistoryRow[]): void {
  hist.textContent = ''
  hist.hidden = rows.length === 0
  if (rows.length === 0) return
  const label = doc.createElement('div')
  label.className = 'hlabel'
  label.textContent = '执行历史（本页）'
  hist.append(label)
  for (const row of rows) {
    const item = doc.createElement('div')
    item.className = 'hitem'
    item.setAttribute('data-ok', row.ok ? '1' : '0')
    const at = doc.createElement('span')
    at.className = 'hat'
    at.textContent = row.at
    const text = doc.createElement('span')
    text.textContent = `${row.text}${row.ok ? ' ✓' : ' ✗'}`
    item.append(at, text)
    if (!row.ok && row.reason) {
      const why = doc.createElement('span')
      why.className = 'hwhy'
      why.textContent = row.reason
      item.append(why)
    }
    hist.append(item)
  }
}
