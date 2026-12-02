import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import { RNG } from '../../src/utils/RNG'
import { worldTickHash } from '../../src/replay/tickHash'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'
import { OptionLowExecutor } from '../../src/nn/option-low-executor'

/**
 * P′-4c P4-G1：option-low α=0 与 `hier-option` **逐 tick 世界哈希相同**。
 *
 * 两侧：同一关/同 seed/同一 God-AI RNG 种子；executor 臂用 HierOptionExecutor（legacy
 * InputLike），option-low 臂用 OptionLowExecutor（v6 hold/fire 包装）。α=0 时 μ 严格
 * one-hot(a_exec) ⇒ 包装动作必须与执行器原动作同路；任一 tick 的 `worldTickHash`
 * 不同即失败（哈希含 world.rng 状态/地形/全部实体字段）。
 */

const OPTION_WEIGHTS =
  'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json'
const LOW_GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'fixtures', 'option-low-golden.json'), 'utf8'),
) as { h: number; d: number; params: Record<string, unknown> }
const LOW_WEIGHTS = JSON.stringify({
  arch: { kind: 'option-low', h: LOW_GOLDEN.h, d: LOW_GOLDEN.d, policyExtra: true },
  params: LOW_GOLDEN.params,
})
// 生产权重是训练产物（未入库）：没有它就整组跳过，与 option-low-rollout.test.ts 同规。
const HAS_OPTION_WEIGHTS = existsSync(OPTION_WEIGHTS)
const OPTION_TEXT = HAS_OPTION_WEIGHTS ? readFileSync(OPTION_WEIGHTS, 'utf8') : ''

function makeWorld(seed: number): World {
  const w = new World()
  w.rng.reseed(seed)
  w.difficultyKey = 'classic'
  w.difficulty = DIFFICULTIES['classic']
  w.rules = RULES['classic'] ?? DEFAULT_RULES
  w.playerLevel = w.difficulty?.playerStartLevel ?? 0
  w.lives = w.difficulty?.startLives ?? START_LIVES
  return w
}

function runPair(alpha: number, ticks = 300) {
  const seed = 0
  const wa = makeWorld(seed)
  const wb = makeWorld(seed)
  const ea = new HierOptionExecutor(wa, {
    weightsText: OPTION_TEXT,
    rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
    targetMode: 'defense',
  })
  const eb = new OptionLowExecutor(wb, {
    optionWeightsText: OPTION_TEXT,
    lowWeightsText: LOW_WEIGHTS,
    alpha,
    rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
    mixRng: new RNG((seed ^ 0x85ebca6b) >>> 0),
    targetMode: 'defense',
  })
  const sa = new Simulation(wa, ea)
  const sb = new Simulation(wb, eb)
  wa.loadStageData(STAGES[0], 0)
  wb.loadStageData(STAGES[0], 0)
  ea.reset()
  eb.reset()
  let mismatches = 0
  let compared = 0
  for (let t = 0; t < ticks; t++) {
    sa.tick()
    sb.tick()
    ea.endFrame()
    eb.endFrame()
    const ha = worldTickHash(wa)
    const hb = worldTickHash(wb)
    compared++
    if (ha !== hb) {
      mismatches++
      break
    }
    const terminal = (w: World) =>
      w.state === 'stageclear' || w.state === 'victory' || w.state === 'gameover'
    if (terminal(wa) || terminal(wb)) break
  }
  return { mismatches, compared, tickA: wa.frame, tickB: wb.frame, telB: eb.optionLowTelemetry() }
}

describe.skipIf(!HAS_OPTION_WEIGHTS)('P′-4c G1 option-low executor equivalence', () => {
  it('α=0：与 hier-option 逐 tick worldTickHash 相同（零训练等价）', () => {
    const r = runPair(0, 300)
    expect(r.compared).toBeGreaterThan(60)
    expect(r.mismatches).toBe(0)
    expect(r.tickA).toBe(r.tickB)
    expect(r.telB.deviated).toBe(0)
    expect(r.telB.execSame).toBe(r.telB.ticks)
  })

  it('α=0：两次运行逐 tick 一致（采样/执行器确定性）', () => {
    const a = runPair(0, 120)
    const b = runPair(0, 120)
    expect(a.mismatches).toBe(0)
    expect(b.mismatches).toBe(0)
    expect(a.compared).toBe(b.compared)
    expect(a.tickA).toBe(b.tickA)
  })

  it('α=1（非零 head）：采样路径会偏离执行器，且两次同 seed 一致', () => {
    const a = runPair(1, 120)
    const b = runPair(1, 120)
    // 非零 golden head 下 α=1 的 μ=π_head，偏离是常态（不是偶发）。
    expect(a.telB.deviated).toBeGreaterThan(0)
    expect(a.compared).toBe(b.compared)
    expect(a.tickA).toBe(b.tickA)
    expect(a.telB.deviated).toBe(b.telB.deviated)
  })
})
