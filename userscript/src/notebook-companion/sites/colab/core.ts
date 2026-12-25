/** colab/core.ts — ColabAdapter 核心（取 cell / 读写 / 选择 / 命令分发辅助）。
 *
 * 折叠 UI 在 `fold.ts`、定时徽标与命令在 `index.ts`；字段 protected 供子类复用。
 * 方法体原样搬运，判据顺序未改。
 */
import { normalizeNewlines } from '../../../utils'
import { deepQuery } from '../../selectors'
import { pageMonaco, replaceMonacoSource } from '../hub-url'
import type { CellRef, CmdResult } from '../types'
import { clickAt, clickDeep, defaultNextFrame, defaultWait, q, qa, textOf } from './dom'
import { COL_SEL } from './selectors'
import { FOLD_ATTR, FOLD_STYLE, FOLD_STYLE_ID, HIT_CLASS } from './styles'
import type { ColabHooks } from './selectors'

/** 命名步骤：按 cell 的 class 判类型（code / markdown / raw）。 */
export function colabCellKind(el: Element): CellRef['kind'] {
  return el.classList.contains('code') ? 'code' : el.classList.contains('text') ? 'markdown' : 'raw'
}

export abstract class ColabCore {
  readonly site = 'colab' as const
  protected listEl: Element | null = null
  protected readonly hooks: Required<ColabHooks>
  /** 已设「运行 cell」定时器的目标（徽标由 1s 定时器反复贴回，重渲染不怕丢）。 */
  protected schedMarks: Array<{ id: string; label: string; uuid?: string; index?: number }> = []
  protected schedBanners: Array<{ id: string; label: string }> = []
  /** 折叠徽标的 observer：cell 重渲染后把 CODE/MD 徽标补回来。 */
  protected foldObserver: {
    observe(node: Node, init: MutationObserverInit): void
    disconnect(): void
  } | null = null
  protected foldSyncQueued = false
  /** 折叠按键是否已常驻（首次取 cells 时装样式 + observer）。 */
  protected foldUiReady = false

  /** 子类 fold.ts 提供：首次取 cells 时装样式 + observer。 */
  protected abstract ensureFoldUi(): void

  constructor(
    protected readonly doc: Document,
    hooks: ColabHooks = {},
  ) {
    this.hooks = {
      wait: hooks.wait ?? defaultWait,
      nextFrame: hooks.nextFrame ?? defaultNextFrame,
      maxScanSteps: hooks.maxScanSteps ?? 400,
      selectTimeoutMs: hooks.selectTimeoutMs ?? 700,
    }
  }

  protected list(): Element | null {
    if (this.listEl?.isConnected) return this.listEl
    this.listEl = deepQuery(this.doc, COL_SEL.list)
    return this.listEl
  }

  protected root(): ParentNode {
    return this.list() ?? this.doc
  }

  get ready(): boolean {
    return this.list() !== null
  }

  cells(): CellRef[] {
    this.ensureFoldUi()
    return qa<HTMLElement>(this.root(), COL_SEL.cell)
      .map((el, i) => {
        const m = /^Cell (\d+):/.exec(el.getAttribute('aria-label') ?? '')
        const index = m ? Number(m[1]) : i
        const kind = colabCellKind(el)
        return {
          id: el.id || `index-${index}`,
          index: Number.isFinite(index) ? index : i,
          kind,
        } satisfies CellRef
      })
      .sort((a, b) => a.index - b.index)
  }

  protected cellEl(cell: CellRef): HTMLElement | null {
    const all = qa<HTMLElement>(this.root(), COL_SEL.cell)
    const byId = all.find((el) => el.id !== '' && el.id === cell.id)
    return byId ?? all[cell.index] ?? null
  }

