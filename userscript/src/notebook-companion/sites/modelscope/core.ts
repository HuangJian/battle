/** modelscope/core.ts — ModelscopeAdapter 核心（取 cell / 读写 / 选择 / 命令分发辅助）。
 *
 * 折叠/调度/滚动在 `base.ts`、最终门面在 `index.ts`；方法体原样搬运，判据顺序未改。
 */
import { normalizeNewlines } from '../../../utils'
import { pageMonaco, replaceMonacoSource } from '../hub-url'
import type { CellRef, CmdResult, SiteId } from '../types'
import { defaultNextFrame, defaultWait, lineText, pointerClick, q, qa } from './dom'
import { CELL_PREFIX, EXEC_CLASS, MS_OUTPUT_UNAVAILABLE, MS_SEL, STOP_ICON } from './selectors'

export interface ModelscopeHooks {
  wait?: (ms: number) => Promise<void>
  nextFrame?: () => Promise<void>
  maxScanSteps?: number
  selectTimeoutMs?: number
  runStartTimeoutMs?: number
}

/** 命名步骤：按行 class 判 cell 类型（code / markdown / raw）。 */
export function modelscopeCellKind(el: Element): CellRef['kind'] {
  return el.classList.contains('code-cell-row')
    ? 'code'
    : el.classList.contains('markdown-cell-row')
      ? 'markdown'
      : 'raw'
}

export abstract class ModelscopeCore {
  readonly site: SiteId = 'modelscope'
  readonly outputUnavailable = MS_OUTPUT_UNAVAILABLE
  protected readonly hooks: Required<ModelscopeHooks>
  protected foldAll = false
  /** 单 cell 折叠覆盖（按 list 序号；行会被回收，状态必须住在这里而不是 DOM 属性）。 */
  protected readonly foldOverrides = new Map<number, boolean>()
  protected foldUiReady = false
  protected foldObserver: {
    observe(node: Node, init: MutationObserverInit): void
    disconnect(): void
  } | null = null
  protected foldSyncQueued = false
  protected schedMarks: Array<{ id: string; label: string; uuid?: string; index?: number }> = []
  protected schedBanners: Array<{ id: string; label: string }> = []

  constructor(
    protected readonly doc: Document,
    hooks: ModelscopeHooks = {},
  ) {
    this.hooks = {
      wait: hooks.wait ?? defaultWait,
      nextFrame: hooks.nextFrame ?? defaultNextFrame,
      maxScanSteps: hooks.maxScanSteps ?? 400,
      selectTimeoutMs: hooks.selectTimeoutMs ?? 700,
      runStartTimeoutMs: hooks.runStartTimeoutMs ?? 2500,
    }
  }

  /** `.notebookOverlay` 由 VS Code 工作台在打开 ipynb 后挂上（晚于 document-start）。 */
  protected notebook(): Element | null {
    return q(this.doc, MS_SEL.notebook)
  }

  protected root(): ParentNode {
    return this.notebook() ?? this.doc
  }

  get ready(): boolean {
    return this.notebook() !== null && q(this.root(), '.cell-list-container') !== null
  }

  /** 虚拟化：只有视口内的行在 DOM；序号取 `data-index`（与 `#notebook.activeCellStatus` 同一口径）。 */
  cells(): CellRef[] {
    this.ensureFoldUi()
    return qa<HTMLElement>(this.root(), MS_SEL.cell)
      .map((el, i) => {
        const raw = el.getAttribute('data-index')
        const index = raw === null ? i : Number(raw)
        const kind = modelscopeCellKind(el)
        return {
          id: `${CELL_PREFIX}${index}`,
          index: Number.isFinite(index) ? index : i,
          kind,
        } satisfies CellRef
      })
      .sort((a, b) => a.index - b.index)
  }

  protected cellEl(cell: CellRef): HTMLElement | null {
    for (const el of qa<HTMLElement>(this.root(), MS_SEL.cell)) {
      if (Number(el.getAttribute('data-index') ?? -1) === cell.index) return el
    }
    return null
  }

