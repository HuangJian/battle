/**
 * hard-s34-base-l2-t49-seed43895747.replay（stage 33 Battlement / hard / seed 43895747）两问回归：
 *
 * ① t1955 赶往 defend 目标 #6 路上进入 #7 火线：旧 `applyPlayerBulletIntercept` 在转向冷却未好时
 *    仍把 `committedMoveDir` 改成对消朝向，车原地停 7 拍后被在飞弹命中并横摆致死。
 *    口径（2026-12-29）：赶往 defend 路上不闪避（在飞弹/枪口/多火线/在飞弹门全部不停步）；
 *    仅在炮弹还远且**本拍真能转弯+开火**时开一枪对消，开火后立刻回路径。
 * ② t2090 出生后原地发呆：t2029 重生时敌人位于基地右侧底行、玩家在左侧出生点，
 *    `bottomRowInterceptCell` 的 24 格走位场找不到威胁侧拦截格，② 退化返回玩家脚下格
 *    (8,24)；`tryBottomRowLane` 只验 row>=24 就采纳 ⇒ goalCell 被 2×2 足迹覆盖、
 *    standingAtGoal=true、drive 空路径无限 HOLD 直到基地被拆。修复：退化格不是真拦截位时
 *    交回其它站位策略，禁止以玩家脚下不可开火/不封路的格作为 bottom-row-lane 站位。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makeBullet, placeEnemy, seedWorld } from '../helpers'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { bottomRowInterceptCell } from '../../src/ai/rule/goals/goal-defend'
import { bottomRowLaneThreat } from '../../src/ai/rule/goals/defend-threat'
import { tankCell } from '../../src/ai/rule/core/grid'
import { planPlayerBulletIntercept } from '../../src/ai/rule/core/bullet-intercept'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'

const TILES: string[] = []
for (let r = 0; r < GRID; r++) TILES.push('.'.repeat(GRID))

function arena(id: number, tiles = TILES): StageData {
  return { id, name: `s34-l2-t49-fixture-${id}`, tiles, enemies: ['basic'] }
}

/** t2029 真实地形（Battlement 当时已毁砖后的战场）：左出生口袋 + 底行右侧敌车。 */
const T2029_ROWS = [
  '..........................',
  '..........................',
  '..........................',
  '..........................',
  'b.b.b.bbbb......b.bbb.....',
  'b.b.b.bbbb......b.bbb.....',
  '.b.b..bbb.......b.bbbb....',
  '.b.b..bbb.......b.bbbb....',
  '..b...bb.bb...b.bbbbbb....',
  '..b...bb......b.bbbbbb....',
  '..b..b........bb.b.bbb....',
  '..b..b....b...bb.b.bbb....',
  '..b......bb.......b.bb....',
  '..b......bbb......b.bb....',
  '...b....b.bbbbb...b.bb....',
  '...b....b.bbbbb...b.bb....',
  '...bbb....bbbbbb..b.b.....',
  '..........................',
  '..........................',
  '...b.....bb.bb.bb.b.b.....',
  '....b...bb.bb.bbbb........',
  '....b...bb.bb.bbbb........',
  '....b..bb.......bbb...b...',
  '....b..bb..bbbb.bbb...b...',
  '....b......bEE............',
  '....b......bEEb...........',
]

function makeIdleScene(): {
  w: World
  p: NonNullable<World['player']>
  e: ReturnType<typeof placeEnemy>
} {
  const w = seedWorld(43895747)
  w.state = 'playing'
  w.loadStageData(arena(9949, T2029_ROWS), 0)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.baseMaxHp = 120
  w.baseHp = 120
  w.frame = 2029
  w.rules = { ...w.rules, turnCooldownMs: 200 }
  const p = w.player!
  p.x = 8 * CELL
  p.y = 24 * CELL
  p.dir = 'up'
  p.prevMoveDir = 'up'
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 263
  p.maxHp = 263
  p.lastFire = -100_000
  p.lastTurnMs = -1_000_000
  p.moving = false
  p.vx = 0
  p.vy = 0
  const e = placeEnemy(w, 22, 24, 'fast', 'left')
  e.x = 352.72
  e.y = 384
  e.vx = -1.16
  e.vy = 0
  e.moving = true
  e.hp = 45
  e.speed = 1.16
  e.lastFire = 32200
  e.nextFireInterval = 841
  return { w, p, e }
}

function defendHuntToken(e: ReturnType<typeof placeEnemy>) {
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, tankCell(e).col) + 25 * Math.min(24, tankCell(e).row),
    matchKey: matchKeyOf(e.aiState?.level, false, tankCell(e).col, tankCell(e).row),
    trackId: e.id,
    defend: true,
  }
}

