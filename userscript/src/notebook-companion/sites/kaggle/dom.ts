/** kaggle/dom.ts — DOM / CodeMirror 行助手（原样搬运）。 */
export const defaultWait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
export const defaultNextFrame = (): Promise<void> =>
  new Promise((r) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => r()))
    } else setTimeout(r, 16)
  })

export function defaultVisible(el: Element): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false
  if (el.closest('.lm-mod-hidden')) return false
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

export function q<T extends Element>(root: ParentNode, sel: string): T | null {
  return root.querySelector<T>(sel)
}

export function qa<T extends Element>(root: ParentNode, sel: string): T[] {
  return [...root.querySelectorAll<T>(sel)]
}

/** `.cm-content` 的直接行节点：CM6 一行一个 `.cm-line`，widget 里的同名节点不算。 */
export function cmLines(content: HTMLElement): HTMLElement[] {
  return [...content.children].filter((el) => el.classList.contains('cm-line')) as HTMLElement[]
}

/** 一行里的文本节点（语法高亮会拆多个 span，textContent 顺序 = 节点顺序）。 */
export function lineTextNodes(doc: Document, line: Element): Text[] {
  const out: Text[] = []
  const walker = doc.createTreeWalker(line, 4) // 4 = NodeFilter.SHOW_TEXT
  for (let node = walker.nextNode(); node; node = walker.nextNode()) out.push(node as Text)
  return out
}

/** 点自定义元素时优先点它 shadow 里的 `<button>`（host 的 click 不一定转发）。 */
export function clickElement(el: Element): void {
  const shadowButton = (
    el as HTMLElement & { shadowRoot?: ShadowRoot | null }
  ).shadowRoot?.querySelector<HTMLButtonElement>('button')
  ;(shadowButton ?? (el as HTMLElement)).click()
}
