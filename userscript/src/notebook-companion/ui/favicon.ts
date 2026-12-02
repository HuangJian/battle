/**
 * favicon.ts — 标签页 favicon 上的状态图标（🔥 有 cell 在跑 / ⛔ 会话已停 / ⏰ 有定时任务）。
 *
 * 为什么是 favicon：训练页大多挂在后台标签里，限额关机、hub 叫停时要让**标签栏**先看见。
 * 标题那条路走不通——Kaggle 把标题写死成通用文案，每拍纠回既和页面打架、又把 notebook 名
 * 挤掉；favicon 是标签栏里另一个一直可见的位置，且完全不动页面自己的标题。
 *
 * emoji 用 canvas 画成 PNG data URL（SVG data URL 在 Firefox 上不当 favicon 用）；站点原有
 * `<link rel=icon>` 一律不碰，只追加/移除我们自己那一条 ⇒ 撤状态即还原。
 */

/** 有 code cell 正在执行（含排队）。 */
export const FAVICON_RUNNING = '🔥'
/** 会话已停（到达限额 / hub 叫停 / 空闲停 / 手动停）。 */
export const FAVICON_STOPPED = '⛔'
/** 本页有启用的定时任务（关掉 / 跑完立刻撤）。 */
export const FAVICON_SCHEDULED = '⏰'

export interface FaviconStatus {
  stopped: boolean
  running: boolean
  scheduled: boolean
}

export type SessionState = 'running' | 'idle' | 'stopped' | 'unknown'

/** favicon 只有一个位置 ⇒ 优先级定死：⛔ 最要紧（配额 / 叫停），其后 🔥，最后 ⏰。 */
export function faviconMark(status: FaviconStatus): string {
  if (status.stopped) return FAVICON_STOPPED
  if (status.running) return FAVICON_RUNNING
  if (status.scheduled) return FAVICON_SCHEDULED
  return ''
}

const LINK_ATTR = 'data-bnc-favicon'
const SIZE = 64

/** emoji → PNG data URL；画不出来（无 canvas）返回空串，调用方维持站点原 favicon。 */
function renderEmoji(doc: Document, emoji: string): string {
  try {
    const canvas = doc.createElement('canvas')
    canvas.width = SIZE
    canvas.height = SIZE
    const ctx = canvas.getContext('2d')
    if (!ctx) return ''
    ctx.clearRect(0, 0, SIZE, SIZE)
    ctx.font = `${Math.round(SIZE * 0.78)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(emoji, SIZE / 2, SIZE / 2 + SIZE * 0.04)
    return canvas.toDataURL('image/png')
  } catch {
    return ''
  }
}

function findLink(doc: Document): HTMLLinkElement | null {
  try {
    return doc.head?.querySelector<HTMLLinkElement>(`link[${LINK_ATTR}]`) ?? null
  } catch {
    return null
  }
}

function addLink(doc: Document): HTMLLinkElement | null {
  const head = doc.head
  if (!head) return null
  const link = doc.createElement('link')
  link.rel = 'shortcut icon'
  link.type = 'image/png'
  link.setAttribute(LINK_ATTR, '')
  head.append(link)
  return link
}

function dropLink(doc: Document): void {
  findLink(doc)?.remove()
}

export interface FaviconReporterOptions {
  /** emoji → data URL。生产缺省走 canvas；测试注入替身，判据不依赖真字体渲染。 */
  render?: (doc: Document, emoji: string) => string
}

export interface FaviconReporter {
  /** 明确知道会话停了（hub / 空闲 / 站点适配器确认）：立刻上 ⛔。 */
  markStopped(): void
  /** 最近一拍有没有 code cell 在执行。 */
  setRunning(running: boolean): void
  /** 本页有没有启用的定时任务（面板任务表变化时同步）。 */
  setScheduled(scheduled: boolean): void
  /** 会话状态读数：`stopped` 上图标；`running | idle` 撤掉（重新连上/开新会话）。 */
  observeSession(state: SessionState): void
  /** 套用当前状态并写 favicon。 */
  refresh(): void
  /** 拆掉我们加的 `<link>`（页面恢复原 favicon）。 */
  destroy(): void
  readonly stopped: boolean
  readonly running: boolean
  readonly scheduled: boolean
}

/**
 * 状态机 + 上屏。状态只住在这里（不散在 boot 的两个角色里）：
 *   · 显式停会话成功 ⇒ `stopped`，直到读到 `running/idle`（用户重连、开新会话）；
 *   · cell 执行态 / 定时任务每拍覆盖（🔥 / ⏰ 只是提示，不锁存）。
 */
export function createFaviconReporter(
  doc: Document,
  options: FaviconReporterOptions = {},
): FaviconReporter {
  const render = options.render ?? renderEmoji
  let stopped = false
  let running = false
  let scheduled = false
  /** 当前上屏的图标；'' = 站点原 favicon。 */
  let shown = ''

  const paint = (mark: string): void => {
    if (mark === shown) return
    shown = mark
    if (mark === '') {
      dropLink(doc)
      return
    }
    const url = render(doc, mark)
    if (url === '') {
      // 画不出图就撤干净，别把上一个图标钉在标签栏上
      dropLink(doc)
      return
    }
    const link = findLink(doc) ?? addLink(doc)
    if (link) link.href = url
  }

  const apply = (): void => paint(faviconMark({ stopped, running, scheduled }))

  return {
    markStopped() {
      if (stopped) return
      stopped = true
      apply()
    },
    setRunning(next) {
      if (next === running) return
      running = next
      apply()
    },
    setScheduled(next) {
      if (next === scheduled) return
      scheduled = next
      apply()
    },
    observeSession(state) {
      if (state === 'stopped') {
        if (!stopped) {
          stopped = true
          apply()
        }
        return
      }
      if ((state === 'running' || state === 'idle') && stopped) {
        stopped = false
        apply()
      }
    },
    refresh: apply,
    destroy() {
      shown = ''
      dropLink(doc)
    },
    get stopped() {
      return stopped
    },
    get running() {
      return running
    },
    get scheduled() {
      return scheduled
    },
  }
}