function makeSurvivalCtx(over: Partial<SurvivalContext> = {}): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: { col: 15, row: 24 },
    stanceCell: { col: 15, row: 24 },
    goalType: GOAL_HUNT,
    goalTargetKind: 2,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: true,
    config: {
      baseIntercept: false,
      baseSeal: false,
      baseSealCells: 0,
      baseSealRing: 0,
      baseSealNear: 0,
      baseSealMaxRun: 0,
      huntEvade: true,
      huntEvadeClearance: 32,
      huntEvadeMinTicks: 8,
      huntEvadeMuzzle: true,
      huntEvadeMuzzleReady: 6,
      huntEvadeMuzzleCd: 45,
      huntEvadeMuzzleMode: 'any',
      huntEvadeMuzzleMinDist: 0,
      huntEvadeMuzzleCells: 8,
      huntEvadeMuzzleHold: 4,
      huntIceCommit: true,
      dodge: false,
      baseFlatFace: 0,
    },
    state: emptySurvivalState(),
    ...over,
  }
}

describe('s34-l2-t49 ① 赶往 defend 路上：一路猛冲只留远弹对消一枪', () => {
  it('基地满血（120）也不对已发出在飞敌弹做横移闪避（守卫保持旧契约）', () => {
    const w = seedWorld(101)
    w.state = 'playing'
    w.loadStageData(arena(9951), 0)
    clearArena(w)
    w.spawnQueue = []
    w.tanks = []
    w.bullets = []
    w.baseMaxHp = 120
    w.baseHp = 120
    w.frame = 100
    const p = w.player!
    p.x = 80
    p.y = 176
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.spawnTimer = 0
    p.shieldTimer = 0
    p.lastTurnMs = -1_000_000
    p.lastFire = -1_000_000
    p.speed = 1.6
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    e.x = 96
    e.y = 80
    e.lastFire = -1_000_000
    e.nextFireInterval = 800
    // 敌弹沿 x≈96..102 下行，命中前横移清不出命中框（无安全路径，plan.escape=false），
    // 但距离仍 ≥ evadeDir.minTicks：旧版 baseLow=false 时会触发横移闪避。
    w.bullets.push(makeBullet({ x: 96, y: 149, dir: 'down', speed: 4, damage: 100, ownerId: e.id }))

    const out: MoveProposal = {
      source: 'evade',
      triggered: false,
      dir: null,
      priority: 20,
      gate: 'force',
      holdTicks: 13,
      replan: false,
      cancelFire: false,
    }
    evadeProposal(out, w, p, { dir: 'right', moveSrc: 'drive' }, makeSurvivalCtx())
    expect(out.triggered).toBe(false)

    // 同一几何在非 DEFEND 段仍照常闪避（证明是回防门生效而非被别处吞掉）。
    const outHunt: MoveProposal = { ...out, triggered: false, dir: null }
    evadeProposal(
      outHunt,
      w,
      p,
      { dir: 'right', moveSrc: 'drive' },
      makeSurvivalCtx({ defendPeriod: false }),
    )
    expect(outHunt.triggered).toBe(true)
  })

  function makeInterceptController(turnBlocked: boolean, bulletX: number) {
    const w = seedWorld(102)
    w.state = 'playing'
    w.loadStageData(arena(9952), 0)
    clearArena(w)
    w.spawnQueue = []
    w.tanks = []
    w.bullets = []
    w.baseMaxHp = 120
    w.baseHp = 120
    w.frame = 200
    w.rules = { ...w.rules, turnCooldownMs: 200 }
    const p = w.player!
    p.x = 160
    p.y = 192
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.spawnTimer = 0
    p.shieldTimer = 0
    p.hp = 263
    p.maxHp = 263
    p.speed = 1.6
    p.bulletSpeed = 4
    p.damage = 105
    p.nextFireInterval = 800
    p.lastFire = -100_000
    p.lastTurnMs = turnBlocked ? w.frame * TICK_MS - 50 : -1_000_000
    p.moving = false
    p.vx = 0
    p.vy = 0
    const e = placeEnemy(w, 20, 4, 'basic', 'down')
    e.spawnTimer = 0
    e.hp = 250
    e.moving = false
    // 来袭弹从左向右沿玩家车身带飞来：对消需朝左（faceDir='left'）。
    w.bullets.push(makeBullet({ x: bulletX, y: 202, dir: 'right', speed: 4, ownerId: e.id }))
    const ctl = new GoalController(w, {
      turnDefer: false,
      huntEvade: false,
      baseIntercept: false,
      dodge: false,
      threatStep: false,
      safeEntry: false,
    } as never)
    const tok = defendHuntToken(e)
    ctl.setGoals([tok])
    ctl.refresh()
    expect(ctl.currentGoalDefend()).toBe(true)
    expect(ctl.standingAtGoal(p)).toBe(false)
    const priv = ctl as unknown as {
      committedMoveDir: 'up' | 'down' | 'left' | 'right' | null
      committedMoveSrc: string
      applyPlayerBulletIntercept(player: typeof p): boolean
      travelTurnFireDir: 'up' | 'down' | 'left' | 'right' | null
      travelTurnFireReturnDir: 'up' | 'down' | 'left' | 'right' | null
    }
    // 本拍 drive 草稿正在朝右赶路；直接验证对消接管是否改向。
    priv.committedMoveDir = 'right'
    priv.committedMoveSrc = 'drive'
    const fired = priv.applyPlayerBulletIntercept(p)
    return { w, p, ctl, priv, fired }
  }

  it('转向冷却未好：不把朝向改成对消方向把车钉住，也不空按扳机', () => {
    const { w, p, ctl, fired } = makeInterceptController(true, 100)
    const plan = planPlayerBulletIntercept(w, p)
    expect(plan).not.toBeNull()
    expect(plan!.faceDir).toBe('left')
    expect(plan!.escape).toBe(false)
    expect(fired).toBe(false)
    expect(ctl.peekMoveDirection()).toBe('right')
    expect(ctl.peekFiring()).toBe(false)
  })

  it('炮弹还远且本拍能转+开火：开一枪对消；开火后下一拍交回路径（不反向倒车）', () => {
    const { w, p, ctl, priv, fired } = makeInterceptController(false, 130)
    const plan = planPlayerBulletIntercept(w, p)
    expect(plan).not.toBeNull()
    expect(plan!.fireTick).toBeGreaterThan(0)
    expect(plan!.hitTick - plan!.fireTick).toBeGreaterThanOrEqual(2)
    expect(fired).toBe(true)
    expect(ctl.peekMoveDirection()).toBe('left')
    expect(ctl.peekFiring()).toBe(true)
    // 记录回程：下一拍起停止沿对消朝向倒车，等转向冷却回原路程方向（right）。
    expect(priv.travelTurnFireDir).toBe('left')
    expect(priv.travelTurnFireReturnDir).toBe('right')
  })

  it('炮弹已近到来不及留余量（hitTick-fireTick<2）：不接管对消，继续赶路', () => {
    const { w, p, ctl, fired } = makeInterceptController(false, 150)
    const plan = planPlayerBulletIntercept(w, p)
    expect(plan).not.toBeNull()
    expect(plan!.faceDir).toBe('left')
    expect(plan!.fireTick).toBeGreaterThan(0)
    expect(plan!.hitTick - plan!.fireTick).toBeLessThan(2)
    expect(fired).toBe(false)
    expect(ctl.peekMoveDirection()).toBe('right')
    expect(ctl.peekFiring()).toBe(false)
  })
})

