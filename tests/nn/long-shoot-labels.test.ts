/**
 * long-shoot-labels.test.ts — 长 SHOOT 基准标签口径：同拍 DEFEND+SHOOT 时去掉 SHOOT。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { shootSegmentsOf } from '../../tools/sim/human-replay/last-shoot-cmp-labels'

describe('long-shoot 基准标签', () => {
  it('同一拍同时有 DEFEND(3) 与 SHOOT(6) ⇒ 去掉 SHOOT（连续混合会切断段）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'long-shoot-labels-'))
    const file = join(dir, 'labels.ndjson')
    try {
      const lines: string[] = []
      for (let t = 70; t <= 130; t++) {
        const labels =
          t >= 100 && t <= 103
            ? [{ type: 3 }, { type: 6 }]
            : t === 120
              ? [{ type: 3 }]
              : [{ type: 6 }]
        lines.push(JSON.stringify({ tick: t, labels }))
      }
      writeFileSync(file, lines.join('\n') + '\n')
      // 100..103 混合拍被去掉 ⇒ 段在 99 断开；104..119 与 121..130 中间只缺 1 拍（120 是纯 DEFEND）不切段。
      const segs = shootSegmentsOf(file, 1000)
      expect(segs).toEqual([
        { start: 70, end: 99 },
        { start: 104, end: 130 },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
