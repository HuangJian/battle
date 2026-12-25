/** kaggle/session.ts — 会话/notebook 身份、标题钉名 + KaggleSessionAdapter（原样搬运）。 */
import { createTitleNameSync, stripStatusPrefix } from '../../ui/title-name'
import type { CellRef, CmdResult, SessionAdapter } from '../types'
import { defaultWait, q, qa } from './dom'

// ────────────────────────── host / 会话 ──────────────────────────

/** 命名步骤：按 cell 的 class 判类型（markdown / code / raw）。 */
export function kaggleCellKind(el: Element): CellRef['kind'] {
  return el.classList.contains('jp-MarkdownCell')
    ? 'markdown'
    : el.classList.contains('jp-CodeCell')
      ? 'code'
      : 'raw'
}

/** `kaggle-<owner>-<slug>-<runId>`（无 runId ⇒ `-edit`）；非法字符归一成 `-`，截断 64。 */
export function parseKaggleSession(href: string): string {
  let raw = ''
  try {
    const url = new URL(href)
    const parts = url.pathname.split('/').filter(Boolean) // code/<owner>/<slug>/edit[/run/<id>]
    if (parts[0] === 'code' && parts.length >= 3) {
      const owner = parts[1]!
      const slug = parts[2]!
      const runAt = parts.indexOf('run')
      const runId = runAt >= 0 ? parts[runAt + 1] : 'edit'
      raw = `kaggle-${owner}-${slug}-${runId ?? 'edit'}`
    }
  } catch {
    /* 非 URL ⇒ 交给下面兜底 */
  }
  const safe = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
  return safe || 'kaggle-unknown-edit'
}

/**
 * 给会话名加**页面标签**：同一个 notebook 多开几个标签页时各写各的日志。
 *
 * 为什么需要：`session` 只由 owner/slug/runId 决定，两个 `/edit` 页签拿到同一个名字 ⇒
 * 两组 writer 抢同一份日志（协议 v2 会把后来的判成 writer-conflict 被动），两台 worker 的
 * 输出也搅成一条流、分不出哪份是哪台的。标签占尾部，base 让位（服务端 session 上限 64）。
 */
export function withPageTag(session: string, tag: string): string {
  const safe = tag
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 8)
  if (!safe) return session.slice(0, 64)
  return `${session.slice(0, 64 - safe.length - 1)}-${safe}`
}

/** `code/<owner>/<slug>/…` ⇒ `<owner>/<slug>`（跨 run 稳定）；不是 notebook 页 ⇒ ''。 */
export function parseKaggleNotebookKey(href: string): string {
  try {
    const parts = new URL(href).pathname.split('/').filter(Boolean)
    if (parts[0] === 'code' && parts.length >= 3) return `${parts[1]}/${parts[2]}`
  } catch {
    /* 非 URL ⇒ 交给调用方判空 */
  }
  return ''
}

/**
 * notebook 名 = URL 里的 slug（Kaggle 按 notebook 名生成，`rollout` ⇒ `/code/owner/rollout/`）；
 * 不是 notebook 页 ⇒ ''（调用方别动标题）。
 */
export function parseKaggleNotebookName(href: string): string {
  try {
    const parts = new URL(href).pathname.split('/').filter(Boolean)
    if (parts[0] === 'code' && parts.length >= 3) return decodeURIComponent(parts[2]!)
  } catch {
    /* 非 URL / 坏转义 ⇒ 交给调用方判空 */
  }
  return ''
}

/** Kaggle 首屏的 `<名> | Kaggle`；命中才算页面自己给了名字。 */
const KAGGLE_TITLE = /^(.+?)\s*\|\s*Kaggle$/

/** 这两种名字没有区分度（Kaggle 覆写标题时的固定文案）。 */
const GENERIC_TITLES = /^(kaggle( notebook editor)?)$/i

/**
 * 标签页标题取哪个名字：页面自己的 `<名> | Kaggle` 优先（带原始大小写与空格），
 * 拿不到（运行中被覆写成「Kaggle Notebook Editor」就是拿不到）⇒ 退回 URL slug。
 */
