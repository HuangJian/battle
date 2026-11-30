/**
 * P′-4b 三臂门：HierOptionResidualExecutor 契约。
 *
 * 断言：
 *   · mode/α 的选择逻辑（纯函数）；
 *   · executor 臂与 HierOptionExecutor 逐字节同路；
 *   · policy/residual 臂同 seed 双跑一致（混合 RNG 独立、零 Math.random）。
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import { RNG } from '../../src/utils/RNG'
import {
  HierOptionResidualExecutor,
  pickResidualSource,
  type ResidualMode,
} from '../../src/nn/hier-option-residual-executor'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'

const OPTION_WEIGHTS =
  'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json'
const LOW_WEIGHTS = 'tmp/p4a-pertick-weights/weights.json'
const HAS_WEIGHTS = existsSync(OPTION_WEIGHTS) && existsSync(LOW_WEIGHTS)
const OPTION_TEXT = HAS_WEIGHTS ? readFileSync(OPTION_WEIGHTS, 'utf8') : ''
const LOW_TEXT = HAS_WEIGHTS ? readFileSync(LOW_WEIGHTS, 'utf8') : ''

function makeWorld(seed: number): World {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES
  world.loadStageData(STAGES[9], 9)
  return world
}

function makeComposite(seed: number, mode: ResidualMode, alpha = 0.5) {
  const world = makeWorld(seed)
  const exec = new HierOptionResidualExecutor(world, {
    optionWeightsText: OPTION_TEXT,
    lowWeightsText: LOW_TEXT,
    mode,
    alpha,
    rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
    replanEvery: 30,
    targetMode: 'defense',
  })
  const sim = new Simulation(world, exec)
  exec.reset()
  return { world, exec, sim }
}

function runTicks(sim: Simulation, exec: { endFrame: () => void }, ticks: number): void {
  for (let t = 0; t < ticks; t++) {
    if (sim.world.state !== 'playing') break
    sim.tick()
    exec.endFrame()
  }
}

describe('P′-4b residual 选择逻辑', () => {
  it('executor/policy 固定；residual 按 α 切分', () => {
    expect(pickResidualSource('executor', 0.5, 0.0)).toBe('executor')
    expect(pickResidualSource('policy', 0.5, 0.99)).toBe('policy')
    expect(pickResidualSource('residual', 0.0, 0.0)).toBe('executor')
    expect(pickResidualSource('residual', 1.0, 0.99)).toBe('policy')
    expect(pickResidualSource('residual', 0.5, 0.49)).toBe('policy')
    expect(pickResidualSource('residual', 0.5, 0.5)).toBe('executor')
  })
})

describe.skipIf(!HAS_WEIGHTS)('P′-4b 三臂执行器', () => {
  it('executor 臂与 HierOptionExecutor 逐字节同路', () => {
    const seed = 20261203
    const a = makeComposite(seed, 'executor')
    runTicks(a.sim, a.exec, 400)

    const worldB = makeWorld(seed)
    const execB = new HierOptionExecutor(worldB, {
      weightsText: OPTION_TEXT,
      rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
      replanEvery: 30,
      targetMode: 'defense',
    })
    const simB = new Simulation(worldB, execB)
    execB.reset()
    runTicks(simB, execB, 400)

    expect(a.world.frame).toBe(worldB.frame)
    expect(a.world.killCount).toBe(worldB.killCount)
    expect(a.world.player?.x).toBe(worldB.player?.x)
    expect(a.world.player?.y).toBe(worldB.player?.y)
    expect(a.exec.residualTelemetry().policyTicks).toBe(0)
  })

  it('policy/residual 同 seed 双跑一致（混合 RNG 独立）', () => {
    for (const mode of ['policy', 'residual'] as const) {
      const a = makeComposite(20261204, mode, 0.5)
      const b = makeComposite(20261204, mode, 0.5)
      runTicks(a.sim, a.exec, 600)
      runTicks(b.sim, b.exec, 600)
      expect(a.world.frame).toBe(b.world.frame)
      expect(a.world.killCount).toBe(b.world.killCount)
      expect(a.world.player?.x).toBe(b.world.player?.x)
      expect(a.world.player?.y).toBe(b.world.player?.y)
      expect(a.exec.residualTelemetry()).toEqual(b.exec.residualTelemetry())
      if (mode === 'residual') expect(a.exec.residualTelemetry().alpha).toBe(0.5)
    }
  })
})
