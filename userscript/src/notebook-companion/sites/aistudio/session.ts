/** aistudio/session.ts — 会话/notebook 身份解析 + AistudioSessionAdapter（原样搬运）。 */
import type { CmdResult, SessionAdapter } from '../types'

export function parseAistudioNotebookKey(href: string): string {
  try {
    const parts = new URL(href).pathname.split('/').filter(Boolean)
    const ui = parts.indexOf('user')
    if (ui < 0 || parts.length < ui + 4) return ''
    const pid = parts[ui + 2] ?? ''
    if (!/^\d+$/.test(pid)) return ''
    // 只认 notebook 页：/user/<uid>/<pid>/lab/…（外层 /vscode/ 工作台不是 notebook）
    if (parts[ui + 3] !== 'lab') return ''
    // /user/<uid>/<pid>/lab/tree/<nb>：ui+3 = lab，ui+4 = tree，ui+5 起是 notebook 路径
    const name = decodeURIComponent(parts.slice(ui + 5).join('/'))
    return `aistudio/${pid}${name ? `/${name}` : ''}`
  } catch {
    return ''
  }
}

/** 日志键（`[a-z0-9._-]{1,64}`）：拿不到工程 id ⇒ `aistudio-unknown`。 */
export function parseAistudioSession(href: string): string {
  const key = parseAistudioNotebookKey(href)
  if (!key) return 'aistudio-unknown'
  const safe = key
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
  return safe || 'aistudio-unknown'
}

export type AistudioSessionState = 'running' | 'idle' | 'stopped' | 'unknown'

/** 命名步骤：执行指示器 + 内核条数 → 会话状态（判据顺序与原实现一致）。 */
export function aistudioSessionStateFrom(
  status: string,
  kernelCount: number | null,
): AistudioSessionState {
  const s = status.toLowerCase()
  if (s === 'busy' || s === 'running') return 'running'
  if (kernelCount === 0) return 'stopped'
  if (s === 'idle') return 'idle'
  return 'unknown'
}

export class AistudioSessionAdapter implements SessionAdapter {
  readonly site = 'aistudio' as const

  constructor(
    private readonly doc: Document,
    private readonly href: string,
    /** 关内核后等 Running Sessions 清空的上限（测试注入小值）。 */
    private readonly stopTimeoutMs = 8000,
  ) {}

  sessionId(): string {
    return parseAistudioSession(this.href)
  }

  /** 状态告警口径：默认同 `sessionState`。 */
  markState(): 'running' | 'idle' | 'stopped' | 'unknown' {
    return this.sessionState()
  }

  /**
   * 工具栏的执行指示器：`data-status="busy" | "idle"`；认不出的状态一律 unknown（不猜）。
   * 「内核段在、但一个内核都没有」⇒ stopped（AI Studio 停会话 = 关内核，见 stopSession）。
   */
  sessionState(): 'running' | 'idle' | 'stopped' | 'unknown' {
    const ind = this.doc.querySelector('.jp-Notebook-ExecutionIndicator')
    const status = ind?.getAttribute('data-status') ?? ''
    const section = this.kernelSection()
    return aistudioSessionStateFrom(status, section ? this.kernelItems(section).length : null)
  }

  /** Running Sessions 侧栏的「内核」段（存档实测：`h2` 文案是「内核」）。 */
  private kernelSection(): Element | null {
    for (const section of this.doc.querySelectorAll('.jp-RunningSessions-section')) {
      if (/内核|kernels/i.test(section.querySelector('h2')?.textContent ?? '')) return section
    }
    return null
  }

  private kernelItems(section: Element): HTMLElement[] {
    return [...section.querySelectorAll<HTMLElement>('li.jp-RunningSessions-item')]
  }

  /**
   * 停会话 = **关内核**：AI Studio 的机器随内核释放（省配额）。
   *
   * 入口在 Running Sessions 侧栏的「内核」段（存档实测：每行 `button.jp-RunningSessions-itemShutdown`，
   * title「关闭」）。点完之后**必须看到内核条目全部消失**才算成功；还在就带原因失败（可能有确认框挡住）。
   * 侧栏没渲染出来 ⇒ fail closed（不点「看起来像」的东西）。
   */
  async stopSession(): Promise<CmdResult> {
    const section = this.kernelSection()
    if (!section) {
      return {
        ok: false,
        reason: '找不到 Running Sessions 的「内核」段（先打开该侧栏，或 AI Studio 结构变了）',
      }
    }
    const items = this.kernelItems(section)
    if (items.length === 0) return { ok: true, detail: 'already-stopped' }
    for (const item of items) {
      const btn = item.querySelector<HTMLElement>('button.jp-RunningSessions-itemShutdown')
      if (!btn) return { ok: false, reason: '内核条目里找不到「关闭」按钮（AI Studio 结构变了）' }
      btn.click()
    }
    const deadline = Date.now() + this.stopTimeoutMs
    while (Date.now() <= deadline) {
      if (this.kernelItems(section).length === 0) {
        return {
          ok: true,
          detail: `已关闭全部 ${items.length} 个内核（Running Sessions 已无内核）`,
        }
      }
      await this.sleep(100)
    }
    return {
      ok: false,
      reason: '点了内核「关闭」但内核仍在（可能有确认框挡住，或按钮没点中）',
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
