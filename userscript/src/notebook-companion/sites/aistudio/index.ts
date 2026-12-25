/** aistudio/index.ts — 百度 AI Studio 站点门面：AistudioAdapter + 会话/解析函数再导出。 */
import { normalizeNewlines } from '../../../utils'
import { pageMonaco, replaceMonacoSource } from '../hub-url'
import { KaggleFrameAdapter } from '../kaggle'
import type { CellRef, CmdResult, SiteId } from '../types'
import { CELL_PREFIX, lineText } from './selectors'
export { AistudioSessionAdapter, parseAistudioNotebookKey, parseAistudioSession } from './session'

/** 命名步骤：按 cell class 判类型（markdown / code / raw）。 */
export function aistudioCellKind(el: Element): CellRef['kind'] {
  return el.classList.contains('jp-MarkdownCell')
    ? 'markdown'
    : el.classList.contains('jp-CodeCell')
      ? 'code'
      : 'raw'
}

export class AistudioAdapter extends KaggleFrameAdapter {
  override readonly site: SiteId = 'aistudio'

  /** 不虚拟化：`.jp-Cell` 全在 DOM，id 取序号（页码稳定，命令/定时都按它定位）。 */
  override cells(): CellRef[] {
    // 基类的 cells() 负责装折叠按键/样式；这里覆盖了取数逻辑，得自己补上
    this.ensureFoldUi()
    const root = this.root()
    return [...root.querySelectorAll<HTMLElement>('.jp-Cell')].map((el, i) => {
      const kind = aistudioCellKind(el)
      return { id: `${CELL_PREFIX}${i}`, index: i, kind } satisfies CellRef
    })
  }

  protected override cellEl(cell: CellRef): HTMLElement | null {
    const els = [...this.root().querySelectorAll<HTMLElement>('.jp-Cell')]
    const m = /^cell-(\d+)$/.exec(cell.id)
    const index = m ? Number(m[1]) : cell.index
    return els[index] ?? null
  }

  override activeCell(): CellRef | null {
    const els = [...this.root().querySelectorAll<HTMLElement>('.jp-Cell')]
    const at = els.findIndex(
      (el) => el.classList.contains('jp-mod-active') || el.classList.contains('jp-mod-selected'),
    )
    if (at < 0) return null
    return this.cells()[at] ?? null
  }

  /** Monaco：一行一个 `.view-line`（NBSP 是可断行空格，还原成普通空格才对得上源码）。 */
  override sourceText(cell: CellRef): string {
    const el = this.cellEl(cell)
    if (!el) return ''
    const box = el.querySelector<HTMLElement>('.jp-InputArea-editor')
    if (!box) return ''
    const lines = [...box.querySelectorAll<HTMLElement>('.view-line')]
    if (lines.length === 0) return normalizeNewlines(lineText(box))
    return lines.map(lineText).join('\n')
  }

  /** 写回 cell：AI Studio 也是 Monaco（`.view-line`），走同一个 model 写入。 */
  override async replaceCellSource(cell: CellRef, source: string): Promise<CmdResult> {
    const before = this.sourceText(cell)
    if (before === '') return { ok: false, reason: `cell 没有可读的编辑器文本：${cell.id}` }
    return replaceMonacoSource(pageMonaco(this.doc.defaultView), before, source)
  }

  /**
   * 面板「CFG」：在 Monaco 的 `.view-line` 里找配置行，点一下把光标落上去再滚进视口。
   * 启发式优先（`CFG...{`），再按配置标记顺序；找不到必须带原因。
   */
  override async focusConfig(markers: string[]): Promise<CmdResult> {
    const wanted = markers.filter((m) => typeof m === 'string' && m.trim().length > 0)
    if (wanted.length === 0) return { ok: false, reason: 'configMarkers 为空（没有可定位的标记）' }

    const scan = (
      match: (text: string) => boolean,
    ): { cell: CellRef; line: HTMLElement; lineNo: number } | null => {
      for (const cell of this.cells()) {
        if (cell.kind !== 'code') continue
        const el = this.cellEl(cell)
        const lines = el
          ? [...el.querySelectorAll<HTMLElement>('.jp-InputArea-editor .view-line')]
          : []
        for (let i = 0; i < lines.length; i++) {
          if (match(lineText(lines[i]!))) return { cell, line: lines[i]!, lineNo: i + 1 }
        }
      }
      return null
    }

    let marker = 'CFG 行'
    let hit = scan((text) => /^\s*CFG\b.*\{/.test(text))
    if (!hit) {
      for (const m of wanted) {
        hit = scan((text) => text.includes(m))
        if (hit) {
          marker = m
          break
        }
      }
    }
    if (!hit) return { ok: false, reason: `找不到 CFG 行（标记：${wanted.join(' / ')}）` }

    const { cell, line, lineNo } = hit
    const el = this.cellEl(cell)
    if (el) {
      const all = this.notebook()?.getAttribute('data-bnc-fold') === 'all'
      const own = el.getAttribute('data-bnc-fold')
      if (own === 'on' || (all && own !== 'off')) el.setAttribute('data-bnc-fold', 'off')
    }
    // 只滚动 + 聚焦：**不派发指针事件** —— Monaco 会把合成 mousedown 当成选区起点，
    // 之后鼠标一动就把 CFG 内容选上（选中是多余的副作用，用户明确要求去掉）。
    const editor = line.closest('.jp-InputArea-editor') as HTMLElement | null
    editor?.focus?.()
    if (typeof line.scrollIntoView === 'function') line.scrollIntoView({ block: 'center' })
    const label = marker.startsWith('#') ? `按 ${marker} 命中，可能不是 CFG cell` : marker
    return { ok: true, detail: `第 ${cell.index} 段第 ${lineNo} 行 · ${label}` }
  }
}
