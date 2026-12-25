/** kaggle/base.ts — run/clear/toggle + 折叠 UI + 定时徽标 + 滚动（原样搬运）。 */
import { SEL } from '../../selectors'
import type { CellRef, CmdResult } from '../types'
import { q, qa } from './dom'
import {
  FOLD_ATTR,
  FOLD_CLASS,
  FOLD_STYLE_ID,
  SCHED_ATTR,
  SCHED_BANNER_ID,
  SCHED_BANNER_ROW,
  SCHED_CLASS,
  SCHED_STYLE_ID,
} from './selectors'
import { FOLD_STYLE, SCHED_STYLE } from './styles'
import { KaggleFrameCore } from './core'

export abstract class KaggleAdapterBase extends KaggleFrameCore {
  async runCell(cell: CellRef): Promise<CmdResult> {
    const sel = await this.select(cell)
    if (!sel.ok) return sel
    const beforePrompt = this.promptText(cell)
    const beforeOutput = this.outputText(cell)
    const queued = this.isExecuting(cell)
    // 内核还在连接时点运行多半是空点（2026-11-02 13:20 事故）：留给调度器在迟到窗口内重试。
    // 已排队时也先不点（上一次点击可能已生效）：等内核连上并确认执行仍在，避免双跑。
    if (!queued && this.kernelStatus() === 'connecting') {
      return { ok: false, retry: true, reason: '内核正在连接（等会话就绪后再运行）' }
    }
    if (!queued) {
      const r = await this.command('notebook:run-cell')
      const alt = r.ok ? r : await this.command('runmenu:run') // 工具栏/溢出菜单里的那份
      if (!alt.ok) return alt
    }
    const step = 100
    /** 证据要持续一小会儿：iframe 重载会把排队状态清掉，一闪而过不能算数。 */
    const holdMs = 250
    for (let waited = 0; waited <= this.hooks.runStartTimeoutMs; waited += step) {
      // connecting 期间的 `[*]` 可能是「排队但连不上」：等内核真连上再认账
      if (this.kernelStatus() !== 'connecting') {
        if (this.isExecuting(cell)) {
          await this.hooks.wait(holdMs)
          if (this.isExecuting(cell) && this.kernelStatus() !== 'connecting') {
            return { ok: true, detail: queued ? 'already-running' : 'running' }
          }
          continue // 证据在沉淀窗里消失 ⇒ 当作没执行，继续等
        }
        // 秒完的 cell 不一定留下 `[*]`，也不一定有输出：提示符变号同样是执行证据
        if (this.promptText(cell) !== beforePrompt) return { ok: true, detail: 'ran' }
        if (this.outputText(cell) !== beforeOutput) return { ok: true, detail: 'running' }
      }
      await this.hooks.wait(step)
    }
    return {
      ok: false,
      retry: true,
      reason:
        this.kernelStatus() === 'connecting'
          ? '点击运行后内核仍在连接（cell 未确认开始执行）'
          : '点击了运行，但 cell 未进入执行状态（命令可能空点）',
    }
  }

  async clearCellOutput(cell: CellRef): Promise<CmdResult> {
    return this.commandChecked(
      'notebook:clear-cell-output',
      cell,
      () => this.outputChildren(cell) === 0,
    )
  }

  async toggleCell(cell: CellRef, part: 'input' | 'output'): Promise<CmdResult> {
    const el = this.cellEl(cell)
    const collapser = el
      ? q<HTMLElement>(el, part === 'input' ? SEL.inputCollapser : SEL.outputCollapser)
      : null
    if (collapser) {
      const before = el?.className ?? ''
      collapser.click()
      for (let waited = 0; waited < 500; waited += 50) {
        if ((el?.className ?? '') !== before) return { ok: true, detail: 'collapser' }
        await this.hooks.wait(50)
      }
    }
    const hide = part === 'input' ? 'notebook:hide-cell-code' : 'notebook:hide-cell-outputs'
    const show = part === 'input' ? 'notebook:show-cell-code' : 'notebook:show-cell-outputs'
    const hidden = el?.querySelector(part === 'input' ? SEL.inputArea : SEL.outputArea)
    return this.command(hidden ? hide : show, { cell })
  }

