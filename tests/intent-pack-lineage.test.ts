import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main as intentMain } from '../tools/sim/export-intent-rollout'
import { unpackContainer } from '../tools/sim/pack-container'

/**
 * 零落盘 intent 语料的 D14 血缘：shard 不进盘，发布端读的是 pack 容器里的
 * `manifest` = 导出器 summary。summary 漏 `course_fp` 时整轮 35 局全被
 * `merge_memory_shards` 判成异血缘、payload 为空、课程 abort（2026-11-28
 * hier-option-3 现场）。
 */
describe('export-intent-rollout pack manifest 带 D14 血缘', () => {
  it('--course-fp / --corpus-fp 进容器 manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent-lineage-'))
    const g = JSON.parse(
      readFileSync(join(import.meta.dir, 'fixtures', 'intent-golden.json'), 'utf8'),
    ) as { h: number; d: number; params: Record<string, unknown> }
    const weights = join(dir, 'weights.json')
    writeFileSync(
      weights,
      JSON.stringify({ arch: { kind: 'intent', h: g.h, d: g.d }, params: g.params }),
    )
    const pack = join(dir, 'out.pack')
    intentMain([
      '--weights',
      weights,
      '--out',
      join(dir, 'traj'),
      '--difficulty',
      'hard',
      '--stages',
      '0',
      '--seeds',
      '7',
      '--max-ticks',
      '120',
      '--wver',
      'lineage-test',
      '--node-label',
      'lineage-test',
      '--course-fp',
      'abc123',
      '--corpus-fp',
      'def456',
      '--pack',
      pack,
    ])
    const { manifest } = unpackContainer(readFileSync(pack))
    expect(manifest.course_fp).toBe('abc123')
    expect(manifest.corpus_fp).toBe('def456')
  })
})
