/** colab/fold.ts — 折叠 UI（样式注入 / observer / 徽标按钮），原样搬运。 */
import type { CellRef, CmdResult } from '../types'
import { q, qa } from './dom'
import { COL_SEL } from './selectors'
import { FOLD_ATTR, FOLD_CLASS, FOLD_STYLE, FOLD_STYLE_ID } from './styles'
import { ColabCore } from './core'

export abstract class ColabFoldBase extends ColabCore {
  async setFoldedAll(collapsed: boolean): Promise<CmdResult> {
    const list = this.list()
    if (!list) return { ok: false, reason: '找不到 .notebook-cell-list（笔记本未就绪）' }
    if (!this.ensureStyle(FOLD_STYLE_ID, FOLD_STYLE)) {
      return { ok: false, reason: '无法注入折叠样式（没有 head）' }
    }
    if (collapsed) list.setAttribute(FOLD_ATTR, 'all')
    else list.removeAttribute(FOLD_ATTR)
    for (const el of qa<HTMLElement>(list, COL_SEL.cell)) el.removeAttribute(FOLD_ATTR)
    this.watchFold()
    this.syncFoldButtons()
    return { ok: true, detail: collapsed ? 'folded:all' : 'unfolded:all' }
  }

  async setFolded(cell: CellRef, collapsed: boolean): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    if (!this.ensureStyle(FOLD_STYLE_ID, FOLD_STYLE)) {
      return { ok: false, reason: '无法注入折叠样式（没有 head）' }
    }
    el.setAttribute(FOLD_ATTR, collapsed ? 'on' : 'off')
    this.watchFold()
    this.syncFoldButtons()
    return { ok: true, detail: collapsed ? 'folded' : 'unfolded' }
  }

  /** 观察 cell 进出 DOM（运行状态/重渲染会换节点）⇒ 重新贴回折叠徽标；输出区高频变化跳过。 */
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
        if (
          typeof target.closest === 'function' &&
          target.closest(`${COL_SEL.output}, .inputarea`)
        ) {
          continue
        }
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
    }
    const view = this.doc.defaultView as unknown as {
      queueMicrotask?: (fn: () => void) => void
    } | null
    if (view?.queueMicrotask) view.queueMicrotask(run)
    else setTimeout(run, 0)
  }

  protected ensureFoldUi(): void {
    if (this.foldUiReady) return
    if (!this.ensureStyle(FOLD_STYLE_ID, FOLD_STYLE)) return
    this.foldUiReady = true
    this.watchFold()
    this.syncFoldButtons()
  }

  /** 这个 cell 现在是折叠态吗（全局 all + 单段 on/off 覆盖）。 */
  protected isFolded(el: Element): boolean {
    const own = el.getAttribute(FOLD_ATTR)
    const all = this.list()?.getAttribute(FOLD_ATTR) === 'all'
    return own === 'on' || (all && own !== 'off')
  }

  /**
   * 每个代码 / 文本 cell 顶边常驻一个 CODE/MD 按键：
   * 折叠态点 = 只展开这一段，展开态点 = 折叠这一段（不必回面板）。
   */
  protected syncFoldButtons(): void {
    const list = this.list()
    if (!list) return
    for (const el of qa<HTMLElement>(list, COL_SEL.cell)) {
      if (!el.classList.contains('code') && !el.classList.contains('text')) continue
      const btn = q<HTMLElement>(el, `.${FOLD_CLASS}`) ?? this.addFoldButton(el)
      const folded = this.isFolded(el)
      const label = folded ? '展开' : '折叠'
      if (btn.textContent !== label) btn.textContent = label
      const title = folded ? '展开这个 cell（其余保持原样）' : '折叠这个 cell（只留顶部四行）'
      if (btn.title !== title) btn.title = title
    }
  }

  protected addFoldButton(el: HTMLElement): HTMLElement {
    const btn = this.doc.createElement('button')
    btn.type = 'button'
    btn.className = FOLD_CLASS
    btn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      el.setAttribute(FOLD_ATTR, this.isFolded(el) ? 'off' : 'on')
      this.syncFoldButtons()
    })
    el.append(btn)
    return btn
  }
}
