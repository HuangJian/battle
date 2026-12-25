/** aistudio/selectors.ts — 选择器前缀与 Monaco 行文本助手（原样搬运）。 */
/** cell id = DOM 序号（页面不虚拟化，序号在一次会话里稳定）。 */
export const CELL_PREFIX = 'cell-'

export const lineText = (el: Element): string => (el.textContent ?? '').replace(/\u00a0/g, ' ')