  protected ensureFoldStyle(): boolean {
    if (!this.doc.getElementById(FOLD_STYLE_ID)) {
      const parent = this.doc.head ?? this.doc.documentElement
      if (!parent) return false
      const style = this.doc.createElement('style')
      style.id = FOLD_STYLE_ID
      style.textContent = FOLD_STYLE
      parent.append(style)
    }
    this.watchFold()
    return true
  }

  /** 观察 cell 进出 DOM（虚拟化/重渲染）⇒ 补回「展开」按钮；输出/输入区的高频变化跳过。 */
  protected watchFold(): void {
    if (this.unfoldObserver) return
    const view = this.doc.defaultView as unknown as {
      MutationObserver?: new (cb: (records: MutationRecord[]) => void) => {
        observe(node: Node, init: MutationObserverInit): void
        disconnect(): void
      }
    } | null
    const Ctor = view?.MutationObserver
    if (!Ctor || !this.doc.documentElement) return
    this.unfoldObserver = new Ctor((records) => {
      for (const r of records) {
        const target = r.target as unknown as Element
        if (typeof target.closest !== 'function') {
          this.queueFoldSync()
          return
        }
        if (target.closest(SEL.outputArea) || target.closest(SEL.inputArea)) continue
        this.queueFoldSync()
        return
      }
    })
    this.unfoldObserver.observe(this.doc.documentElement, { childList: true, subtree: true })
  }

  protected queueFoldSync(): void {
    if (this.unfoldSyncQueued) return
    this.unfoldSyncQueued = true
    const run = (): void => {
      this.unfoldSyncQueued = false
      this.syncFoldButtons()
      this.syncScheduledBadges()
      this.syncScheduleBanner()
    }
    const view = this.doc.defaultView as unknown as {
      queueMicrotask?: (fn: () => void) => void
    } | null
    if (view?.queueMicrotask) view.queueMicrotask(run)
    else setTimeout(run, 0)
  }

  protected ensureFoldUi(): void {
    if (this.foldUiReady) return
    if (!this.ensureFoldStyle()) return
    this.foldUiReady = true
    this.syncFoldButtons()
  }

  /** 这个 cell 现在是折叠态吗（全局 all + 单段 on/off 覆盖）。 */
  protected isFolded(el: Element): boolean {
    const own = el.getAttribute(FOLD_ATTR)
    const all = this.notebook()?.getAttribute(FOLD_ATTR) === 'all'
    return own === 'on' || (all && own !== 'off')
  }

  /**
   * 每个代码 / markdown cell 顶边常驻一个 CODE/MD 按键：
   * 折叠态点 = 只展开这一段，展开态点 = 折叠这一段（不必回面板）。
   */
  protected syncFoldButtons(): void {
    const nb = this.notebook()
    if (!nb) return
    for (const el of qa<HTMLElement>(nb, SEL.cell)) {
      if (!el.classList.contains('jp-CodeCell') && !el.classList.contains('jp-MarkdownCell')) {
        continue
      }
      const btn = q<HTMLElement>(el, `.${FOLD_CLASS}`) ?? this.addFoldButton(el)
      const folded = this.isFolded(el)
      const label = folded ? '展开' : '折叠'
      if (btn.textContent !== label) btn.textContent = label
      const title = folded ? '展开这个 cell（其余保持原样）' : '折叠这个 cell（只留顶部四行）'
      if (btn.title !== title) btn.title = title
    }
  }

