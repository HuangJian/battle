/** kaggle/core.ts — KaggleFrameAdapter 核心（取 cell / 读写 / 选择 / 命令分发辅助）。
 *
 * 折叠/调度/滚动在 `base.ts`、最终门面与 flash 在 `index.ts`；方法体原样搬运，判据顺序未改。
 */
import { normalizeNewlines } from '../../../utils'
import { deepQuery, deepQueryAll, MIME, SEL } from '../../selectors'
import { minimalEdit } from '../hub-url'
import type { CellRef, CmdResult, SiteId } from '../types'
import {
  clickElement,
  cmLines,
  defaultNextFrame,
  defaultVisible,
  defaultWait,
  lineTextNodes,
  q,
  qa,
} from './dom'
import { FOLD_ATTR, RUNNING_CLASSES } from './selectors'

export interface KaggleHooks {
  /** 默认：元素在布局里可见（happy-dom 无布局 ⇒ 用例注入）。 */
  isVisible?: (el: Element) => boolean
  wait?: (ms: number) => Promise<void>
  nextFrame?: () => Promise<void>
  /** ensureRendered 的步进上界（§3.6：400 步 + 取消）。 */
  maxScanSteps?: number
  /** select 轮询上界（ms）。 */
  selectTimeoutMs?: number
  /** 点运行后等「cell 真的开始执行」的上界（ms）；超过 ⇒ 可重试失败。 */
  runStartTimeoutMs?: number
  /** 写回源码：选中 Range 后插入文本（默认 `document.execCommand('insertText')`；测试注入）。 */
  insertText?: (target: HTMLElement, text: string) => boolean
}

/** 命名步骤：按 cell 的 class 判类型（markdown / code / raw）。 */
export function kaggleCellKind(el: Element): CellRef['kind'] {
  return el.classList.contains('jp-MarkdownCell')
    ? 'markdown'
    : el.classList.contains('jp-CodeCell')
      ? 'code'
      : 'raw'
}

export abstract class KaggleFrameCore {
  /** 子类（AI Studio 的 JupyterLab 分支）换站点名；默认 Kaggle。 */
  readonly site: SiteId = 'kaggle'
  protected notebookEl: Element | null = null
  protected readonly hooks: Required<
    Pick<
      KaggleHooks,
      | 'isVisible'
      | 'wait'
      | 'nextFrame'
      | 'maxScanSteps'
      | 'selectTimeoutMs'
      | 'runStartTimeoutMs'
      | 'insertText'
    >
  >
  protected unfoldObserver: {
    observe(node: Node, init: MutationObserverInit): void
    disconnect(): void
  } | null = null
  protected unfoldSyncQueued = false
  /** 折叠按键是否已常驻（首次取 cells 时装样式 + observer）。 */
  protected foldUiReady = false
  /** 已设「运行 cell」定时器的目标（帧内渲染；宿主经桥下发）。 */
  protected schedMarks: Array<{ id: string; label: string; uuid?: string; index?: number }> = []
  /** 非 cell 定时任务（运行全部/停会话/中断）：帧顶部悬浮徽标。 */
  protected schedBanners: Array<{ id: string; label: string }> = []

  constructor(
    protected readonly doc: Document,
    hooks: KaggleHooks = {},
  ) {
    this.hooks = {
      isVisible: hooks.isVisible ?? defaultVisible,
      wait: hooks.wait ?? defaultWait,
      nextFrame: hooks.nextFrame ?? defaultNextFrame,
      maxScanSteps: hooks.maxScanSteps ?? 400,
      selectTimeoutMs: hooks.selectTimeoutMs ?? 700,
      runStartTimeoutMs: hooks.runStartTimeoutMs ?? 2500,
      insertText:
        hooks.insertText ??
        ((target, text) => {
          target.focus()
          try {
            return this.doc.execCommand('insertText', false, text)
          } catch {
            return false
          }
        }),
    }
  }

