import { describe, expect, it } from 'bun:test'
import { loadDom } from '../happydom'
import { colabCellKind } from '../src/notebook-companion/sites/colab/core'
import { colabSessionStateFromText } from '../src/notebook-companion/sites/colab/session'
import { kaggleCellKind } from '../src/notebook-companion/sites/kaggle/core'
import {
  kaggleMarkStateFromText,
  kaggleSessionStateFromText,
} from '../src/notebook-companion/sites/kaggle/session'
import { modelscopeCellKind } from '../src/notebook-companion/sites/modelscope/core'
import { modelscopeSessionStateFrom } from '../src/notebook-companion/sites/modelscope/session'
import { aistudioCellKind } from '../src/notebook-companion/sites/aistudio'
import { aistudioSessionStateFrom } from '../src/notebook-companion/sites/aistudio/session'

/**
 * site-steps.test.ts — W3-3 步骤级新用例（每站点 2 条）：
 * 给定夹具片段 → 命名步骤返回预期；不改选择器/判据顺序。
 */
function elOf(html: string): Element {
  const dom = loadDom(`<html><body>${html}</body></html>`)
  return dom.document.body.firstElementChild as unknown as Element
}

describe('Colab 步骤', () => {
  it('连接条文案 → 会话状态（stopped / running / unknown）', () => {
    expect(colabSessionStateFromText('Click to connect')).toBe('stopped')
    expect(colabSessionStateFromText('Reconnect')).toBe('stopped')
    expect(colabSessionStateFromText('Backend · RAM: 12GB · Disk: 20GB')).toBe('running')
    expect(colabSessionStateFromText('python 3.10')).toBe('running')
    expect(colabSessionStateFromText('Reconnecting')).toBe('unknown')
    expect(colabSessionStateFromText('')).toBe('unknown')
  })

  it('cell class → 类型（code / markdown / raw）', () => {
    expect(colabCellKind(elOf('<div class="cell code"></div>'))).toBe('code')
    expect(colabCellKind(elOf('<div class="cell text"></div>'))).toBe('markdown')
    expect(colabCellKind(elOf('<div class="cell"></div>'))).toBe('raw')
  })
})

describe('Kaggle 步骤', () => {
  it('页面文案 → 会话状态与告警口径（Starting 不算中止）', () => {
    expect(kaggleSessionStateFromText('Stopped')).toBe('stopped')
    expect(kaggleSessionStateFromText('Starting')).toBe('stopped')
    expect(kaggleSessionStateFromText('Stop session Running')).toBe('running')
    expect(kaggleSessionStateFromText('Stop session Draft Session')).toBe('idle')
    expect(kaggleSessionStateFromText('nothing')).toBe('unknown')
    expect(kaggleMarkStateFromText('Starting')).toBe('running')
    expect(kaggleMarkStateFromText('Stopped')).toBe('stopped')
  })

  it('cell class → 类型（markdown / code / raw）', () => {
    expect(kaggleCellKind(elOf('<div class="jp-MarkdownCell"></div>'))).toBe('markdown')
    expect(kaggleCellKind(elOf('<div class="jp-CodeCell"></div>'))).toBe('code')
    expect(kaggleCellKind(elOf('<div class="jp-Cell"></div>'))).toBe('raw')
  })
})

describe('ModelScope 步骤', () => {
  it('overlay / 执行态片段 → 会话状态（running / idle / unknown）', () => {
    const none = loadDom('<html><body></body></html>')
    expect(modelscopeSessionStateFrom(none.document as unknown as Document)).toBe('unknown')
    const idle = loadDom('<html><body><div class="notebookOverlay"></div></body></html>')
    expect(modelscopeSessionStateFrom(idle.document as unknown as Document)).toBe('idle')
    const busy = loadDom(
      '<html><body><div class="notebookOverlay">' +
        '<div class="code-cell-row" aria-label="code cell, executing"></div>' +
        '</div></body></html>',
    )
    expect(modelscopeSessionStateFrom(busy.document as unknown as Document)).toBe('running')
    const toolbar = loadDom(
      '<html><body><div class="notebookOverlay">' +
        '<div class="notebook-toolbar-container"><span class="codicon-notebook-state-executing"></span></div>' +
        '</div></body></html>',
    )
    expect(modelscopeSessionStateFrom(toolbar.document as unknown as Document)).toBe('running')
  })

  it('行 class → cell 类型（code / markdown / raw）', () => {
    expect(modelscopeCellKind(elOf('<div class="monaco-list-row code-cell-row"></div>'))).toBe(
      'code',
    )
    expect(modelscopeCellKind(elOf('<div class="monaco-list-row markdown-cell-row"></div>'))).toBe(
      'markdown',
    )
    expect(modelscopeCellKind(elOf('<div class="monaco-list-row"></div>'))).toBe('raw')
  })
})

describe('AI Studio 步骤', () => {
  it('执行指示器 + 内核条数 → 会话状态（busy / idle / 内核清空 / unknown）', () => {
    expect(aistudioSessionStateFrom('busy', 1)).toBe('running')
    expect(aistudioSessionStateFrom('running', null)).toBe('running')
    expect(aistudioSessionStateFrom('idle', 0)).toBe('stopped')
    expect(aistudioSessionStateFrom('idle', 1)).toBe('idle')
    expect(aistudioSessionStateFrom('', 1)).toBe('unknown')
  })

  it('cell class → 类型（markdown / code / raw）', () => {
    expect(aistudioCellKind(elOf('<div class="jp-MarkdownCell"></div>'))).toBe('markdown')
    expect(aistudioCellKind(elOf('<div class="jp-CodeCell"></div>'))).toBe('code')
    expect(aistudioCellKind(elOf('<div class="jp-Cell"></div>'))).toBe('raw')
  })
})