  /**
   * 输出文本：**实测读不到**（输出在跨域 webview）。这里只读主文档里可能存在的
   * `.rendered-output`（某些轻量输出/未来版本会内联），读不到就是空串；
   * `outputUnavailable` 保证调用方不会把空串当「已保存」。
   */
  outputText(cell: CellRef): string {
    const el = this.cellEl(cell)
    if (!el) return ''
    const out = q<HTMLElement>(el, MS_SEL.output)
    if (!out) return ''
    const rendered = qa<HTMLElement>(out, MS_SEL.rendered)
    if (rendered.length > 0) {
      return normalizeNewlines(rendered.map((n) => n.textContent ?? '').join('\n'))
    }
    return ''
  }

  /** 源码 = Monaco 逐行 `.view-line`（NBSP 还原成空格；只渲染可视行 ⇒ 超长 cell 只能读到窗口）。 */
  sourceText(cell: CellRef): string {
    const el = this.cellEl(cell)
    if (!el) return ''
    const lines = qa<HTMLElement>(el, MS_SEL.viewLine)
    if (lines.length === 0) return ''
    return normalizeNewlines(lines.map(lineText).join('\n'))
  }

  /** 执行证据：行 aria-label / 状态栏/序号上的执行图标 / 运行按钮已变成「停止」。 */
  protected rowExecuting(el: HTMLElement): boolean {
    const label = (el.getAttribute('aria-label') ?? '').toLowerCase()
    if (/\bexecuting\b|\brunning\b/.test(label)) return true
    if (el.querySelector(`.${EXEC_CLASS}`)) return true
    return el.querySelector(`${MS_SEL.runButton} .${STOP_ICON}`) !== null
  }

  cellExecuting(cell: CellRef): boolean {
    const el = this.cellEl(cell)
    return el !== null && this.rowExecuting(el)
  }

  /**
   * 内核状态：魔搭工作台的执行指示器就是工具栏/单元格上的旋转图标（没有独立 status item），
   * 所以「有 cell 在执行 ⇒ busy，notebook 在 ⇒ idle」，认不出 ⇒ unknown。
   */
  kernelStatus(): string {
    if (this.notebook() === null) return 'unknown'
    const busy =
      qa<HTMLElement>(this.root(), '.code-cell-row').some((el) => this.rowExecuting(el)) ||
      q(this.root(), `${MS_SEL.toolbar} .${EXEC_CLASS}`) !== null
    return busy ? 'busy' : 'idle'
  }

  /** 写回 cell：工作台不一定把 monaco 挂到 window；拿不到 model ⇒ 带原因失败（绝不假装写了）。 */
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
        const lines = qa<HTMLElement>(el, MS_SEL.viewLine)
        for (let i = 0; i < lines.length; i++) {
          if (match(lineText(lines[i]!))) return { cell, line: lines[i]!, lineNo: i + 1 }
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

  /** 面板「CFG」：滚到并聚焦配置行（不复制）；找不到必须带原因失败。 */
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
    const { cell, line, marker, lineNo } = hit
    const own = this.foldOverrides.get(cell.index) ?? this.foldAll
    if (own) {
      this.foldOverrides.set(cell.index, false)
      this.syncFoldButtons()
    }
    // 不派发指针事件：Monaco 会把合成 mousedown 当选区起点，鼠标一动就把 CFG 选上。
    ;(line.closest('.monaco-editor') as HTMLElement | null)?.focus?.()
    if (typeof line.scrollIntoView === 'function') line.scrollIntoView({ block: 'center' })
    const where = lineNo > 0 ? `第 ${cell.index} 段第 ${lineNo} 行` : `第 ${cell.index} 段`
    // `# @title` 这类弱标记必须自曝（plan §3.6 / S10）
    const label = marker.startsWith('#') ? `按 ${marker} 命中，可能不是 CFG cell` : marker
    return { ok: true, detail: `${where} · ${label}` }
  }