  /** `.jp-Notebook` 可能晚于 attach 渲染，也可能在 open shadow root 里。 */
  protected notebook(): Element | null {
    if (this.notebookEl?.isConnected) return this.notebookEl
    this.notebookEl = deepQuery(this.doc, SEL.notebook)
    return this.notebookEl
  }

  protected root(): ParentNode {
    return this.notebook() ?? this.doc
  }

  get ready(): boolean {
    return this.notebook() !== null
  }

  cells(): CellRef[] {
    this.ensureFoldUi()
    return qa<HTMLElement>(this.root(), SEL.cell)
      .map((el, i) => {
        const rawIndex = el.getAttribute('data-windowed-list-index')
        const index = rawIndex === null ? i : Number(rawIndex)
        const kind = kaggleCellKind(el)
        return {
          id: el.getAttribute('data-uuid') ?? `index-${index}`,
          index: Number.isFinite(index) ? index : i,
          kind,
        } satisfies CellRef
      })
      .sort((a, b) => a.index - b.index)
  }

  protected cellEl(cell: CellRef): HTMLElement | null {
    for (const el of qa<HTMLElement>(this.root(), SEL.cell)) {
      const index = Number(el.getAttribute('data-windowed-list-index') ?? -1)
      if (el.getAttribute('data-uuid') === cell.id) return el
      if (el.getAttribute('data-uuid') === null && index === cell.index) return el
    }
    return null
  }

  /** stdout + stderr 按 DOM 顺序；mime 变化写中性标记（不含 error/warn 关键词）。 */
  outputText(cell: CellRef): string {
    const el = this.cellEl(cell)
    if (!el) return ''
    const area = q(el, SEL.outputArea)
    if (!area) return ''
    let out = ''
    let lastMime = ''
    for (const child of qa<HTMLElement>(area, SEL.outputChild)) {
      const node = q<HTMLElement>(child, '[data-mime-type]') ?? child
      const mime = node.getAttribute('data-mime-type') ?? ''
      if (mime === MIME.stderr && lastMime !== MIME.stderr) out += '# [stderr]\n'
      else if (mime === MIME.stdout && lastMime === MIME.stderr) out += '# [stdout]\n'
      lastMime = mime
      const pre = q<HTMLElement>(node, 'pre') ?? node
      out += pre.textContent ?? ''
    }
    return normalizeNewlines(out)
  }

  /**
   * 源码 = `.cm-line` 逐行还原换行。`textContent` 会把所有行拼成一整串（无 `\n`）：
   * 偏移就不再是 CM6 文档偏移，plan/minimalEdit/DOM Range 三者一旦读到不同快照，
   * 最小差异会从 0 开始，`insertText` 就把整段源码插到第一行注释里。
   */
  sourceText(cell: CellRef): string {
    const el = this.cellEl(cell)
    const content = el ? q<HTMLElement>(el, SEL.cmContent) : null
    if (!content) return ''
    const lines = cmLines(content)
    return lines.length > 0
      ? lines.map((l) => l.textContent ?? '').join('\n')
      : (content.textContent ?? '')
  }