  /** 输出全文：优先 `pre`（流式/异常都在里面）；没有 pre（图像/HTML）就取渲染容器的文本。 */
  outputText(cell: CellRef): string {
    const el = this.cellEl(cell)
    if (!el) return ''
    const out = q<HTMLElement>(el, COL_SEL.output)
    if (!out) return ''
    const pres = qa<HTMLElement>(out, 'pre')
    if (pres.length > 0) {
      return normalizeNewlines(pres.map((p) => p.textContent ?? '').join('\n'))
    }
    const body = q<HTMLElement>(out, '.output-iframe-container') ?? out
    return normalizeNewlines(body.textContent ?? '')
  }

  /**
   * 源码 = Monaco 逐行 `.view-line` 的文本（`&nbsp;` 还原成空格）。
   * 整 cell 不内滚 ⇒ 行都在 DOM；文本 cell 没有编辑器，退到渲染出来的 markdown。
   */
  sourceText(cell: CellRef): string {
    const el = this.cellEl(cell)
    if (!el) return ''
    const lines = qa<HTMLElement>(el, COL_SEL.viewLine)
    if (lines.length > 0) {
      return normalizeNewlines(lines.map((l) => textOf(l)).join('\n'))
    }
    const md = q<HTMLElement>(el, '.markdown') ?? q<HTMLElement>(el, '.text-top-div')
    return normalizeNewlines(md?.textContent ?? '')
  }

  /** Colab 的 `.running` 只标真正在跑的 cell（排队不亮）；只读，不改按钮。 */
  cellExecuting(cell: CellRef): boolean {
    const el = this.cellEl(cell)
    return el !== null && el.classList.contains('running')
  }

  /** Colab 没有可读的内核状态指示器（连接条只分已连接/未连接）⇒ unknown。 */
  kernelStatus(): string {
    return 'unknown'
  }

  /** 写回 cell：Monaco model 整段替换（内容已由调用方按最小差异算好，不丢别的键）。 */
  async replaceCellSource(cell: CellRef, source: string): Promise<CmdResult> {
    const before = this.sourceText(cell)
    if (before === '') return { ok: false, reason: `cell 没有可读的编辑器文本：${cell.id}` }
    return replaceMonacoSource(pageMonaco(this.doc.defaultView), before, source)
  }

