/** colab/selectors.ts — 选择器表与可注入 hooks（原样搬运，不改字面量）。 */
export const COL_SEL = {
  list: '.notebook-cell-list',
  cell: '.cell.notebook-cell',
  output: '.output',
  viewLine: '.view-line',
  scroller: '#notebook-main',
} as const

export interface ColabHooks {
  wait?: (ms: number) => Promise<void>
  nextFrame?: () => Promise<void>
  /** ensureRendered 的步进上界（无布局环境里不假装能滚）。 */
  maxScanSteps?: number
  /** select 轮询上界（ms）。 */
  selectTimeoutMs?: number
}