  /**
   * 写回 cell 源码：只替换「旧文本 → 新文本」的最小差异区间（CFG 里的 hub_url 值），
   * 不整段重写（注释/缩进/其它键都保留）。写完回读校验——编辑器没接受就还原并带原因失败。
   */
  async replaceCellSource(cell: CellRef, source: string): Promise<CmdResult> {
    const el = this.cellEl(cell)
    const content = el ? q<HTMLElement>(el, SEL.cmContent) : null
    if (!content) return { ok: false, reason: `cell 没有可编辑的编辑器：${cell.id}` }
    const before = this.sourceText(cell)
    // 与 Colab/AI Studio 的「按源码逐字认 model」同口径：读不到源码就不写。
    if (!before) return { ok: false, reason: `cell 没有可读的编辑器文本：${cell.id}` }
    const edit = minimalEdit(before, source)
    if (!edit) return { ok: true, detail: 'unchanged' }
    // ★ 护栏：hub_url 同步只会改值（几十字符）。差异贴着 cell 首尾/跨越整段 =
    //   两次读到的不是同一份源码（虚拟化重渲染 / 用户同时在编辑）⇒ 拒绝写入，
    //   下一拍重来。别让 `insertText` 把整段源码插到第一行。
    if (
      edit.start === 0 ||
      edit.end >= before.length ||
      edit.end - edit.start > 1024 ||
      edit.text.length > 1024
    ) {
      return {
        ok: false,
        retry: true,
        reason: `源码快照不一致（差异 ${edit.start}..${edit.end}/${before.length}，拒绝整段写入）`,
      }
    }
    if (!this.applyDomEdit(content, edit.start, edit.end, edit.text)) {
      return { ok: false, retry: true, reason: '编辑器没接受写入（DOM 选区/execCommand 失败）' }
    }
    await this.hooks.nextFrame()
    if (this.sourceText(cell) === source) return { ok: true, detail: 'cm' }
    // 没落地：按「当前 → 原文」再改一次，别把半截内容留在用户 cell 里。
    const back = minimalEdit(this.sourceText(cell), before)
    if (back) this.applyDomEdit(content, back.start, back.end, back.text)
    return {
      ok: false,
      retry: true,
      reason:
        this.sourceText(cell) === before
          ? '编辑器未接受写入（内容已还原）'
          : '编辑器未接受写入，且回滚校验失败（请手动检查 CFG cell）',
    }
  }

  /**
   * 把「按 `.cm-line` 拼出的源码」里的字符区间映射回文本节点：行间那个 `\n` 是源码里的
   * 合成字符，DOM 里没有对应节点 ⇒ 逐行扣掉，不在跨行时用错误的 node/offset 套 Range。
   */
  protected applyDomEdit(content: HTMLElement, start: number, end: number, text: string): boolean {
    const lines = cmLines(content)
    const groups = (lines.length > 0 ? lines : [content]).map((line) =>
      lineTextNodes(this.doc, line),
    )
    const locate = (offset: number): { node: Text; offset: number } | null => {
      let seen = 0
      for (const nodes of groups) {
        const lineLen = nodes.reduce((n, node) => n + (node.textContent?.length ?? 0), 0)
        if (offset <= seen + lineLen) {
          let inner = offset - seen
          for (const node of nodes) {
            const len = node.textContent?.length ?? 0
            if (inner <= len) return { node, offset: inner }
            inner -= len
          }
          const last = nodes[nodes.length - 1]
          return last ? { node: last, offset: last.textContent?.length ?? 0 } : null
        }
        seen += lineLen + 1 // + 源码里合成的那个 `\n`
      }
      return null
    }
    const from = locate(start)
    if (!from) return false
    const to = end === start ? from : locate(end)
    if (!to) return false
    const range = this.doc.createRange()
    range.setStart(from.node, from.offset)
    range.setEnd(to.node, to.offset)
    const selection = this.doc.defaultView?.getSelection?.() ?? null
    if (!selection) return false
    content.focus()
    selection.removeAllRanges()
    selection.addRange(range)
    return this.hooks.insertText(content, text)
  }

