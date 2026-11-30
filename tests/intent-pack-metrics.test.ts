import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main as intentMain } from '../tools/sim/export-intent-rollout'
import { unpackContainer } from '../tools/sim/pack-container'
import { METRICS_COLUMN_NAMES } from '../tools/sim/rollout-telemetry'

/**
 * intent 零落盘语料的**逐局画像**（plan/intent-course-full-metrics §2.1 / Step 2）。
 *
 * 2026-11-29 现场：`tmp/hier-option-3/it391/per-game.json` 35 行只有 `{stage,seed}` ——
 * pack manifest 是**批次 summary**，没有 kills/ticks/playerDamageTaken/metricValues，
 * `compact_per_game` 只能留下身份键 ⇒ 控制台四列 + 行为面板全空。
 *
 * 这里锁：单局 pack manifest 带齐 `_PER_GAME_FIELDS` 消费的逐局键 + canonical 快照。
 */
describe('export-intent-rollout pack manifest 带逐局画像', () => {
  it('--pack：kills/ticks/telemetry/metricValues 全在容器 manifest 里', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent-metrics-'))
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
      'metrics-test',
      '--node-label',
      'metrics-test',
      '--pack',
      pack,
    ])
    const { manifest } = unpackContainer(readFileSync(pack))

    // 1) `worker/reports.py::_PER_GAME_FIELDS` 消费的逐局键（缺任一 ⇒ 控制台对应列空）。
    for (const k of [
      'kills',
      'ticks',
      'outcome',
      'nSamples',
      'powerUpsCollected',
      'playerDamageTaken',
      'playerDeaths',
      'puGotTank',
      'startLives',
      'enemyTotal',
      'puSpawnBomb',
      'puSpawnTank',
      'puSpawnFreeze',
      'puSpawnShield',
      'puSpawnStar',
      'score',
      'metricValues',
    ]) {
      expect(k in manifest).toBe(true)
    }
    expect(manifest.stage).toBe(0)
    expect(manifest.seed).toBe(7)

    // 2) canonical 快照：键 ⊆ 列 SSOT，值有限，ticks 与顶层同源。
    const mv = manifest.metricValues as Record<string, number>
    expect(mv).toBeTruthy()
    const cols = new Set(METRICS_COLUMN_NAMES)
    for (const k of Object.keys(mv)) expect(cols.has(k)).toBe(true)
    for (const k of Object.keys(mv)) expect(Number.isFinite(mv[k])).toBe(true)
    expect(mv.ticks).toBe(manifest.ticks as number)
    expect(mv.kills).toBeGreaterThanOrEqual(manifest.kills as number)

    // 3) `_PER_GAME_FIELDS` → 压缩画像：读方那几列全部收得下（不只剩 stage/seed）。
    const compact = compactPerGameFields(manifest)
    expect(compact).not.toBeNull()
    for (const k of ['ticks', 'kills', 'outcome', 'powerUpsCollected', 'metricValues']) {
      expect(k in (compact as Record<string, unknown>)).toBe(true)
    }
  })
})

/**
 * 与 `nn-training/worker/reports.py::compact_per_game` 的**字段白名单**对齐。
 * （Python 侧测试锁同一集合；这里只模拟「无 (stage,seed) 就丢、只留白名单非空键」。）
 */
function compactPerGameFields(m: Record<string, unknown>): Record<string, unknown> | null {
  const fields = [
    'stage',
    'seed',
    'nSamples',
    'kills',
    'ticks',
    'outcome',
    'powerUpsCollected',
    'playerDamageTaken',
    'playerDeaths',
    'puGotTank',
    'startLives',
    'enemyTotal',
    'puSpawnBomb',
    'puSpawnTank',
    'puSpawnFreeze',
    'puSpawnShield',
    'puSpawnStar',
    'score',
    'metricValues',
    'labelMode',
  ]
  const out: Record<string, unknown> = {}
  for (const k of fields) if (m[k] !== undefined && m[k] !== null) out[k] = m[k]
  if (out.stage === undefined || out.seed === undefined) return null
  return out
}
