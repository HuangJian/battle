/**
 * g185-t2000-rule-takeoff 录像回归（2026-12-20 用户口径）：
 *   ① 0:13 冰冻期剩余 ≥60 拍：敌人不能开火，不再按敌人炮口朝向提前规避
 *      （`evadeProposal` 的规则 4 对齐 / 规则 5 多炮口脱离 / `readyMuzzleDir` 枪口预判
 *      全部跳过；剩余 <60 拍仍保留；已有在飞弹的 `evadeDir` 不受影响）。
 *   ② 冰面移动开火加入惯性：冰面上旧轴仍在滑行时，转向不会先 snap 到格线；
 *      引擎先开火再移动，炮弹从当前实际像素位置射出。开火解必须按实际位置判命中，
 *      不能按 snap 后的假想位置开出打空的幻影枪（`tryDirectFire` / `freezeShotDir`）。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS, type Direction } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  resetProposalSlot,
  SURVIVAL_REASON,
  type BaseMove,
  type MoveSrc,
  type SurvivalConfig,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { predictHitTickAt, nextShotSpeed } from '../../src/ai/rule/core/shot-model'
import { freezeShotDir } from '../../src/ai/rule/predict/stance-eval'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9985, name: 'g185 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 185): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  world.baseMaxHp = 120
  world.baseHp = 120
  return world
}

function survivalConfigFrom(ctl: GoalController): SurvivalConfig {
  return {
    baseIntercept: ctl.baseIntercept,
    baseSeal: false,
    baseSealCells: 0,
    baseSealRing: 0,
    baseSealNear: 0,
    baseSealMaxRun: 0,
    huntEvade: ctl.huntEvade,
    huntEvadeClearance: ctl.huntEvadeClearance,
    huntEvadeMinTicks: ctl.huntEvadeMinTicks,
    huntEvadeMuzzle: ctl.huntEvadeMuzzle,
    huntEvadeMuzzleReady: ctl.huntEvadeMuzzleReady,
    huntEvadeMuzzleCd: ctl.huntEvadeMuzzleCd,
    huntEvadeMuzzleMode: ctl.huntEvadeMuzzleMode,
    huntEvadeMuzzleMinDist: ctl.huntEvadeMuzzleMinDist,
    huntEvadeMuzzleCells: ctl.huntEvadeMuzzleCells,
    huntEvadeMuzzleHold: ctl.huntEvadeMuzzleHold,
    huntIceCommit: ctl.huntIceCommit,
    dodge: false,
    baseFlatFace: ctl.baseFlatFace,
  }
}

function survivalCtx(cfg: SurvivalConfig): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: null,
    stanceCell: null,
    goalType: GOAL_HUNT,
    goalTargetKind: 2,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: false,
    config: cfg,
    state: emptySurvivalState(),
  }
}

const STEP: BaseMove = { dir: 'up' as Direction, moveSrc: 'step' as MoveSrc }
const STAND: BaseMove = { dir: null, moveSrc: '' as MoveSrc }

function readyMuzzleWorld(seed: number, freezeMs: number): World {
  const world = makeWorld(seed)
  world.freezeTimer = freezeMs
  positionPlayer(world, 14, 12, 'up')
  const e = placeEnemy(world, 8, 12, 'basic', 'right')
  e.nextFireInterval = 800
  // 已经过了整个间隔 ⇒ 冷却上是「现在就能开火」的枪口（旧逻辑会触发枪口预判）。
  e.lastFire = world.frame * TICK_MS - 800
  return world
}

describe('g185 0:13 冰冻期 ≥60 拍不按敌人炮口提前规避', () => {
  it('freeze 剩余整 60 拍：readyMuzzleDir 分支不触发、不写 muzzleEvadeAt', () => {
    const world = readyMuzzleWorld(185, 60 * TICK_MS)
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl))
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STEP, ctx)
    expect(out.triggered).toBe(false)
    expect(ctx.state.muzzleEvadeAt).toBe(-1)
  })

  it('freeze 剩余 59 拍：仍保留枪口预判（与 ≥60 的门槛一致）', () => {
    const world = readyMuzzleWorld(186, 59 * TICK_MS)
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl))
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STEP, ctx)
    expect(out.triggered).toBe(true)
    expect(out.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
  })

  // g185 0:13 真凶：玩家在冰面站定（atStance）时，规则 4 单炮口对齐每拍试图把
  // y 对齐到敌车行；冰面滑行越过格线 + 顶边挡住 up 步 ⇒ duelAlignDir 退化成 away=down，
  // 与随后开火转向互相烧转向冷却（实测整段 freeze 零子弹、上下抖动）。
  function muzzleCoveredWorld(seed: number, freezeMs: number, twoLanes: boolean): World {
    const world = makeWorld(seed)
    world.freezeTimer = freezeMs
    const p = world.player!
    p.lastTurnMs = -1_000_000
    if (twoLanes) {
      positionPlayer(world, 8, 14, 'up')
      p.prevMoveDir = 'up'
      placeEnemy(world, 8, 4, 'basic', 'down')
      placeEnemy(world, 9, 5, 'basic', 'down')
    } else {
      // 玩家与敌车炮口轴线差 1 格：单辆非 power 覆盖、可向上对齐（规则 4 会触发）。
      positionPlayer(world, 14, 13, 'up')
      p.prevMoveDir = 'up'
      const e = placeEnemy(world, 8, 12, 'basic', 'right')
      e.nextFireInterval = 800
      e.lastFire = world.frame * TICK_MS - 800
    }
    return world
  }

  it('freeze 剩余 ≥60 拍：规则 4 单炮口对齐不触发（冰面上下抖动来源）', () => {
    const world = muzzleCoveredWorld(187, 60 * TICK_MS, false)
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl))
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STAND, ctx)
    expect(out.triggered).toBe(false)
  })

  it('freeze 剩余 ≥60 拍：规则 5 多炮口脱离不触发', () => {
    const world = muzzleCoveredWorld(188, 60 * TICK_MS, true)
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl))
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STAND, ctx)
    expect(out.triggered).toBe(false)
  })

  it('freeze 剩余 <60 拍：规则 4 对齐保留（防解冻瞬间被炮口压制）', () => {
    const world = muzzleCoveredWorld(189, 59 * TICK_MS, false)
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl))
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STAND, ctx)
    expect(out.triggered).toBe(true)
    expect(out.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
  })
})

function iceMovingFireWorld(seed: number): { w: World; p: Tank; e: Tank } {
  const w = makeWorld(seed)
  for (let r = 0; r <= 4; r++) {
    for (let c = 8; c <= 20; c++) w.tileMap.grid[r]![c] = 'ice'
  }
  w.freezeTimer = 5000
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 13 * CELL
  // 冰面上带着向上速度：y 未对齐 16px 格线（23.52px），旧轴仍在滑行。
  p.y = 1.47 * CELL
  p.dir = 'up'
  p.prevMoveDir = 'up'
  p.vx = 0
  p.vy = -1.1
  p.speed = 1.18
  p.moving = true
  p.bulletSpeed = 4.2
  p.nextFireInterval = 800
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  const e = placeEnemy(w, 6, 0, 'basic', 'down')
  e.vx = 0
  e.vy = 0
  e.nextFireInterval = 900
  e.lastFire = w.frame * TICK_MS
  return { w, p, e }
}

describe('g185 0:13 冰面移动开火按实际惯性位置判命中', () => {
  it('tryDirectFire 不得按 snap 后假想位置开出实际打空的左枪', () => {
    const { w, p, e } = iceMovingFireWorld(187)
    // 实际当前位置向左打：弹丸 y=36.5px 超过敌人的 0..32px；旧逻辑 snap 到 y=16 后误判能中。
    const actualLeftHit = predictHitTickAt(
      w,
      p.x,
      p.y,
      p.w,
      p.h,
      nextShotSpeed(w, p),
      e,
      'left',
      true,
    )
    expect(actualLeftHit).toBeLessThan(0)
    const ctl = new GoalController(w)
    const goals: GoalTokenLike[] = [
      { type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: e.id, cell: 6 + 25 * 0 },
    ]
    ctl.setGoals(goals)
    ctl.getMoveDirection()
    // 旧逻辑会选出 left（`fireAimDir='left'`、`stats.shots+=1`）并按 snap 位置判命中；
    // 冰面实际射界必须按当前滑行位置成立，不能留下打空的幻影开火解。
    if (ctl.fireAimDir !== null) {
      const hit = predictHitTickAt(
        w,
        p.x,
        p.y,
        p.w,
        p.h,
        nextShotSpeed(w, p),
        e,
        ctl.fireAimDir,
        true,
      )
      expect(hit).toBeGreaterThanOrEqual(0)
    }
    expect(ctl.stats.shots).toBe(0)
  })

  it('freezeShotDir 不用 snap 假想位置返回实际打不到的方向', () => {
    const { w, p, e } = iceMovingFireWorld(188)
    expect(freezeShotDir(w, p, e)).toBeNull()
  })
})