  /** 当前选中的 cell：行上的 `selected`（存档实测）或 `aria-selected="true"`。 */
  activeCell(): CellRef | null {
    const el = q<HTMLElement>(
      this.root(),
      '.code-cell-row.selected, .code-cell-row[aria-selected="true"]',
    )
    if (!el) return null
    const index = Number(el.getAttribute('data-index') ?? NaN)
    if (!Number.isFinite(index)) return null
    return this.cells().find((c) => c.index === index) ?? null
  }

  /** 虚拟化：目标不在 DOM 就按 0.8 视口步进滚动（无布局 ⇒ 直接 null，不假装能滚）。 */
  async ensureRendered(index: number): Promise<CellRef | null> {
    const found = this.cells().find((c) => c.index === index)
    if (found) return found
    const scroller = q<HTMLElement>(this.root(), MS_SEL.scroller)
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

  /** 选中：点 cell 的编辑区（真发 mousedown/mouseup/click），等行上出现 selected。 */
  async select(cell: CellRef): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    if (el.classList.contains('selected') || el.getAttribute('aria-selected') === 'true') {
      return { ok: true, detail: 'already-active' }
    }
    const target =
      q<HTMLElement>(el, '.cell-editor-container') ??
      q<HTMLElement>(el, '.cell-inner-container') ??
      el
    pointerClick(target)
    const step = 25
    for (let waited = 0; waited <= this.hooks.selectTimeoutMs; waited += step) {
      if (el.classList.contains('selected') || el.getAttribute('aria-selected') === 'true') {
        return { ok: true, detail: 'selected' }
      }
      await this.hooks.wait(step)
    }
    return { ok: false, reason: '点击后 cell 未获得 selected（选中失败，命令作用不到目标）' }
  }

  /** cell 左侧运行按钮里的**主操作**（排除下拉箭头）。执行中它变成「停止」，绝不能点。 */
  protected runAction(el: HTMLElement): HTMLElement | null {
    const box = q<HTMLElement>(el, MS_SEL.runButton)
    if (!box) return null
    const actions = qa<HTMLElement>(box, 'a.action-label').filter(
      (a) =>
        !a.closest('.dropdown-action-container') &&
        !a.classList.contains('notebook-cell-run-toolbar'),
    )
    return actions[0] ?? null
  }

  async runCell(cell: CellRef): Promise<CmdResult> {
    const el = this.cellEl(cell)
    if (!el) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    // 执行中再点就是「停止」⇒ 直接认账，绝不误触
    if (this.rowExecuting(el)) return { ok: true, detail: 'already-running' }
    if (this.kernelStatus() === 'unknown') {
      return { ok: false, retry: true, reason: '工作台还没就绪（没有 notebookOverlay）' }
    }
    const btn = this.runAction(el)
    if (!btn)
      return { ok: false, reason: '找不到该 cell 的运行按钮（.run-button-container 主操作）' }
    btn.click()
    const step = 100
    const holdMs = 250
    for (let waited = 0; waited <= this.hooks.runStartTimeoutMs; waited += step) {
      if (this.rowExecuting(el)) {
        await this.hooks.wait(holdMs)
        if (this.rowExecuting(el)) return { ok: true, detail: 'running' }
        continue // 证据在沉淀窗里消失 ⇒ 当作没执行，继续等
      }
      await this.hooks.wait(step)
    }
    return {
      ok: false,
      retry: true,
      reason: '点击了运行，但 cell 没进入执行状态（命令可能空点）',
    }
  }

  /** 只清空这个 cell：实测只有工具栏的「清除所有输出」（清全部），单 cell 入口没样本 ⇒ fail closed。 */
  async clearCellOutput(cell: CellRef): Promise<CmdResult> {
    return {
      ok: false,
      reason: `魔搭没有实测过「只清空这个 cell」的入口（${cell.id}）；不猜菜单`,
    }
  }

