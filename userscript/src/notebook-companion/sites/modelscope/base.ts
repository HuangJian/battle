/** modelscope/base.ts — 滚动 / 高亮 / 折叠 UI / 定时徽标（原样搬运）。 */
import type { CellRef, CmdResult } from '../types'
import { q, qa } from './dom'
import { CELL_PREFIX, MS_SEL } from './selectors'
import {
  FOLD_ATTR,
  FOLD_CLASS,
  HIT_CLASS,
  SCHED_ATTR,
  SCHED_BANNER_ID,
  SCHED_BANNER_ROW,
  SCHED_CLASS,
  STYLE,
  STYLE_ID,
} from './styles'
import { ModelscopeCore } from './core'

export abstract class ModelscopeAdapterBase extends ModelscopeCore {
  // ── 滚动 / 折叠 / 高亮 / 徽标 ──

  protected fireScroll(el: HTMLElement): void {
    const Ctor = (this.doc.defaultView?.Event ?? Event) as typeof Event
    el.dispatchEvent(new Ctor('scroll'))
  }

  /** 候选滚动容器：VS Code 的列表真实滚动量在 `.monaco-scrollable-element` 上。 */
  protected scrollTargets(): HTMLElement[] {
    const out: HTMLElement[] = []
    const push = (el: Element | null | undefined): void => {
      if (el && !out.includes(el as HTMLElement)) out.push(el as HTMLElement)
    }
    push(q(this.root(), MS_SEL.scroller))
    push(q(this.root(), '.cell-list-container'))
    push(this.doc.scrollingElement)
    push(this.doc.documentElement)
    push(this.doc.body)
    return out
  }

  scroll(to: 'top' | 'bottom'): CmdResult {
    const tried: string[] = []
    for (const el of this.scrollTargets()) {
      const max = Math.max(0, el.scrollHeight - el.clientHeight)
      if (max <= 1) continue
      const want = to === 'top' ? 0 : max
      el.scrollTop = want
      this.fireScroll(el)
      const label = el.id || el.classList[0] || el.tagName
      if (Math.abs(el.scrollTop - want) <= 1) {
        return { ok: true, detail: `${to} → ${label}@${el.scrollTop}` }
      }
      tried.push(`${label}:${el.scrollTop}/${want}`)
    }
    return { ok: false, reason: `没有可滚动容器（${tried.join(' ') || '无候选'}）` }
  }

  scrollOuter(to: 'top' | 'bottom'): CmdResult {
    return this.scroll(to)
  }

  flash(cell: CellRef): void {
    const el = this.cellEl(cell)
    if (!el) return
    this.ensureStyle()
    el.classList.add(HIT_CLASS)
    setTimeout(() => el.classList.remove(HIT_CLASS), 1500)
  }

  protected ensureStyle(): boolean {
    if (!this.doc.getElementById(STYLE_ID)) {
      const parent = this.doc.head ?? this.doc.documentElement
      if (!parent) return false
      const style = this.doc.createElement('style')
      style.id = STYLE_ID
      style.textContent = STYLE
      parent.append(style)
    }
    return true
  }

  protected ensureFoldUi(): void {
    if (this.foldUiReady) return
    if (!this.ensureStyle()) return
    this.foldUiReady = true
    this.watchFold()
    this.syncFoldButtons()
  }

  /** 观察 cell 进出 DOM（虚拟化/重渲染会换行节点）⇒ 补回按键与折叠态；输出区变化跳过（读不到）。 */
  protected watchFold(): void {
    if (this.foldObserver) return
    const view = this.doc.defaultView as unknown as {
      MutationObserver?: new (cb: (records: MutationRecord[]) => void) => {
        observe(node: Node, init: MutationObserverInit): void
        disconnect(): void
      }
    } | null
    const Ctor = view?.MutationObserver
    if (!Ctor || !this.doc.documentElement) return
    this.foldObserver = new Ctor((records) => {
      for (const r of records) {
        const target = r.target as unknown as Element
        if (typeof target.closest === 'function' && target.closest(MS_SEL.output)) continue
        this.queueFoldSync()
        return
      }
    })
    this.foldObserver.observe(this.doc.documentElement, { childList: true, subtree: true })
  }

  protected queueFoldSync(): void {
    if (this.foldSyncQueued) return
    this.foldSyncQueued = true
    const run = (): void => {
      this.foldSyncQueued = false
      this.syncFoldButtons()
      this.syncBadges()
      this.syncBanner()
    }
    const view = this.doc.defaultView as unknown as {
      queueMicrotask?: (fn: () => void) => void
    } | null
    if (view?.queueMicrotask) view.queueMicrotask(run)
    else setTimeout(run, 0)
  }

  protected isFolded(index: number): boolean {
    return this.foldOverrides.get(index) ?? this.foldAll
  }

  /** 每个 code/markdown 行顶边常驻一个折叠按键（折叠态点=只展开这段，展开态点=折叠这段）。 */
  protected syncFoldButtons(): void {
    if (!this.notebook()) return
    for (const el of qa<HTMLElement>(this.root(), MS_SEL.cell)) {
      const index = Number(el.getAttribute('data-index') ?? NaN)
      if (!Number.isFinite(index)) continue
      const folded = this.isFolded(index)
      if (folded) el.setAttribute(FOLD_ATTR, 'on')
      else el.removeAttribute(FOLD_ATTR)
      const btn = q<HTMLElement>(el, `.${FOLD_CLASS}`) ?? this.addFoldButton(el, index)
      const label = folded ? '展开' : '折叠'
      if (btn.textContent !== label) btn.textContent = label
      const title = folded ? '展开这个 cell（其余保持原样）' : '折叠这个 cell（只留顶部四行）'
      if (btn.title !== title) btn.title = title
    }
  }

  protected addFoldButton(el: HTMLElement, index: number): HTMLElement {
    const btn = this.doc.createElement('button')
    btn.type = 'button'
    btn.className = FOLD_CLASS
    btn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      this.foldOverrides.set(index, !this.isFolded(index))
      this.syncFoldButtons()
    })
    el.append(btn)
    return btn
  }

  protected markForCell(index: number, id: string): { id: string; label: string } | null {
    for (const m of this.schedMarks) {
      if (m.uuid && m.uuid === id) return m
      if (m.index !== undefined && Number.isInteger(m.index) && m.index === index) return m
    }
    return null
  }

  /** 目标 cell 徽标：每拍贴回（列表回收行会把徽标冲掉，宿主 1s 调一次即可自愈）。 */
  protected syncBadges(): void {
    if (!this.notebook()) return
    for (const el of qa<HTMLElement>(this.root(), MS_SEL.cell)) {
      const index = Number(el.getAttribute('data-index') ?? NaN)
      if (!Number.isFinite(index)) continue
      const id = `${CELL_PREFIX}${index}`
      const mark = this.markForCell(index, id)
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
      el.append(b)
    }
  }

  /** 顶部悬浮徽标：只列非 cell 任务（运行全部/停会话/中断内核）。 */
  protected syncBanner(): void {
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
   * 幂等：每次调用都按当前 marks 重贴。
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
    if (!this.ensureStyle()) return { ok: false, reason: '无法注入徽标样式（没有 head）' }
    this.syncBadges()
    this.syncBanner()
    return { ok: true, detail: `marks:${cells.length}+${banners.length}` }
  }
}
