/**
 * P′-4a：HierOptionExecutor（option 联合槽 → E2′ nn-option）契约。
 *
 * 断言：
 *   · 掩码 argmax 永不选 HOLD_break；
 *   · rlPick 采样路径：slotTrace 记录承诺切换、窗口内命令冻结；
 *   · 同 seed 双跑逐字节一致（零 Math.random、God RNG 同源）；
 *   · 6 维以外的权重在构造期响亮拒绝（intentDim 必须 = 6）。
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import { OPTION_DIM, type OptionTargetMode } from '../../src/ai/intent/options'
import { HierOptionExecutor, argmaxOptionSlot } from '../../src/nn/hier-option-executor'
import { cloneWorld } from '../../src/snapshot/WorldSerializer'
import { canonicalizeIds } from '../support/canonicalize-ids'
import { DEFAULT_GOD_AI_PARAMS } from '../../src/ai/GodAIInput'
import { runSimulation } from '../../tools/sim/simulation-runner'
import { runEvalOne } from '../../tools/sim/export-eval-game'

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

function makeExec(
  seed: number,
  pick: (tick: number) => number,
  targetMode: OptionTargetMode = 'nearest',
): { world: World; exec: HierOptionExecutor; sim: Simulation } {
  const world = makeWorld(seed)
  const exec = new HierOptionExecutor(world, {
    rlPick: (_obs, _scal, _inj, tick) => pick(tick),
    replanEvery: 30,
    targetMode,
  })
  const sim = new Simulation(world, exec)
  exec.reset()
  return { world, exec, sim }
}

const PARITY_WEIGHTS = 'nn-training/weights/hier-option-3/hier-option-3.it391.20261129-051546.json'
const HAS_PARITY_WEIGHTS = existsSync(PARITY_WEIGHTS)

describe('P′-4a HierOptionExecutor', () => {
  it('掩码 argmax 跳过 HOLD_break（槽 5）', () => {
    const logits = new Float32Array(OPTION_DIM)
    logits[5] = 100
    logits[2] = 1
    expect(argmaxOptionSlot(logits)).toBe(2)
    const allMasked = new Float32Array(OPTION_DIM).fill(-Infinity)
    expect(argmaxOptionSlot(allMasked)).toBe(-1)
  })

  it('rlPick 采样：承诺切换入 trace，未切换不重复记录', () => {
    // 出生动画会让前几个 replan 帧不查询输入 ⇒ 用「第几次决策」而不是 tick 计数，
    // 前 2 次选 0、之后选 4。
    let picks = 0
    const { exec, sim } = makeExec(20261201, () => (picks++ < 2 ? 0 : 4))
    for (let t = 0; t < 400; t++) {
      sim.tick()
      exec.endFrame()
    }
    expect(exec.slotTrace).toEqual([0, 4])
    expect(exec.currentSlotId()).toBe('HOLD_direct')
  })

  it('同 seed 双跑逐字节一致（含 6 槽命令注入）', () => {
    const seed = 20261202
    const a = makeExec(seed, (tick) => (tick % 120 < 60 ? 1 : 4))
    const b = makeExec(seed, (tick) => (tick % 120 < 60 ? 1 : 4))
    for (let t = 0; t < 900; t++) {
      if (a.world.state !== 'playing' || b.world.state !== 'playing') break
      a.sim.tick()
      a.exec.endFrame()
      b.sim.tick()
      b.exec.endFrame()
    }
    expect(canonicalizeIds(cloneWorld(b.world))).toEqual(canonicalizeIds(cloneWorld(a.world)))
    expect(b.exec.slotTrace).toEqual(a.exec.slotTrace)
  })

  it('targetMode=defense 同 seed 双跑逐字节一致（World + slotTrace）', () => {
    const seed = 20261204
    const a = makeExec(seed, (tick) => (tick % 120 < 60 ? 2 : 4), 'defense')
    const b = makeExec(seed, (tick) => (tick % 120 < 60 ? 2 : 4), 'defense')
    for (let t = 0; t < 900; t++) {
      if (a.world.state !== 'playing' || b.world.state !== 'playing') break
      a.sim.tick()
      a.exec.endFrame()
      b.sim.tick()
      b.exec.endFrame()
    }
    expect(canonicalizeIds(cloneWorld(b.world))).toEqual(canonicalizeIds(cloneWorld(a.world)))
    expect(b.exec.slotTrace).toEqual(a.exec.slotTrace)
  })

  it('optionTelemetry：窗口计数自洽；nearest 不产生敌目标/丢失计数', () => {
    const run = (mode: OptionTargetMode) => {
      const { exec, sim, world } = makeExec(20261204, (tick) => (tick % 120 < 60 ? 2 : 4), mode)
      for (let t = 0; t < 900; t++) {
        if (world.state !== 'playing') break
        sim.tick()
        exec.endFrame()
      }
      return exec.optionTelemetry()
    }
    const def = run('defense')
    expect(def.replans).toBeGreaterThan(0)
    expect(def.slotWindows.reduce((a, b) => a + b, 0)).toBe(def.replans)
    expect(def.slotWindows).toHaveLength(OPTION_DIM)
    expect(def.enemyTargetWindows).toBeGreaterThanOrEqual(0)
    expect(def.targetLost).toBeLessThanOrEqual(def.enemyTargetWindows)
    const near = run('nearest')
    expect(near.enemyTargetWindows).toBe(0)
    expect(near.targetLost).toBe(0)
  })

  it('非 6 维权重构造期拒绝', () => {
    const world = makeWorld(20261203)
    // intent-golden 是现役 8 意图档（intentDim=8）——option 线必须响亮拒绝。
    // golden 的 h/d 在顶层（不在 arch），这里补 arch 让它走真实权重加载路径。
    const golden = JSON.parse(readFileSync('tests/fixtures/intent-golden.json', 'utf8')) as {
      h: number
      d: number
      params: Record<string, { shape: number[]; data: string }>
    }
    const weightsText = JSON.stringify({
      arch: { kind: 'intent', h: golden.h, d: golden.d, intentDim: 8, injectDim: 9 },
      params: golden.params,
    })
    expect(() => new HierOptionExecutor(world, { weightsText })).toThrow(/intentDim=8/)
  })

  it.skipIf(!HAS_PARITY_WEIGHTS)(
    'eval-course 与 m1 引擎同 seed 逐局一致（出生/死亡帧不额外 decide）',
    () => {
      // 2026-11-29 现场：export-eval-game 在 spawnTimer>0 的帧仍调 isStopTick/isFireTick，
      // 给 HierOptionExecutor 多一次 decide() ⇒ 同一 seed 在 243/700 局上与 m1-eval 分叉。
      // 该 seed 的首个 replan(30) 落在出生护盾内，正好能抓住回归。
      const seed = 2000000009
      const si = 1
      const weightsPath = PARITY_WEIGHTS
      const weightsText = readFileSync(weightsPath, 'utf8')
      const a = runSimulation({
        seed,
        stage: STAGES[si],
        difficulty: 'hard',
        godAIParams: DEFAULT_GOD_AI_PARAMS,
        playerLevel: 0,
        stageIndex: si,
        maxTicks: 36000,
        policy: 'hier-option',
        intentWeightsDir: weightsPath,
      })
      const b = runEvalOne(
        si,
        STAGES[si],
        seed,
        'hard',
        36000,
        '{}',
        'hier-option',
        weightsText,
        '',
        0,
        0,
        null,
        0,
      )
      expect(b.outcome).toBe(a.outcome)
      expect(b.ticks).toBe(a.ticks)
      expect(b.kills).toBe(a.finalState.killCount)
      expect(b.lives).toBe(a.finalState.lives)
    },
  )
})
