/** modelscope/dom.ts — DOM / Monaco 行助手（原样搬运）。 */
export const defaultWait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
export const defaultNextFrame = (): Promise<void> =>
  new Promise((r) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => r()))
    } else setTimeout(r, 16)
  })

export function lineText(el: Element): string {
  return (el.textContent ?? '').replace(/\u00a0/g, ' ')
}

export function q<T extends Element>(root: ParentNode, sel: string): T | null {
  return root.querySelector<T>(sel)
}

export function qa<T extends Element>(root: ParentNode, sel: string): T[] {
  return [...root.querySelectorAll<T>(sel)]
}

/** 真点一下（VS Code 的 cell 选区挂在 mousedown 上，只发 click 选不中）。 */
export function pointerClick(el: Element): void {
  const view = el.ownerDocument.defaultView
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    clientX: rect ? rect.left + rect.width / 2 : 0,
    clientY: rect ? rect.top + rect.height / 2 : 0,
  }
  const Ctor = (view?.MouseEvent ?? MouseEvent) as typeof MouseEvent
  for (const type of ['mousedown', 'mouseup', 'click'] as const) {
    el.dispatchEvent(new Ctor(type, init))
  }
}
