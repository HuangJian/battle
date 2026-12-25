/** modelscope/session.ts — 会话/notebook 身份 + ModelscopeSessionAdapter（原样搬运）。 */
import type { CmdResult, SessionAdapter } from '../types'
import { q } from './dom'
import { EXEC_CLASS, MS_SEL, STOP_ICON } from './selectors'

export function modelscopeNotebookName(doc: unknown): string {
  const d = doc as Document | null | undefined
  if (!d || typeof d.querySelector !== 'function') return ''
  try {
    const tab = q<HTMLElement>(d, `${MS_SEL.tab}.active`) ?? q<HTMLElement>(d, MS_SEL.tab)
    const name = (tab?.getAttribute('data-resource-name') ?? '').trim()
    if (name) return name
    const aria =
      tab?.querySelector('.monaco-icon-label[aria-label]')?.getAttribute('aria-label') ?? ''
    const base = aria.split(/[\\/]/).filter(Boolean).pop() ?? ''
    if (base) return base
    const title = (d.title ?? '').split(' - ')[0]?.trim() ?? ''
    return /\.ipynb$/i.test(title) ? title : ''
  } catch {
    return ''
  }
}

/** 日志键（`[a-z0-9._-]{1,64}`）：魔搭的 notebook 身份不在 URL 里，只能从工作台标签读。 */
export function parseModelscopeSession(doc: unknown): string {
  const name = modelscopeNotebookName(doc)
  if (!name) return 'modelscope-unknown'
  const safe = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 56)
  return safe ? `modelscope-${safe}` : 'modelscope-unknown'
}

/** `/mnt/workspace/rollout.ipynb` 这种路径给定时任务看：`modelscope/rollout.ipynb`；没有 ⇒ ''。 */
export function parseModelscopeNotebookKey(doc: unknown): string {
  const name = modelscopeNotebookName(doc)
  return name ? `modelscope/${name}` : ''
}

export type ModelscopeSessionState = 'running' | 'idle' | 'stopped' | 'unknown'

/**
 * 命名步骤：只读执行态（有 code cell 在跑 ⇒ running；notebook 在 ⇒ idle；认不出 ⇒ unknown）。
 * 判据与选择器与原实现一致。
 */
export function modelscopeSessionStateFrom(doc: Document): ModelscopeSessionState {
  const overlay = doc.querySelector(MS_SEL.notebook)
  if (!overlay) return 'unknown'
  const busy = [...doc.querySelectorAll<HTMLElement>('.code-cell-row')].some(
    (el) =>
      /\bexecuting\b|\brunning\b/i.test(el.getAttribute('aria-label') ?? '') ||
      el.querySelector(`.${EXEC_CLASS}`) !== null ||
      el.querySelector(`${MS_SEL.runButton} .${STOP_ICON}`) !== null,
  )
  const toolbarBusy = doc.querySelector(`${MS_SEL.toolbar} .${EXEC_CLASS}`) !== null
  return busy || toolbarBusy ? 'running' : 'idle'
}

export class ModelscopeSessionAdapter implements SessionAdapter {
  readonly site = 'modelscope' as const

  /** 状态告警口径：默认同 `sessionState`。 */
  markState(): 'running' | 'idle' | 'stopped' | 'unknown' {
    return this.sessionState()
  }

  constructor(private readonly doc: Document) {}

  sessionId(): string {
    return parseModelscopeSession(this.doc)
  }

  /**
   * 只读执行态：有 code cell 在跑 ⇒ running；notebook 在 ⇒ idle；认不出 ⇒ unknown。
   * （魔搭没有可读的「实例运行中」指示器——那个在外层 React 外壳里。）
   */
  sessionState(): 'running' | 'idle' | 'stopped' | 'unknown' {
    return modelscopeSessionStateFrom(this.doc)
  }

  /**
   * 停会话 = 停实例，入口在外层 `/code/workspace` 的「实例运行中」下拉里（不在 notebook 帧内）。
   * fail closed：不点「看起来像」的东西。
   */
  async stopSession(): Promise<CmdResult> {
    return {
      ok: false,
      reason:
        '魔搭的实例停止在外层工作台（notebook-ide 帧里没有入口）；请在「实例运行中」下拉里停止，或只用「中断」',
    }
  }
}
