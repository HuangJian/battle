/**
 * favicon.ts — 标签页 favicon 上的状态图标（🔥 有 cell 在跑 / ⛔ 会话已停 / ⏰ 有定时任务）。
 *
 * 为什么是 favicon：训练页大多挂在后台标签里，限额关机、hub 叫停时要让**标签栏**先看见。
 * 标题那条路走不通——Kaggle 把标题写死成通用文案，每拍纠回既和页面打架、又把 notebook 名
 * 挤掉；favicon 是标签栏里另一个一直可见的位置，且完全不动页面自己的标题。
 *
 * emoji 用 canvas 画成 PNG data URL（SVG data URL 在 Firefox 上不当 favicon 用）。
 *
 * 为什么是「接管站点自己那条 `<link rel=icon>`」而不是追加第二条（2026-12-07 修正）：
 * Chromium 的选择不是「后声明的赢」——候选按 `sizes` 打**声明分**（无 sizes 与 `any` 都是
 * 1.0），稳定排序后按 DOM 顺序逐个下载，下载完再按**实际位图**与首选 16px 的接近度重新打分，
 * 只有更高分才替换（components/favicon/core/favicon_handler.cc）。站点自带的多尺寸 `.ico`
 * 里有 16×16 那一帧 ⇒ 实际分 1.0；它排在前面，追加的 64×64 PNG 连下载都轮不到。
 * 接管（改 href/type）后整页只剩我们的图，顺序与尺寸都无所谓。撤状态时按接管前记下的
 * 原值逐条还原；站点中途自己改写 href 的话，下一拍 `refresh()` 会重新接管。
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

/** 页面本来没有图标时，我们自己那条的标记（有站点图标就一条都不加）。 */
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

/** rel 里的 token 判断（`shortcut icon` / `ICON` 都算）：不走 CSS 属性选择器，免大小写坑。 */
function hasIconRel(link: HTMLLinkElement): boolean {
  const rel = link.getAttribute('rel') ?? ''
  return rel.toLowerCase().split(/\s+/).includes('icon')
}

/** 站点自己的图标 link（<head> 里；favicon 只能在 head 生效）。不含我们自己补的那条。 */
function pageIconLinks(doc: Document): HTMLLinkElement[] {
  try {
    const head = doc.head
    if (!head) return []
    return [...head.querySelectorAll<HTMLLinkElement>('link[rel]')].filter(
      (link) => hasIconRel(link) && !link.hasAttribute(LINK_ATTR),
    )
  } catch {
    return []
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

/** 记下被接管 link 的原值，撤状态时逐字段还原（原本没有的属性删掉）。 */
interface SavedAttrs {
  href: string | null
  type: string | null
}

function restoreAttr(link: HTMLLinkElement, name: 'href' | 'type', value: string | null): void {
  if (value === null) link.removeAttribute(name)
  else if (link.getAttribute(name) !== value) link.setAttribute(name, value)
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
  /** 套用当前状态并写 favicon（幂等：站点中途改写/新加图标时就是靠这一拍纠回）。 */
  refresh(): void
  /** 还原站点原图标（页面恢复原样）。 */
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
  /** 当前要上屏的图标；'' = 站点原 favicon。 */
  let shown = ''
  /** 当前图标的 data URL（同一 emoji 不重复画 canvas）。 */
  let shownUrl = ''
  /** 被我们改过 href/type 的站点 link → 接管前的原值。 */
  const adopted = new Map<HTMLLinkElement, SavedAttrs>()
  /** 页面原本没有图标时我们自己补的那条。 */
  let own: HTMLLinkElement | null = null

  /** 还原所有被接管的 link，并撤掉自己补的那条。 */
  const release = (): void => {
    for (const [link, saved] of adopted) {
      restoreAttr(link, 'href', saved.href)
      restoreAttr(link, 'type', saved.type)
    }
    adopted.clear()
    own?.remove()
    own = null
  }

  /** 把站点每条图标 link 的 href 换成我们的图：任何候选都是我们。 */
  const takeOver = (url: string): void => {
    for (const link of adopted.keys()) {
      if (!link.isConnected) adopted.delete(link) // 页面重建过 head：没什么可还原
    }
    const links = pageIconLinks(doc)
    if (links.length === 0) {
      if (!own?.isConnected) own = addLink(doc)
      if (own && own.getAttribute('href') !== url) own.setAttribute('href', url)
      return
    }
    // 站点后来自己加了图标：自己补的那条会让候选打架，撤掉，统一接管站点的
    own?.remove()
    own = null
    for (const link of links) {
      if (!adopted.has(link)) {
        adopted.set(link, { href: link.getAttribute('href'), type: link.getAttribute('type') })
      }
      if (link.getAttribute('href') !== url) link.setAttribute('href', url)
      // data URL 是 PNG：把 type 也换成 PNG，免得站点原来的 image/x-icon 提示误导浏览器
      if (link.getAttribute('type') !== 'image/png') link.setAttribute('type', 'image/png')
    }
  }

  const paint = (mark: string): void => {
    if (mark === '') {
      if (shown !== '' || adopted.size > 0 || own !== null) release()
      shown = ''
      shownUrl = ''
      return
    }
    const url = mark === shown && shownUrl !== '' ? shownUrl : render(doc, mark)
    if (url === '') {
      // 画不出图就撤干净，别把上一个图标钉在标签栏上（下一拍还会重试）
      if (shown !== '' || adopted.size > 0 || own !== null) release()
      shown = ''
      shownUrl = ''
      return
    }
    shown = mark
    shownUrl = url
    takeOver(url)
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
      release()
      shown = ''
      shownUrl = ''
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