  protected findConfigLine(
    markers: string[],
  ): { cell: CellRef; line: HTMLElement; marker: string; lineNo: number } | null {
    const scan = (match: (text: string) => boolean) => {
      for (const cell of this.cells()) {
        if (cell.kind !== 'code') continue
        const el = this.cellEl(cell)
        if (!el) continue
        const lines = qa<HTMLElement>(el, COL_SEL.viewLine)
        for (let i = 0; i < lines.length; i++) {
          if (match(textOf(lines[i]!))) return { cell, line: lines[i]!, lineNo: i + 1 }
        }
      }
      return null
    }
    // ① 内置启发式：某行以 CFG 开头且含 `{`（覆盖 `CFG = {` / `CFG={` / 多空格）
    const guess = scan((text) => /^\s*CFG\b.*\{/.test(text))
    if (guess) return { ...guess, marker: 'CFG 行' }
    // ② 配置的字面标记按顺序
    for (const marker of markers) {
      const hit = scan((text) => text.includes(marker))
      if (hit) return { ...hit, marker }
    }
    return null
  }

  /** 面板「CFG」：滚到并聚焦配置行（不复制）。找不到必须带原因失败。 */
  async focusConfig(markers: string[]): Promise<CmdResult> {
    const wanted = markers.filter((m) => typeof m === 'string' && m.trim().length > 0)
    if (wanted.length === 0) return { ok: false, reason: 'configMarkers 为空（没有可定位的标记）' }
    let hit = this.findConfigLine(wanted)
    if (!hit) {
      this.scroll('top')
      for (let i = 0; i < 10 && !hit; i++) {
        await this.hooks.nextFrame()
        hit = this.findConfigLine(wanted)
      }
    }
    if (!hit) return { ok: false, reason: `找不到 CFG 行（标记：${wanted.join(' / ')}）` }
    return this.focusLine(hit.cell, hit.line, hit.marker, hit.lineNo)
  }

  /** 展开（折叠态下这行被裁掉）+ 滚进视口中央并聚焦编辑器 —— **不派发指针事件**。 */
  protected focusLine(cell: CellRef, line: HTMLElement, marker: string, lineNo: number): CmdResult {
    const el = this.cellEl(cell)
    if (el) {
      const all = this.list()?.getAttribute(FOLD_ATTR) === 'all'
      const own = el.getAttribute(FOLD_ATTR)
      if (own === 'on' || (all && own !== 'off')) el.setAttribute(FOLD_ATTR, 'off')
    }
    // 不派发 mousedown/up/click：Monaco 会把合成 mousedown 当成选区起点，之后鼠标一动
    // 就把 CFG 内容选上（选中是多余的副作用，用户明确要求去掉）。
    ;(line.closest('.editor') as HTMLElement | null)?.focus()
    if (typeof line.scrollIntoView === 'function') line.scrollIntoView({ block: 'center' })
    const where = lineNo > 0 ? `第 ${cell.index} 段第 ${lineNo} 行` : `第 ${cell.index} 段`
    // `# @title` 这类弱标记必须自曝（plan §3.6 / S10）
    const label = marker.startsWith('#') ? `按 ${marker} 命中，可能不是 CFG cell` : marker
    return { ok: true, detail: `${where} · ${label}` }
  }

  /** 当前聚焦的 cell（`.focused`）。 */
  activeCell(): CellRef | null {
    const el = deepQuery(this.root(), `${COL_SEL.cell}.focused`) as HTMLElement | null
    if (!el) return null
    return this.cells().find((c) => el.id !== '' && c.id === el.id) ?? null
  }

  /** Colab 不做 cell 虚拟化，但保留步进兜底：目标不在 DOM 就滚容器再看（无布局 ⇒ 直接 null）。 */
  async ensureRendered(index: number): Promise<CellRef | null> {
    const found = this.cells().find((c) => c.index === index)
    if (found) return found
    const scroller = this.scrollTargets()[0]
    if (!scroller) return null
    const viewport = scroller.clientHeight
    if (!viewport || viewport <= 0) return null
    for (let step = 0; step < this.hooks.maxScanSteps; step++) {
      scroller.scrollTop += Math.floor(viewport * 0.8)
      this.fireScroll(scroller)
      await this.hooks.nextFrame()
      const hit = this.cells().find((c) => c.index === index)
      if (hit) return hit
      if (scroller.scrollTop + viewport >= scroller.scrollHeight) break
    }
    return null
  }

  /** 命令只作用于聚焦 cell ⇒ 先点 cell 主体，等 `.focused` 落到目标。 */
  async select(cell: CellRef): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    if (el.classList.contains('focused')) return { ok: true, detail: 'already-active' }
    const target = q<HTMLElement>(el, '.cell-contents') ?? el
    clickAt(this.doc, target)
    for (let waited = 0; waited <= this.hooks.selectTimeoutMs; waited += 25) {
      if (el.classList.contains('focused')) return { ok: true, detail: 'selected' }
      await this.hooks.wait(25)
    }
    return { ok: false, reason: '点击后 cell 未获得 focused（选中失败，命令作用不到目标）' }
  }