  /** 在已渲染的 code cell 里按行找配置标记（启发式优先：CFG 开头且含 `{`）。 */
  protected findConfigLine(
    markers: string[],
  ): { cell: CellRef; line: HTMLElement; marker: string; lineNo: number } | null {
    const scan = (match: (text: string) => boolean) => {
      for (const cell of this.cells()) {
        if (cell.kind !== 'code') continue
        const el = this.cellEl(cell)
        const content = el ? q<HTMLElement>(el, SEL.cmContent) : null
        if (!content) continue
        const lines = qa<HTMLElement>(content, '.cm-line')
        if (lines.length === 0) {
          // CM 行虚拟化/别的编辑器：没有逐行元素时退到整块内容
          if (match(content.textContent ?? '')) return { cell, line: content, lineNo: 0 }
          continue
        }
        for (let i = 0; i < lines.length; i++) {
          if (match(lines[i]!.textContent ?? '')) return { cell, line: lines[i]!, lineNo: i + 1 }
        }
      }
      return null
    }
    // ① 内置启发式：某行以 CFG 开头且含 `{`（覆盖 `CFG = {` / `CFG={` / 多空格）
    const guess = scan((text) => /^\s*CFG\b.*\{/.test(text))
    if (guess) return { ...guess, marker: 'CFG 行' }
    // ② 配置的字面标记按顺序（默认 CFG = { → CFG={ → # @title）
    for (const marker of markers) {
      const hit = scan((text) => text.includes(marker))
      if (hit) return { ...hit, marker }
    }
    return null
  }

  /**
   * 面板「CFG」：滚到并聚焦配置行（不复制）。先找已渲染的 cell；找不到就回顶再扫 10 帧
   * （虚拟化下顶部的 cell 要下一帧才挂回 DOM），仍找不到必须带原因失败。
   */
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
      const all = this.notebook()?.getAttribute(FOLD_ATTR) === 'all'
      const own = el.getAttribute(FOLD_ATTR)
      if (own === 'on' || (all && own !== 'off')) {
        el.setAttribute(FOLD_ATTR, 'off')
        this.syncFoldButtons()
      }
    }
    // 不派发 mousedown/up/click：CM6 会把合成的 mousedown 当成选区起点，之后鼠标一动
    // 就把 CFG 内容选上（选中是多余的副作用，用户明确要求去掉）。只滚动 + 聚焦。
    const content = line.closest(SEL.cmContent) as HTMLElement | null
    content?.focus()
    if (typeof line.scrollIntoView === 'function') line.scrollIntoView({ block: 'center' })
    const where = lineNo > 0 ? `第 ${cell.index} 段第 ${lineNo} 行` : `第 ${cell.index} 段`
    // `# @title` 这类弱标记必须自曝（plan §3.6 / S10）
    const label = marker.startsWith('#') ? `按 ${marker} 命中，可能不是 CFG cell` : marker
    return { ok: true, detail: `${where} · ${label}` }
  }

  /** 事件构造器取自文档窗口（跨 realm 用全局 `Event` 会 TypeError）。 */
  protected fireScroll(el: HTMLElement): void {
    const Ctor = (this.doc.defaultView?.Event ?? Event) as typeof Event
    el.dispatchEvent(new Ctor('scroll'))
  }

  /** 当前 Jupyter 选中/激活的 cell；面板的「折叠当前」用它。 */
  activeCell(): CellRef | null {
    const el = q<HTMLElement>(this.root(), '.jp-Cell.jp-mod-active, .jp-Cell.jp-mod-selected')
    if (!el) return null
    const id = el.getAttribute('data-uuid')
    return this.cells().find((c) => (id ? c.id === id : false)) ?? null
  }

  /** 虚拟化：目标不在 DOM ⇒ 按 0.8 视口步进滚动（每步等两帧；400 步上界）。 */
  async ensureRendered(index: number): Promise<CellRef | null> {
    const found = this.cells().find((c) => c.index === index)
    if (found) return found
    const scroller = q<HTMLElement>(this.root(), SEL.scrollOuter)
    if (!scroller) return null
    const viewport = scroller.clientHeight
    if (!viewport || viewport <= 0) return null // 无布局（happy-dom）⇒ 不假装能滚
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

  /** 命令只作用于 active cell ⇒ 先点 `.jp-InputArea`，等 `jp-mod-selected` 落到目标。 */
  async select(cell: CellRef): Promise<CmdResult> {
    const el = this.cellEl(cell)
    const input = el ? q<HTMLElement>(el, SEL.inputArea) : null
    if (!el || !input) return { ok: false, reason: `cell 未渲染：${cell.id}` }
    if (el.classList.contains('jp-mod-selected') || el.classList.contains('jp-mod-active')) {
      return { ok: true, detail: 'already-active' }
    }
    input.click()
    const step = 25
    for (let waited = 0; waited <= this.hooks.selectTimeoutMs; waited += step) {
      if (el.classList.contains('jp-mod-selected') || el.classList.contains('jp-mod-active')) {
        return { ok: true, detail: 'selected' }
      }
      await this.hooks.wait(step)
    }
    return { ok: false, reason: '点击后未出现 jp-mod-selected（选中失败，命令作用不到目标）' }
  }

  protected clickCommand(id: string): 'visible' | 'hidden' | null {
    const els = deepQueryAll(this.doc, SEL.command(id)) as HTMLElement[]
    if (els.length === 0) return null
    const visible = els.find((el) => this.hooks.isVisible(el))
    clickElement(visible ?? els[0]!)
    return visible ? 'visible' : 'hidden'
  }

  /** 命令阶梯：可见元素 → 任意隐藏元素 → 命令面板 → 失败（绝不静默）。 */
  async command(id: string, args: { cell?: CellRef } = {}): Promise<CmdResult> {
    if (args.cell) {
      const sel = await this.select(args.cell)
      if (!sel.ok) return sel
    }
    const first = this.clickCommand(id)
    if (first) return { ok: true, detail: `clicked:${first}` }
    const palette = deepQuery(this.doc, '[aria-label="Open command palette"]') as HTMLElement | null
    if (palette) {
      palette.click()
      await this.hooks.wait(50)
      const retry = this.clickCommand(id)
      if (retry) return { ok: true, detail: `palette:${retry}` }
    }
    return { ok: false, reason: `command ${id} 不在 DOM（工具栏/命令面板都没有）` }
  }

  protected outputChildren(cell: CellRef): number {
    const el = this.cellEl(cell)
    return el ? qa(el, `${SEL.outputArea} ${SEL.outputChild}`).length : 0
  }

  protected async commandChecked(
    id: string,
    cell: CellRef,
    check: () => boolean,
  ): Promise<CmdResult> {
    const r = await this.command(id, { cell })
    if (!r.ok) return r
    for (let waited = 0; waited < 2000; waited += 100) {
      if (check()) return { ok: true, detail: `${id}:postcondition` }
      await this.hooks.wait(100)
    }
    return { ok: false, reason: `${id} 点击了但后置条件不成立（无效果）` }
  }

  protected promptText(cell: CellRef): string {
    const el = this.cellEl(cell)
    const prompt = el ? q<HTMLElement>(el, SEL.inputPrompt) : null
    return (prompt?.textContent ?? '').replace(/\s+/g, '')
  }

  /** 执行/排队证据：`[*]` 提示符或执行类。注意「点了命令」本身不算证据。 */
  protected isExecuting(cell: CellRef): boolean {
    const el = this.cellEl(cell)
    if (!el) return false
    if (RUNNING_CLASSES.some((c) => el.classList.contains(c))) return true
    return this.promptText(cell).includes('*')
  }

  /** 只读执行态（离线训练监控用）：不点命令、不改 DOM。 */
  cellExecuting(cell: CellRef): boolean {
    return this.isExecuting(cell)
  }

  /** 内核状态；指示器缺失 ⇒ unknown（照常点 + 验证，不因认不出就停摆）。 */
  kernelStatus(): string {
    const ind = deepQuery(this.doc, SEL.kernelStatus)
    return (ind?.getAttribute('data-status') ?? '').toLowerCase() || 'unknown'
  }
  /** 子类 base.ts 提供：首次取 cells 时装折叠按键/observer。 */
  protected abstract ensureFoldUi(): void
  /** 子类 base.ts 提供：按当前折叠态同步按钮文案。 */
  protected abstract syncFoldButtons(): void
  /** 子类 base.ts 提供：滚动到顶/底。 */
  abstract scroll(to: 'top' | 'bottom'): CmdResult
}
