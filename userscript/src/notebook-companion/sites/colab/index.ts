/** colab/index.ts — Colab 站点门面：ColabAdapter 最终子类 + 会话适配器/解析函数再导出。 */
import { deepQuery } from '../../selectors'
import type { CellRef, CmdResult, FrameAdapter } from '../types'
import { clickDeep, q, qa } from './dom'
import { COL_SEL } from './selectors'
import {
  SCHED_ATTR,
  SCHED_BANNER_ID,
  SCHED_BANNER_ROW,
  SCHED_CLASS,
  SCHED_STYLE,
  SCHED_STYLE_ID,
} from './styles'
import { ColabFoldBase } from './fold'
export { COL_SEL } from './selectors'
export type { ColabHooks } from './selectors'
export { ColabSessionAdapter, parseColabNotebookKey, parseColabSession } from './session'

export class ColabAdapter extends ColabFoldBase implements FrameAdapter {
  async command(id: string, args: { cell?: CellRef } = {}): Promise<CmdResult> {
    if (args.cell) {
      const sel = await this.select(args.cell)
      if (!sel.ok) return sel
    }
    switch (id) {
      case 'notebook:run-all-cells': {
        const btn = deepQuery(this.doc, '#toolbar-run-button') as HTMLElement | null
        if (!btn) return { ok: false, reason: '找不到工具栏「Run all cells in notebook」按钮' }
        clickDeep(btn)
        return { ok: true, detail: 'clicked:run-all' }
      }
      case 'notebook:interrupt-kernel': {
        const trigger = deepQuery(
          this.doc,
          '#toolbar-run-button-more-actions',
        ) as HTMLElement | null
        if (!trigger) return { ok: false, reason: '找不到工具栏「更多操作」按钮' }
        return this.pickMenuItem(
          trigger,
          (el) =>
            el.getAttribute('command') === 'interrupt' ||
            /\binterrupt\b/i.test(el.textContent ?? ''),
          null,
        )
      }
      case 'notebook:clear-all-cell-outputs': {
        const trigger = deepQuery(
          this.doc,
          '#toolbar-run-button-more-actions',
        ) as HTMLElement | null
        if (!trigger) return { ok: false, reason: '找不到工具栏「更多操作」按钮' }
        const codes = this.cells().filter((c) => c.kind === 'code')
        if (codes.every((c) => this.outputText(c) === ''))
          return { ok: true, detail: 'already-empty' }
        const emptied = (): boolean => codes.every((c) => this.outputText(c) === '')
        return this.pickMenuItem(
          trigger,
          (el) =>
            el.getAttribute('command') === 'clear-outputs' ||
            /clear all outputs/i.test(el.textContent ?? ''),
          emptied,
        )
      }
      case 'notebook:run-cell': {
        const cell = this.activeCell()
        if (!cell) return { ok: false, reason: '没有选中的 cell' }
        return this.runCell(cell)
      }
      default:
        return { ok: false, reason: `colab 不支持命令 ${id}（未实测，不猜）` }
    }
  }

  private markForCell(el: HTMLElement, index: number): { id: string; label: string } | null {
    for (const m of this.schedMarks) {
      if (m.uuid && el.id && m.uuid === el.id) return m
      if (m.index !== undefined && Number.isInteger(index) && m.index === index) return m
    }
    return null
  }

  /** 目标 cell 徽标：每拍贴回（Colab 重渲染会把徽标冲掉，宿主 1s 调一次即可自愈）。 */
  private syncBadges(): void {
    const list = this.list()
    if (!list) return
    for (const [i, el] of qa<HTMLElement>(list, COL_SEL.cell).entries()) {
      const label = /^Cell (\d+):/.exec(el.getAttribute('aria-label') ?? '')
      const index = label ? Number(label[1]) : i
      const mark = this.markForCell(el, index)
      const badge = q<HTMLElement>(el, `.${SCHED_CLASS}`)
      if (!mark) {
        badge?.remove()
        el.removeAttribute(SCHED_ATTR)
        continue
      }
      el.setAttribute(SCHED_ATTR, '1')
      const text = `⏰ 已定时 · ${mark.label}`
      if (badge) {
        if (badge.textContent !== text) badge.textContent = text
        continue
      }
      const b = this.doc.createElement('div')
      b.className = SCHED_CLASS
      b.textContent = text
      b.title = '已设置定时执行（只跑一次；在面板「定时」组删除或停用）'
      el.prepend(b)
    }
  }

  /** 顶部悬浮徽标：只列非 cell 任务（运行全部/停会话/中断内核）。 */
  private syncBanner(): void {
    const existing = this.doc.getElementById(SCHED_BANNER_ID)
    if (this.schedBanners.length === 0) {
      existing?.remove()
      return
    }
    const parent = this.doc.body ?? this.doc.documentElement
    if (!parent) return
    let box = existing
    if (!box) {
      box = this.doc.createElement('div')
      box.id = SCHED_BANNER_ID
      box.className = SCHED_BANNER_ID
      parent.append(box)
    }
    const seen = new Set<string>()
    for (const b of this.schedBanners) {
      seen.add(b.id)
      let row = qa<HTMLElement>(box, '[data-bnc-banner]').find(
        (el) => el.getAttribute('data-bnc-banner') === b.id,
      )
      if (!row) {
        row = this.doc.createElement('div')
        row.className = SCHED_BANNER_ROW
        row.setAttribute('data-bnc-banner', b.id)
        box.append(row)
      }
      const text = `⏰ ${b.label}`
      if (row.textContent !== text) row.textContent = text
    }
    for (const row of qa<HTMLElement>(box, '[data-bnc-banner]')) {
      if (!seen.has(row.getAttribute('data-bnc-banner') ?? '')) row.remove()
    }
  }

  /**
   * 定时徽标：`run-cell` 目标挂 cell，其余动作（运行全部/停会话/中断）挂页面顶部悬浮条。
   * 幂等：每次调用都按当前 marks 重贴，cell 重渲染后下一拍自动补回。
   */
  setScheduledMarks(
    marks: Array<{ id?: string; label?: string; uuid?: string; index?: number; action?: string }>,
  ): CmdResult {
    const cells: Array<{ id: string; label: string; uuid?: string; index?: number }> = []
    const banners: Array<{ id: string; label: string }> = []
    for (const m of marks) {
      const id = typeof m.id === 'string' ? m.id : ''
      const label = typeof m.label === 'string' && m.label ? m.label : '已设置'
      if (typeof m.action === 'string' && m.action && m.action !== 'run-cell') {
        banners.push({ id, label })
        continue
      }
      cells.push({
        id,
        label,
        ...(typeof m.uuid === 'string' && m.uuid ? { uuid: m.uuid } : {}),
        ...(typeof m.index === 'number' && Number.isInteger(m.index) ? { index: m.index } : {}),
      })
    }
    this.schedMarks = cells
    this.schedBanners = banners
    if (!this.ensureStyle(SCHED_STYLE_ID, SCHED_STYLE)) {
      return { ok: false, reason: '无法注入定时徽标样式（没有 head）' }
    }
    this.syncBadges()
    this.syncBanner()
    return { ok: true, detail: `marks:${cells.length}+${banners.length}` }
  }
}