  async runCell(cell: CellRef): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    // 运行中的 cell 再点 = 中断执行（按钮 tooltip 实测就是 Interrupt），绝不误触
    if (el.classList.contains('running')) return { ok: true, detail: 'already-running' }
    const sel = await this.select(cell)
    if (!sel.ok) return sel
    const btn = deepQuery(el, '#run-button') as HTMLElement | null
    if (!btn) return { ok: false, reason: '找不到该 cell 的运行按钮（colab-run-button 影子根）' }
    const before = this.outputText(cell)
    clickDeep(btn)
    await this.hooks.wait(120)
    if (el.classList.contains('running')) return { ok: true, detail: 'running' }
    if (this.outputText(cell) !== before) return { ok: true, detail: 'running' }
    return { ok: true, detail: 'queued?' } // 运行有可见效果，不以 DOM 断言当开关
  }

  async clearCellOutput(cell: CellRef): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    const trigger = deepQuery(
      el,
      '[data-aria-label="Code cell output actions"], [aria-label="Code cell output actions"]',
    ) as HTMLElement | null
    if (!trigger) return { ok: false, reason: '找不到该 cell 的「输出操作」菜单按钮' }
    const empty = (): boolean => this.outputText(cell) === ''
    if (empty()) return { ok: true, detail: 'already-empty' }
    // 菜单项文案没在存档里出现过 ⇒ 只按 /clear/i 找，命中后必须看到输出真的空了才算数
    const matchClear = (item: Element): boolean =>
      /clear/i.test(item.getAttribute('command') ?? '') || /clear/i.test(item.textContent ?? '')
    return this.pickMenuItem(trigger, matchClear, empty, { cell: cell.id })
  }

  async toggleCell(cell: CellRef, part: 'input' | 'output'): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    if (part === 'output') {
      const btn = deepQuery(el, '#toggle-visibility-button') as HTMLElement | null
      if (!btn) return { ok: false, reason: '找不到「Show/hide output」按钮' }
      const before = btn.getAttribute('aria-pressed')
      clickDeep(btn)
      await this.hooks.wait(60)
      const after = btn.getAttribute('aria-pressed')
      const out = q<HTMLElement>(el, COL_SEL.output)
      const hiddenNow =
        out !== null &&
        (out.hasAttribute('hidden') ||
          out.getAttribute('aria-hidden') === 'true' ||
          /none/i.test(out.style.display))
      if ((before !== null && after !== null && before !== after) || hiddenNow) {
        return { ok: true, detail: 'output-visibility' }
      }
      return { ok: false, reason: '点了「Show/hide output」但输出可见性没变（无效果）' }
    }
    const btn = deepQuery(
      el,
      '[data-aria-label="Hide code"], [aria-label="Hide code"], [title="Hide code"]',
    ) as HTMLElement | null
    if (!btn) return { ok: false, reason: '找不到该 cell 的「Hide code」按钮' }
    const beforeLabel = btn.getAttribute('data-aria-label') ?? btn.getAttribute('aria-label') ?? ''
    clickDeep(btn)
    await this.hooks.wait(60)
    const input = q<HTMLElement>(el, '.inputarea')
    const hiddenNow =
      input !== null &&
      (input.hasAttribute('hidden') ||
        input.getAttribute('aria-hidden') === 'true' ||
        /none/i.test(input.style.display))
    const afterLabel = btn.getAttribute('data-aria-label') ?? btn.getAttribute('aria-label') ?? ''
    if (hiddenNow || (afterLabel && afterLabel !== beforeLabel))
      return { ok: true, detail: 'input-visibility' }
    return { ok: false, reason: '点了「Hide code」但输入区可见性没变（无效果）' }
  }

  // ── 折叠 ──

  protected ensureStyle(id: string, css: string): boolean {
    if (!this.doc.getElementById(id)) {
      const parent = this.doc.head ?? this.doc.documentElement
      if (!parent) return false
      const style = this.doc.createElement('style')
      style.id = id
      style.textContent = css
      parent.append(style)
    }
    return true
  }

  protected async pickMenuItem(
    trigger: HTMLElement,
    match: (item: Element) => boolean,
    check: (() => boolean) | null,
    why: { cell?: string } = {},
  ): Promise<CmdResult> {
    const root = trigger.getRootNode() as ParentNode
    const menu = this.menuFor(trigger, root)
    if (!menu) return { ok: false, reason: '菜单未挂载（找不到 md-menu）' }
    const items = qa<Element>(menu, 'md-menu-item, [role="menuitem"]')
    const item = items.find(match)
    if (!item) return { ok: false, reason: `菜单里没有目标项（${items.length} 项）` }
    const tryOnce = async (open: boolean): Promise<boolean> => {
      if (open) {
        clickDeep(trigger)
        await this.hooks.wait(60)
      }
      clickDeep(item)
      await this.hooks.wait(80)
      if (!check) return true
      return check()
    }
    if (await tryOnce(true)) {
      this.closeMenus(root)
      return { ok: true, detail: `menu${why.cell ? `:${why.cell}` : ''}` }
    }
    if (await tryOnce(false)) {
      this.closeMenus(root)
      return { ok: true, detail: 'menu-direct' }
    }
    this.closeMenus(root)
    return { ok: false, reason: '菜单项点了但后置条件不成立（无效果）' }
  }

  /** 菜单与触发器同处一个 shadow 根（`md-menu[anchor="<触发器 id>"]` 是实测属性）。 */
  protected menuFor(trigger: HTMLElement, root: ParentNode): Element | null {
    const id = trigger.id || trigger.getAttribute('id') || ''
    if (id) {
      const hit = q<Element>(root, `md-menu[anchor="${id}"], md-menu[aria-labelledby="${id}"]`)
      if (hit) return hit
    }
    return q<Element>(root, 'md-menu')
  }

  /** 收尾：Escape 关掉刚打开的菜单（免得挡住页面）。 */
  protected closeMenus(root: ParentNode): void {
    const Ctor = (this.doc.defaultView?.KeyboardEvent ?? KeyboardEvent) as typeof KeyboardEvent
    for (const menu of qa<Element>(root, 'md-menu')) {
      const holder = menu.getRootNode() as { host?: Element }
      const target = (holder.host as HTMLElement | undefined) ?? (menu as HTMLElement)
      target.dispatchEvent(new Ctor('keydown', { key: 'Escape', bubbles: true }))
    }
  }

  protected fireScroll(el: HTMLElement): void {
    const Ctor = (this.doc.defaultView?.Event ?? Event) as typeof Event
    el.dispatchEvent(new Ctor('scroll'))
  }

  /** 候选滚动容器：Colab 的 notebook 滚动在 `colab-scroller`（`#notebook-main`）上。 */
  protected scrollTargets(): HTMLElement[] {
    const out: HTMLElement[] = []
    const push = (el: Element | null | undefined): void => {
      if (el && !out.includes(el as HTMLElement)) out.push(el as HTMLElement)
    }
    push(deepQuery(this.doc, COL_SEL.scroller))
    push(deepQuery(this.doc, '.notebook-scrolling-horizontal'))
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
      const before = el.scrollTop
      el.scrollTop = want
      this.fireScroll(el)
      const label = el.id || el.classList[0] || el.tagName
      const atTarget = Math.abs(el.scrollTop - want) <= 1
      const overflowY = this.doc.defaultView?.getComputedStyle(el).overflowY
      const scrollable = overflowY === 'auto' || overflowY === 'scroll'
      if (atTarget && (before !== want || scrollable))
        return { ok: true, detail: `${to} → ${label}@${el.scrollTop}` }
      if (scrollable) return { ok: true, detail: `${to} → ${label}@pin` }
      tried.push(`${label}:${el.scrollTop}/${want}`)
    }
    const cells = qa<HTMLElement>(this.root(), COL_SEL.cell)
    const anchor = to === 'top' ? cells[0] : cells[cells.length - 1]
    if (anchor && typeof anchor.scrollIntoView === 'function') {
      anchor.scrollIntoView({ block: to === 'top' ? 'start' : 'end' })
      return { ok: true, detail: `${to} → cell scrollIntoView` }
    }
    return { ok: false, reason: `没有可滚动容器（${tried.join(' ') || '无候选'}）` }
  }

  scrollOuter(to: 'top' | 'bottom'): CmdResult {
    return this.scroll(to)
  }

  flash(cell: CellRef): void {
    const el = this.cellEl(cell)
    if (!el) return
    this.ensureStyle(FOLD_STYLE_ID, FOLD_STYLE)
    el.classList.add(HIT_CLASS)
    setTimeout(() => el.classList.remove(HIT_CLASS), 1500)
  }
}