  /** 折叠输入/输出：VS Code 的折叠开关没实测过 ⇒ fail closed（面板折叠走脚本自己的层）。 */
  async toggleCell(cell: CellRef, part: 'input' | 'output'): Promise<CmdResult> {
    return {
      ok: false,
      reason: `魔搭没有实测过「折叠这个 cell 的 ${part === 'input' ? '输入' : '输出'}」入口（${cell.id}）`,
    }
  }

  async setFoldedAll(collapsed: boolean): Promise<CmdResult> {
    if (!this.notebook()) return { ok: false, reason: '找不到 .notebookOverlay（笔记本未就绪）' }
    this.foldAll = collapsed
    this.foldOverrides.clear()
    this.ensureFoldUi()
    this.syncFoldButtons()
    return { ok: true, detail: collapsed ? 'folded:all' : 'unfolded:all' }
  }

  async setFolded(cell: CellRef, collapsed: boolean): Promise<CmdResult> {
    if (!this.cellEl(cell)) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    this.foldOverrides.set(cell.index, collapsed)
    this.ensureFoldUi()
    this.syncFoldButtons()
    return { ok: true, detail: collapsed ? 'folded' : 'unfolded' }
  }

  /** 工具栏实测按钮：按 aria-label 找（存档里就是这几个中文/英文文案）。 */
  protected toolbarAction(labels: string[]): HTMLElement | null {
    const bar = q<HTMLElement>(this.root(), MS_SEL.toolbar)
    if (!bar) return null
    for (const a of qa<HTMLElement>(bar, 'a.action-label[aria-label]')) {
      if (labels.includes(a.getAttribute('aria-label') ?? '')) return a
    }
    return null
  }

  protected outputContainers(): number {
    return qa<HTMLElement>(this.root(), `${MS_SEL.output} .output-inner-container`).length
  }

  async command(id: string, args: { cell?: CellRef } = {}): Promise<CmdResult> {
    if (args.cell) {
      const sel = await this.select(args.cell)
      if (!sel.ok) return sel
    }
    switch (id) {
      case 'notebook:interrupt-kernel': {
        const btn = this.toolbarAction(['中断'])
        if (!btn) return { ok: false, reason: '工具栏里找不到「中断」按钮' }
        btn.click()
        return { ok: true, detail: 'clicked:中断' }
      }
      case 'notebook:restart-kernel': {
        const btn = this.toolbarAction(['Restart Kernel'])
        if (!btn) return { ok: false, reason: '工具栏里找不到「Restart Kernel」按钮' }
        btn.click()
        return { ok: true, detail: 'clicked:Restart Kernel' }
      }
      case 'notebook:clear-all-cell-outputs': {
        const btn = this.toolbarAction(['清除所有输出'])
        if (!btn) return { ok: false, reason: '工具栏里找不到「清除所有输出」按钮' }
        const before = this.outputContainers()
        btn.click()
        for (let waited = 0; waited < 2000; waited += 100) {
          if (this.outputContainers() === 0) return { ok: true, detail: 'cleared:all' }
          await this.hooks.wait(100)
        }
        return {
          ok: false,
          reason: `点了「清除所有输出」但输出容器仍在（${before} → ${this.outputContainers()}，可能有确认框）`,
        }
      }
      case 'notebook:run-cell': {
        const cell = this.activeCell()
        if (!cell) return { ok: false, reason: '没有选中的 cell' }
        return this.runCell(cell)
      }
      case 'notebook:run-all-cells':
        return {
          ok: false,
          reason: '魔搭 Web IDE 的「运行全部单元格」入口没有实测样本（菜单未抓取）',
        }
      default:
        return { ok: false, reason: `modelscope 不支持命令 ${id}（未实测，不猜）` }
    }
  }
  protected abstract ensureFoldUi(): void
  protected abstract syncFoldButtons(): void
  protected abstract fireScroll(el: HTMLElement): void
  protected abstract scroll(to: 'top' | 'bottom'): CmdResult
}