export function preferredNotebookTitle(currentTitle: string, href: string): string {
  const name = KAGGLE_TITLE.exec(currentTitle.trim())?.[1]?.trim() ?? ''
  if (name && !GENERIC_TITLES.test(name)) return name
  return parseKaggleNotebookName(href)
}

/**
 * 每拍调用一次：把 host 页的 `document.title` 钉成本 notebook 的名字。
 *
 * 为什么需要：Kaggle 把编辑页标题写死成「Kaggle Notebook Editor」，多开几个 notebook
 * 页签时标签栏上分不出哪个是哪个。名字按当前 URL 记忆——页面自己给过名字就一直用它，
 * 免得每拍在「页面给的名字 / slug」之间来回跳；SPA 换到别的 notebook（URL 变）才重新解析。
 * 非 notebook 页（解析不出名字）⇒ 不动标题。状态图标（🔥 / ⛔ / ⏰）走 favicon，不进标题。
 */
export function createTabTitleSync(doc: { title: string }, getHref: () => string): () => string {
  return createTitleNameSync(doc, getHref, {
    resolve: (title, href) => preferredNotebookTitle(stripStatusPrefix(title), href),
  })
}

export type KaggleSessionState = 'running' | 'idle' | 'stopped' | 'unknown'

/** 命名步骤：页面文案 → 会话状态（判据顺序与原实现一致）。 */
export function kaggleSessionStateFromText(text: string): KaggleSessionState {
  if (/\bStopped\b|\bStarting\b/i.test(text)) return 'stopped'
  if (/Stop session/i.test(text) && /Running\b/i.test(text)) return 'running'
  if (/Stop session/i.test(text) && /Draft Session/i.test(text)) return 'idle'
  if (/Stop session/i.test(text)) return 'running'
  return 'unknown'
}

/** 命名步骤：告警口径（`Starting` 是正在起会话，不是中止）。 */
export function kaggleMarkStateFromText(text: string): KaggleSessionState {
  if (/\bStopped\b/i.test(text)) return 'stopped'
  if (/\bStarting\b/i.test(text)) return 'running'
  return kaggleSessionStateFromText(text)
}

export class KaggleSessionAdapter implements SessionAdapter {
  readonly site = 'kaggle' as const
  private readonly wait: (ms: number) => Promise<void>

  constructor(
    private readonly doc: Document,
    private readonly href: string,
    hooks: { wait?: (ms: number) => Promise<void> } = {},
  ) {
    this.wait = hooks.wait ?? defaultWait
  }

  sessionId(): string {
    return parseKaggleSession(this.href)
  }

  private statusText(): string {
    return this.doc.body?.textContent ?? ''
  }

  sessionState(): 'running' | 'idle' | 'stopped' | 'unknown' {
    return kaggleSessionStateFromText(this.statusText())
  }

  /** 状态告警口径：`Starting` 是正在起会话，不是中止（favicon 不能一直挂着 ⛔）。 */
  markState(): 'running' | 'idle' | 'stopped' | 'unknown' {
    return kaggleMarkStateFromText(this.statusText())
  }

  async stopSession(): Promise<CmdResult> {
    const button = q<HTMLElement>(this.doc, '[aria-label="Stop session"]')
    if (!button) return { ok: false, reason: '找不到 Stop session 按钮（外层页结构变了）' }
    button.click()
    await this.wait(300)
    const dialog = q<HTMLElement>(this.doc, '[role="dialog"]')
    if (dialog) {
      const confirm = qa<HTMLElement>(dialog, 'button').find(
        (b) =>
          /stop|shut down|confirm|ok|确定|停止/i.test(b.textContent ?? '') &&
          !/cancel|取消/i.test(b.textContent ?? ''),
      )
      if (confirm) confirm.click()
      else return { ok: false, reason: '出现确认框但找不到确认按钮（未假装成功）' }
    }
    for (let waited = 0; waited < 15_000; waited += 500) {
      if (this.sessionState() === 'stopped') return { ok: true, detail: 'stopped' }
      await this.wait(500)
    }
    return { ok: false, reason: '已点击 Stop session，但会话状态 15s 内未变 Stopped/Starting' }
  }
}
