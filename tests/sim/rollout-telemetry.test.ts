import { describe, expect, it } from 'bun:test'
import {
  METRICS_COLUMN_NAMES,
  METRICS_DIM,
  PER_GAME_KEYS,
  canonicalizeMetricValues,
  createGameTelemetry,
  gameMetricValues,
  observeGameEvents,
  observeGameTick,
} from '../../tools/sim/rollout-telemetry'
import { seedWorld } from '../helpers'

/**
 * rollout-telemetry 公共模块的契约（plan/intent-course-full-metrics §2.1）。
 *
 * 锁三件事：
 *   1. 搬出来的 Φ 列序仍是 SSOT（行宽 == 列数 == 93）；
 *   2. 逐局子集的键名**全部来自** `METRICS_COLUMN_NAMES`（自造字段名会让控制台静默丢列）；
 *   3. `gameMetricValues` 只输出 canonical 键 + 有限数值（缺读数不进字典，不写 0）。
 */
describe('rollout-telemetry 口径', () => {
  it('Φ 行宽 == 列数（搬模块后仍是 SSOT）', () => {
    expect(METRICS_DIM).toBe(93)
    expect(METRICS_COLUMN_NAMES.length).toBe(METRICS_DIM)
    expect(new Set(METRICS_COLUMN_NAMES).size).toBe(METRICS_DIM)
  })

  it('PER_GAME_KEYS ⊆ METRICS_COLUMN_NAMES，且无重复', () => {
    const cols = new Set(METRICS_COLUMN_NAMES)
    for (const k of PER_GAME_KEYS) expect(cols.has(k)).toBe(true)
    expect(new Set(PER_GAME_KEYS).size).toBe(PER_GAME_KEYS.length)
  })

  it('canonicalizeMetricValues 丢弃未知键与非有限值', () => {
    const out = canonicalizeMetricValues({
      ticks: 7,
      kills: 3,
      bogus: 1,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
    })
    expect(out).toEqual({ ticks: 7, kills: 3 })
  })

  it('createGameTelemetry + observeGameTick 产出 canonical 快照', () => {
    const world = seedWorld(1)
    const tel = createGameTelemetry(world, { enemyCount: 13 })
    expect(tel.enemyTotal).toBe(13)
    expect(tel.baseWallTotal).toBeGreaterThan(0)

    const tally = observeGameEvents(tel, [], 1)
    observeGameTick(tel, world, tally, { tick: 1, pressure: -0.25 })

    const mv = gameMetricValues(tel, world, 1)
    const keys = Object.keys(mv)
    const allowed = new Set<string>(PER_GAME_KEYS)
    for (const k of keys) expect(allowed.has(k)).toBe(true)
    for (const k of keys) expect(Number.isFinite(mv[k])).toBe(true)
    expect(mv.ticks).toBe(1)
    expect(mv.kills).toBe(world.killCount)
    expect(mv.enemyTotal).toBe(13)
    expect(mv.basePressureSamples).toBe(1)
    expect(mv.basePressureSum).toBe(-0.25)
    // 首 tick 无「上一格」⇒ 停滞不成立（stuck-detect 的 prev=null 语义）。
    expect(mv.stuckTicks).toBe(0)
    // 快照是「有内容的子集」而不是空壳（seedWorld 未必放玩家，故只断键数下界）。
    expect(keys.length).toBeGreaterThan(20)
  })
})
