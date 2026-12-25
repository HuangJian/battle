/** modelscope/selectors.ts — 选择器/属性/文案表（原样搬运，不改字面量）。 */
export const MS_SEL = {
  notebook: '.notebookOverlay',
  list: '.cell-list-container .monaco-list',
  scroller: '.cell-list-container .monaco-list .monaco-scrollable-element',
  cell:
    '.cell-list-container .monaco-list-row.code-cell-row, ' +
    '.cell-list-container .monaco-list-row.markdown-cell-row',
  viewLine: '.cell-editor-container .view-line',
  runButton: '.run-button-container',
  statusbar: '.cell-statusbar-container',
  output: '.output',
  rendered: '.rendered-output',
  toolbar: '.notebook-toolbar-container',
  tab: '.tabs-container .tab[data-resource-name]',
  activeStatus: '#notebook.activeCellStatus',
} as const

export const EXEC_CLASS = 'codicon-notebook-state-executing'
export const STOP_ICON = 'codicon-notebook-stop'
export const CELL_PREFIX = 'cell-'

export const MS_OUTPUT_UNAVAILABLE =
  '魔搭 Web IDE 的 cell 输出渲染在跨域 webview（vscode-cdn.net）里，页面脚本读不到文本：保存/清空一律不执行（日志请走 notebook 里的 hub 回传）'
