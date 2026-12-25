/**
 * decisions-current-behavior.test.ts — DECISIONS.md 清理条目的「当前代码行为」回归钉。
 *
 * 这些条目正文稍后会从 DECISIONS.md 删除/搬走，本文件是它们唯一的知识载体：
 *   · §2026-12-04-hard-default-0star：hard/chaos 缺省 0★，relax 仍 1★；复活路径
 *     读同一张难度表（SimulationEffects.handlePlayerDeaths）。
 *   · §2026-12-04-slot1-semantics-and-idle：HierOptionExecutor 缺省把槽 1（BREAK）
 *     重映射为槽 0（HUNT 纯委托）；显式 breakSlot:true 才走真 BREAK 目标执行。
 *   · §2026-12-09-anchor-dilate-zero-and-k12-decision：goal-floor `--decide-every`
 *     缺省 12，而 src/nn/decision-gate.ts 的 DEFAULT_DECISION_K 仍是 10（两线独立）。
 *   · §2026-12-10-goal-identity-min-commit：injectGoals 的最小承诺 12 拍——未跑满
 *     的旧 pending 目标继续执行，期满才让位（superseded）。
 *   · §2026-12-10-turn-cost-stance-and-aim-horizon：站位评分 = 路径长 + 2 × 换向数，
 *     等长候选里换向少者得分更低（chooseAim 取 min）。
 *
 * 口径纪律：只断言**当前代码真实行为**（不抄历史读数）；确定性夹具，无 Math.random。
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { Input } from '../src/game/Input'
import { DIFFICULTIES } from '../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../src/config/rules'
import { STAGES } from '../src/config/stages'
import { START_LIVES } from '../src/constants'
import { DEFAULT_DECISION_K } from '../src/nn/decision-gate'
import { HierOptionExecutor } from '../src/nn/hier-option-executor'
import { defaultPathScorer, type PathScorerContext } from '../src/ai/rule/nav/navigation'
import { TURN_COST_CELLS } from '../src/ai/rule/contracts/tuning'
import { emptyTally, injectGoals, type Tracked } from '../tools/sim/human-replay/goal-human-floor'
import { GOAL_HUNT } from '../src/ai/rule/contracts/types'
import { placeEnemy } from './helpers'

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-04-hard-default-0star
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-04-hard-default-0star：难度表与复活路径', () => {
  it('难度表缺省：hard/chaos=0★，relax=1★，classic=0★', () => {
    expect(DIFFICULTIES['hard']?.playerStartLevel).toBe(0)
    expect(DIFFICULTIES['chaos']?.playerStartLevel).toBe(0)
    expect(DIFFICULTIES['relax']?.playerStartLevel).toBe(1)
    expect(DIFFICULTIES['classic']?.playerStartLevel).toBe(0)
  })

  it('死亡复活读同一张难度表：hard/chaos 回 0★，relax 回 1★（不清 earned 星）', () => {
    for (const key of ['hard', 'chaos', 'relax'] as const) {
      const world = new World()
      world.startGame(key, 'modern', 0)
      world.playerLevel = 2
      world.player!.level = 2
      world.player!.alive = false
      world.player!.hp = 0

      const sim = new Simulation(world, new Input())
      sim.tick()

      expect(world.playerLevel).toBe(DIFFICULTIES[key]?.playerStartLevel)
      expect(world.player!.level).toBe(DIFFICULTIES[key]?.playerStartLevel)
    }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-04-slot1-semantics-and-idle
// ────────────────────────────────────────────────────────────────────────────

function makeHardWorld(seed: number): World {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES
  world.loadStageData(STAGES[9], 9)
  // 一个活敌：BREAK 命令需要 hasEnemy 才会填 targetKind='enemy'。冻结 AI 保确定性。
  const enemy = placeEnemy(world, 8, 8, 'basic', 'down')
  ;(enemy as unknown as { aiState: null }).aiState = null
  return world
}

describe('§2026-12-04-slot1-semantics-and-idle：槽 1 缺省语义', () => {
  it('缺省（无 breakSlot）：rlPick 选槽 1 被重映射为槽 0，slotTrace=[0]、HUNT 纯委托', () => {
    const world = makeHardWorld(20261204)
    const exec = new HierOptionExecutor(world, { rlPick: () => 1, replanEvery: 30 })
    exec.reset()
    exec.getMoveDirection()

    expect(exec.slotTrace).toEqual([0])
    const snap = exec.optionCmdSnapshot()!
    expect(snap.option).toBe('HUNT')
    expect(snap.targetKind).toBe('none') // 纯委托：目标交给 God 候选链
  })

  it('显式 breakSlot:true：槽 1 走真 BREAK，注入 INTERCEPT + enemy 目标 + break 路径', () => {
    const world = makeHardWorld(20261205)
    const exec = new HierOptionExecutor(world, {
      rlPick: () => 1,
      replanEvery: 30,
      breakSlot: true,
    })
    exec.reset()
    exec.getMoveDirection()

    expect(exec.slotTrace).toEqual([1])
    const snap = exec.optionCmdSnapshot()!
    expect(snap.option).toBe('INTERCEPT')
    expect(snap.targetKind).toBe('enemy') // NNOption 目标执行分支（绕过 God 候选链）
    expect(snap.pathMode).toBe('break')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-09-anchor-dilate-zero-and-k12-decision
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-09-anchor-dilate-zero-and-k12-decision：两条决策 K 线独立', () => {
  it('decision-gate 的 DEFAULT_DECISION_K 仍为 10（扁臂/option 旧线基线）', () => {
    expect(DEFAULT_DECISION_K).toBe(10)
  })

  it('goal-floor --policy-flat 的 --decide-every 缺省为 12（低层 goal 线）', () => {
    const src = readFileSync('tools/sim/goal-floor.ts', 'utf8')
    const m = /argNum\(argv,\s*'--decide-every',\s*(\d+)\)/.exec(src)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBe(12)
    // 两个默认值分属两线：改一边不应静默作废另一边的基线。
    expect(DEFAULT_DECISION_K).not.toBe(Number(m![1]))
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-goal-identity-min-commit
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-goal-identity-min-commit：pending 目标最小承诺 12 拍', () => {
  function oldGoal(): Tracked {
    return {
      type: GOAL_HUNT,
      targetKind: 2,
      cell: 100,
      matchKey: 7,
      trackId: 42,
      status: 'pending',
      injectTick: 0,
      hp0: 3,
      hit0: 0,
    }
  }
  const nextGoal = () => ({ type: GOAL_HUNT, targetKind: 2, cell: 200, matchKey: 8, trackId: 43 })

  it('第 6 拍换标签：旧目标不足 12 拍 ⇒ 继续执行（不判顶掉）', () => {
    const tally = emptyTally()
    const out = injectGoals([oldGoal()], [nextGoal()], 6, null, tally)
    expect(out.some((g) => g.trackId === 42 && g.status === 'pending')).toBe(true)
    expect(tally.superseded).toBe(0)
    expect(tally.carried).toBe(1)
  })

  it('第 12 拍（期满）⇒ 旧目标让位给新目标（superseded）', () => {
    const tally = emptyTally()
    const out = injectGoals([oldGoal()], [nextGoal()], 12, null, tally)
    expect(out.some((g) => g.trackId === 42)).toBe(false)
    expect(out.some((g) => g.trackId === 43 && g.status === 'pending')).toBe(true)
    expect(tally.superseded).toBe(1)
  })

  it('第 13 拍 ⇒ 旧目标已让位；新目标自己未满 12 拍则续用', () => {
    const tally = emptyTally()
    const at6 = injectGoals([oldGoal()], [nextGoal()], 6, null, tally)
    const at13 = injectGoals(at6, [nextGoal()], 13, null, tally)
    expect(at13.some((g) => g.trackId === 42)).toBe(false)
    expect(at13.some((g) => g.trackId === 43 && g.status === 'pending')).toBe(true)
    expect(tally.superseded).toBe(1)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-turn-cost-stance-and-aim-horizon
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-turn-cost-stance-and-aim-horizon：站位评分含换向代价', () => {
  const ctx: PathScorerContext = { from: { col: 5, row: 20 }, dir0: 'right' }

  it('TURN_COST_CELLS=2；等长路径里换向多者得分更高（chooseAim 取 min ⇒ 选换向少者）', () => {
    expect(TURN_COST_CELLS).toBe(2)
    const straight = ['right', 'right', 'right'] as const
    const zigzag = ['right', 'down', 'right'] as const
    const sStraight = defaultPathScorer.score(straight, ctx)
    const sZigzag = defaultPathScorer.score(zigzag, ctx)
    expect(sStraight).toBe(3) // 长度 3 + 0 换向
    expect(sZigzag).toBe(3 + TURN_COST_CELLS * 2) // 长度 3 + 2 换向
    expect(sStraight).toBeLessThan(sZigzag)
  })

  it('同向直行换向数为 0；每换一次向 +TURN_COST_CELLS', () => {
    expect(defaultPathScorer.score(['up', 'up'] as const, { from: ctx.from, dir0: 'up' })).toBe(2)
    expect(
      defaultPathScorer.score(['up', 'left', 'up'] as const, { from: ctx.from, dir0: 'up' }),
    ).toBe(3 + TURN_COST_CELLS * 2)
  })
})