describe('s34-l2-t49 ② 重生后在出生点原地发呆（退化拦截格被当成守位）', () => {
  it('bottomRowInterceptCell 退化到玩家脚下时，chooseStance 不采纳为 bottom-row-lane 守位', () => {
    const { w, p, e } = makeIdleScene()
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(true)
    const block = bottomRowInterceptCell(w, p, e, 24, true)
    expect(block).toEqual({ col: 8, row: 24 })
    expect(tankCell(p)).toEqual({ col: 8, row: 24 })

    const ctl = new GoalController(w, { turnDefer: true })
    ctl.setGoals([defendHuntToken(e)])
    const stance = ctl.chooseStance(p, e)
    expect(stance).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('bottom-row-lane')
    expect(stance).not.toEqual({ col: 8, row: 24 })
    expect(ctl.goalCell).not.toEqual({ col: 8, row: 24 })
  })

  it('闭环：重生后不再原地 HOLD，立即离开出生点赶往可开火/拦截位置', () => {
    const { w, p, e } = makeIdleScene()
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.setGoals([defendHuntToken(e)])
    const sim = new Simulation(w, ctl)
    for (let t = 0; t < 12; t++) {
      sim.tick()
      ctl.endFrame()
      w.consumeEvents()
    }
    const moved = Math.abs(p.x - 8 * CELL) + Math.abs(p.y - 24 * CELL)
    expect(moved).toBeGreaterThan(0)
    expect(ctl.goalCell).not.toBeNull()
    expect(tankCell(p)).not.toEqual({ col: 8, row: 24 })
  })
})