  protected ensureSchedStyle(): boolean {
    if (!this.doc.getElementById(SCHED_STYLE_ID)) {
      const parent = this.doc.head ?? this.doc.documentElement
      if (!parent) return false
      const style = this.doc.createElement('style')
      style.id = SCHED_STYLE_ID
      style.textContent = SCHED_STYLE
      parent.append(style)
    }
    return true
  }

  protected markForCell(el: HTMLElement): { id: string; label: string } | null {
    const uuid = el.getAttribute('data-uuid')
    const attrIndex = Number(el.getAttribute('data-windowed-list-index') ?? NaN)
    // 没有虚拟化属性（AI Studio 的 JupyterLab 分支：不虚拟化、无 data-uuid）⇒ 退到 DOM 序号，
    // 与 cells() 的 id 同一口径；否则定时目标永远匹配不上（徽标/倒计时一个都不显示）。
    const index = Number.isInteger(attrIndex)
      ? attrIndex
      : qa<HTMLElement>(this.root(), SEL.cell).indexOf(el)
    for (const m of this.schedMarks) {
      if (m.uuid && uuid && m.uuid === uuid) return m
      if (m.index !== undefined && Number.isInteger(index) && m.index === index) return m
    }
    return null
  }

  /** 定时目标徽标：目标 cell 顶部一条醒目横幅；不是目标 / 标记被清掉的 cell 移除。 */
  protected syncScheduledBadges(): void {
    const nb = this.notebook()
    if (!nb) return
    for (const el of qa<HTMLElement>(nb, SEL.cell)) {
      const mark = this.markForCell(el)
      const badge = q<HTMLElement>(el, `.${SCHED_CLASS}`)
      if (!mark) {
        if (badge) badge.remove()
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

  /** 顶部悬浮徽标：只列非 cell 任务（运行全部/停会话/中断内核），按 id 增量更新。 */
  protected syncScheduleBanner(): void {
    const existing = this.doc.getElementById(SCHED_BANNER_ID) as HTMLElement | null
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
      box.className = 'bnc-sched-banner'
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
   * 宿主下发的定时徽标：`run-cell` 目标（uuid 优先，index 兜底）挂 cell；
   * 其余动作（运行全部/停会话/中断）挂帧顶部悬浮条。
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
    if (!this.ensureSchedStyle()) return { ok: false, reason: '无法注入定时徽标样式（没有 head）' }
    this.watchFold() // 复用同一个 observer：虚拟化重渲染后把徽标补回来
    this.syncScheduledBadges()
    this.syncScheduleBanner()
    return { ok: true, detail: `marks:${this.schedMarks.length}+${this.schedBanners.length}` }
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

  /**
   * 全部折叠/展开。先 `notebook:show-all-cell-code` 还原 Jupyter 原生折叠（原生折叠会把
   * 输入整段藏掉，留不下顶部四行），再由根属性 + 注入样式接管。
   */
  async setFoldedAll(collapsed: boolean): Promise<CmdResult> {
    const nb = this.notebook()
    if (!nb) return { ok: false, reason: '找不到 .jp-Notebook（笔记本未就绪）' }
    if (!this.ensureFoldStyle()) return { ok: false, reason: '无法注入折叠样式（没有 head）' }
    await this.command('notebook:show-all-cell-code')
    if (collapsed) nb.setAttribute(FOLD_ATTR, 'all')
    else nb.removeAttribute(FOLD_ATTR)
    // 全部切换时清掉单 cell 覆盖，否则「展开全部」会被之前的 off/on 拦住
    for (const el of qa<HTMLElement>(nb, SEL.cell)) el.removeAttribute(FOLD_ATTR)
    this.syncFoldButtons()
    return { ok: true, detail: collapsed ? 'folded:all' : 'unfolded:all' }
  }

  /** 单个 cell：代码 / markdown 同一套属性；全局折叠时 `off` 覆盖成展开。 */
  async setFolded(cell: CellRef, collapsed: boolean): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    if (!this.ensureFoldStyle()) return { ok: false, reason: '无法注入折叠样式（没有 head）' }
    // 原生折叠只能整段隐藏 ⇒ 先还原，再由属性接管「顶部四行」
    await this.command('notebook:show-cell-code', { cell })
    el.setAttribute(FOLD_ATTR, collapsed ? 'on' : 'off')
    this.syncFoldButtons()
    return { ok: true, detail: collapsed ? 'folded' : 'unfolded' }
  }

  protected scrollCandidates(): HTMLElement[] {
    const out: HTMLElement[] = []
    const push = (el: Element | null | undefined): void => {
      if (el && !out.includes(el as HTMLElement)) out.push(el as HTMLElement)
    }
    const nb = this.notebook()
    push(nb ? q(nb, SEL.scrollOuter) : null)
    push(nb)
    // 谁在滚各布局不同（AI Studio 是 dock 面板，Kaggle 是 windowed 外层）⇒ 把祖先全列上
    for (let cur = nb?.parentElement ?? null; cur; cur = cur.parentElement) push(cur)
    push(q(this.doc, '.jp-NotebookPanel'))
    push(this.doc.scrollingElement)
    push(this.doc.documentElement)
    push(this.doc.body)
    return out
  }

  protected pinScroll(el: HTMLElement, top: number): void {
    const view = this.doc.defaultView as unknown as {
      requestAnimationFrame?: (cb: () => void) => number
    } | null
    const pin = (): void => {
      el.scrollTop = top
    }
    if (view?.requestAnimationFrame) view.requestAnimationFrame(pin)
    else setTimeout(pin, 16)
  }

  /**
   * 顶/底：按候选容器逐个试，读回 `scrollTop` 验证（overflow 不是 auto/scroll 的容器赋值无效）；
   * 全都不行再让首/末个已渲染 cell 自己滚进视口。失败必须带原因，不静默报成功。
   */
  scroll(to: 'top' | 'bottom'): CmdResult {
    const tried: string[] = []
    for (const el of this.scrollCandidates()) {
      const max = Math.max(0, el.scrollHeight - el.clientHeight)
      if (max <= 1) continue
      const want = to === 'top' ? 0 : max
      const before = el.scrollTop
      el.scrollTop = want
      this.fireScroll(el)
      const label = el.classList[0] ?? el.tagName
      const atTarget = Math.abs(el.scrollTop - want) <= 1
      const overflowY = this.doc.defaultView?.getComputedStyle(el).overflowY
      const scrollable = overflowY === 'auto' || overflowY === 'scroll'
      if (atTarget && (before !== want || scrollable)) {
        this.pinScroll(el, want) // 防虚拟化/重渲染在下一帧回写旧位置
        return { ok: true, detail: `${to} → ${label}@${el.scrollTop}` }
      }
      if (scrollable) {
        // 平滑滚动/布局后回写：值可能下一帧才落地，先认这个容器并补钉一次
        this.pinScroll(el, want)
        return { ok: true, detail: `${to} → ${label}@pin` }
      }
      tried.push(`${label}:${el.scrollTop}/${want}`)
    }
    const cells = qa<HTMLElement>(this.root(), SEL.cell)
    const anchor = to === 'top' ? cells[0] : cells[cells.length - 1]
    if (anchor && typeof anchor.scrollIntoView === 'function') {
      anchor.scrollIntoView({ block: to === 'top' ? 'start' : 'end' })
      return { ok: true, detail: `scrollIntoView ${to}` }
    }
    return { ok: false, reason: `找不到可滚动容器（试过 ${tried.join(', ') || '无'}）` }
  }

  scrollOuter(to: 'top' | 'bottom'): CmdResult {
    const win = this.doc.defaultView
    if (!win) return { ok: false, reason: '没有 window' }
    win.scrollTo(0, to === 'top' ? 0 : win.document.body.scrollHeight)
    return { ok: true }
  }
}
