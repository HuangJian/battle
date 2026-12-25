/** colab/dom.ts — DOM / shadow / 事件注入助手（原样搬运）。 */
export const defaultWait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
export const defaultNextFrame = (): Promise<void> =>
  new Promise((r) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => r()))
    } else setTimeout(r, 16)
  })

export function q<T extends Element>(root: ParentNode, sel: string): T | null {
  return root.querySelector<T>(sel)
}

export function qa<T extends Element>(root: ParentNode, sel: string): T[] {
  return [...root.querySelectorAll<T>(sel)]
}

/** Monaco 一行的文本：`&nbsp;` 是可断行空格，还原成普通空格才对得上源码。 */
export function textOf(el: Element): string {
  return (el.textContent ?? '').replace(/\u00a0/g, ' ')
}

/**
 * 一路钻进 open shadow root 找最里层可点的东西（Colab 全是 `md-*` 组件：
 * `md-text-button → md-text-button 的 shadow → <button>`，宿主上的 `click()` 传不进去）。
 */
export function innermostClickable(el: Element): Element {
  let cur = el
  for (let i = 0; i < 8; i++) {
    const sr = (cur as HTMLElement).shadowRoot
    if (!sr) break
    const hit = sr.querySelector('button, [role="button"], [role="menuitem"], li')
    if (hit) {
      cur = hit
      continue
    }
    const host = qa(sr, '*').find((n) => (n as HTMLElement).shadowRoot)
    if (!host) break
    cur = host
  }
  return cur
}

/** click 是 composed 事件：点最里层，宿主与祖先上的监听都能收到。 */
export function clickDeep(el: Element): void {
  ;(innermostClickable(el) as HTMLElement).click()
}

/**
 * 元素是否被隐藏（顺着 open shadow root 的宿主链往上走）。只看属性 / 内联样式，
 * 不读布局 —— 无头环境里 `offsetParent` 永远为 null，拿它判可见性只会误伤。
 */
export function isHidden(el: Element | null): boolean {
  for (let node: Element | null = el; node;) {
    const style = (node as HTMLElement).style
    if ((node as HTMLElement).hidden) return true
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return true
    if (node.getAttribute('aria-hidden') === 'true') return true
    node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null
  }
  return false
}

/**
 * 只看「显示层面」的隐藏（hidden / 内联样式 / 计算样式）。**不吸收 `aria-hidden`**：
 * 弹框打开时 Colab 会把它背后的内容标成 aria-hidden，但确认键本身是可见的（用户看到的 Yes）。
 */
export function displayHidden(el: Element | null): boolean {
  for (let node: Element | null = el; node;) {
    if ((node as HTMLElement).hidden) return true
    const style = (node as HTMLElement).style
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return true
    const view = node.ownerDocument?.defaultView
    if (view && typeof view.getComputedStyle === 'function') {
      try {
        const cs = view.getComputedStyle(node as HTMLElement)
        if (cs.display === 'none' || cs.visibility === 'hidden') return true
      } catch {
        // 游离节点 / 无样式环境：忽略，交给属性判断
      }
    }
    const root = node.getRootNode() as ShadowRoot
    node = node.parentElement ?? ('host' in root ? (root.host as unknown as Element) : null)
  }
  return false
}

/**
 * Closure 菜单项：先 `mouseover`/`mousemove` 把它变成 active，再按下/抬起。
 * 只派发 mousedown/mouseup/click 时菜单认不到 activeItem ⇒ 动作不触发，菜单也一直开着。
 */
export function clickMenuEntry(doc: Document, el: Element): void {
  const Ctor = (doc.defaultView?.MouseEvent ?? MouseEvent) as typeof MouseEvent
  const at: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 0,
    clientX: 8,
    clientY: 8,
  }
  const target = innermostClickable(el) as HTMLElement
  for (const type of ['mouseover', 'mousemove', 'mousedown', 'mouseup', 'click'] as const)
    target.dispatchEvent(new Ctor(type, at))
}

/**
 * 真实按下序列（pointer + mouse + click）—— Material Web 的按钮只派发 click 不一定认；
 * 构造器取自文档窗口（跨 realm 用全局会 TypeError）。
 */
export function clickAt(
  doc: Document,
  el: HTMLElement,
  box?: { left: number; top: number; height: number },
): void {
  const view = doc.defaultView
  const Mouse = (view?.MouseEvent ?? MouseEvent) as typeof MouseEvent
  const Pointer = (view?.PointerEvent ?? view?.MouseEvent ?? MouseEvent) as typeof MouseEvent
  const at: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    // 必须 composed：真实按钮在 md-text-button 的影子根里，事件不穿影子边界就到不了宿主/弹框
    composed: true,
    button: 0,
    clientX: box ? box.left + 4 : 0,
    clientY: box ? box.top + Math.max(1, box.height / 2) : 0,
  }
  el.dispatchEvent(new Pointer('pointerdown', at))
  el.dispatchEvent(new Mouse('mousedown', at))
  el.dispatchEvent(new Pointer('pointerup', at))
  el.dispatchEvent(new Mouse('mouseup', at))
  el.dispatchEvent(new Mouse('click', at))
}

// ────────────────────────── 折叠 / 徽标（脚本私有属性 + 注入样式） ──────────────────────────
