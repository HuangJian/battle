/** web-topbar-pills.test.ts — 顶栏 pill 槽的渲染闸（2026-12-07 用户报障回归）。
 *
 *  报障：「重启 dashboard 并重载网页，没有看到 pill」——临时任务 pill 已进 `pills` 槽，
 *  但 Topbar 用 `trainingCount > 0` 当整行渲染闸 ⇒ 零门在训时（常态）整行被吞。
 *  本用例钉住：零门在训时 `pills` 槽仍必须渲染；裸计数 chip 照旧给「在训 0/N」。
 */

import { describe, expect, it } from 'bun:test'
import { h } from 'preact'
import { renderToString } from 'preact-render-to-string'
import { Topbar } from '../src/web/app/shell/Topbar'

describe('Topbar pill 槽', () => {
  it('零门在训时仍渲染 pills（临时任务 pill 不被 trainingCount 闸吞掉）', () => {
    const html = renderToString(
      h(Topbar, {
        page: 'overview',
        stateView: null,
        phaseElapsedMs: null,
        trainingCount: 0,
        pills: h('span', { id: 'temp-pill-probe' }, 'TEMP'),
        courseCount: 3,
        nodeSummary: null,
      }),
    )
    expect(html).toContain('temp-pill-probe')
    // 裸计数 chip 仍照旧（在训 0/3）：它与 pill 槽是两份事实，不该因 pill 出现而消失。
    expect(html).toContain('在训 0/3')
  })
})
