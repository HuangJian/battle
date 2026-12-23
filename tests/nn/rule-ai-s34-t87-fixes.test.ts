/**
 * hard-s34-base-l4-t87-seed43895766 四个问题的确定性回归（2026-12-23 用户口径）：
 *   · t4839 中路防守：`mid-lane-guard` 选位后在 col12 像素偏 15px（x=207.3）站定发呆，
 *     向上炮口压到 col14 砖打不出去 ⇒ 允许对齐到守位格左上角（x=192）后对枪；
 *   · t4780 东侧 armor：守家站定、单辆非 power 对齐、玩家有真实命中解、且不躲炮弹会
 *     继续飞进自家环墙/基地 ⇒ 站住对枪/对消，不横向躲闪；
 *   · t2298 / t2480 无用转向：frozen 0.3 兜底枪在转向时会被 `refresh` 的
 *     `committedShotCanHit` 取消开火、只剩 13 拍空转 ⇒ HUNT 的 sticky / mid-lane-post
 *     追远距离 fast 时，snap 后炮口带被地形挡死则不转（其它预瞄转向保留）；
 *   · t2440 北向火线被砖挡：向东挪半格（x=344）后 col22 炮口线打通，可背击上方敌车。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { centerCell, tankCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { drive } from '../../src/ai/rule/exec/drive'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'
import { bulletAheadRingOrBase } from '../../src/ai/rule/core/seal'
import { alignedDuelShotEnemy } from '../../src/ai/rule/predict/threat'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9934, name: 's34-t87 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895766): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.14
  p.bulletSpeed = 4.5
  p.damage = 105
  p.nextFireInterval = 816
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

function huntToken(enemy: Tank, defend = false) {
  const c = centerCell(enemy)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(enemy.aiState?.level, false, c.col, c.row),
    trackId: enemy.id,
    ...(defend ? { defend: true } : {}),
  }
}

describe('s34-t87 t4839 中路防守：mid-lane-guard 像素对齐（不再站在 col12 右缘发呆）', () => {
  it('x=207.3 / y=352、col14 砖挡炮口 ⇒ 对齐到守位格左上角（left），且对齐后向上有解', () => {
    const w = makeWorld()
    const p = w.player!
    // 复刻 t4839：玩家从右侧横移进 col12 停在 x=207.3；col14 砖挡住向上炮口。
    w.tileMap.grid[16]![14] = 'brick'
    w.tileMap.grid[17]![14] = 'brick'
    w.tileMap.rebuildBaseCache()
    p.x = 207.28
    p.y = 352
    p.dir = 'left'
    const e = placeEnemy(w, 12, 0, 'armor', 'down')
    e.speed = 0.85
    e.vx = 0
    e.vy = 0.85
    e.moving = true
    e.hp = 350
    // 当前向上炮口压 col14 砖：没有射击解。
    expect(predictHitTickAt(w, p.x, p.y, p.w, p.h, p.bulletSpeed, e, 'up', true)).toBe(-1)
    const ctl = new GoalController(w, { huntPixelAlign: true })
    ctl.setGoals([huntToken(e, true)])
    const cell = ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).toBe('mid-lane-guard')
    expect(cell).toEqual({ col: BASE_POS.col, row: BASE_POS.row - 2 })
    ctl.goalCell = cell
    ctl.path = []
    ctl.replanTimer = 999
    ctl.lastCell = tankCell(p)
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.noSolRun = 20
    ctl.alignRun = 0
    const out = drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(1)
    expect(ctl.moveDir).toBe('left')
    expect(out.dir).toBe('left')
    // 对齐到 x=192（守位格左上角）后，向上炮口只覆盖 col12/13 ⇒ 能命中中路敌车。
    expect(
      predictHitTickAt(w, BASE_POS.col * CELL, 352, p.w, p.h, p.bulletSpeed, e, 'up', true),
    ).toBeGreaterThan(0)
  })
})

describe('s34-t87 t4780 守家站定对枪：躲开会打进环墙/基地 ⇒ 不横向躲闪', () => {
  function duelSetup(): { w: World; p: Tank; e: Tank; out: MoveProposal; ctx: SurvivalContext } {
    const w = makeWorld()
    // 右侧环墙砖 (14,24) 仍在：t4780 敌弹穿过去会打掉它。
    w.tileMap.grid[24]![14] = 'brick'
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    p.x = 256
    p.y = 368
    p.dir = 'right'
    p.nextFireInterval = 816
    // 刚开过火 ~700ms：冷却还剩约 7 拍，足够赶在来袭弹到达前对消。
    p.lastFire = w.frame * TICK_MS - 700
    const e = placeEnemy(w, 23, 23, 'armor', 'left')
    e.x = 381.4
    e.y = 368
    e.dir = 'left'
    e.kind = 'armor'
    e.speed = 0.9
    e.vx = -0.9
    e.vy = 0
    e.moving = true
    e.hp = 35
    w.bullets.push(
      makeBullet({
        x: 375.6,
        y: 381,
        w: 6,
        h: 6,
        dir: 'left',
        speed: 3.7,
        allegiance: 'enemy',
        isPlayer: false,
        ownerId: e.id,
        alive: true,
      }),
    )
    const config = {
      baseIntercept: false,
      baseSeal: false,
      baseSealCells: 6,
      baseSealRing: 0,
      baseSealNear: 0,
      baseSealMaxRun: 0,
      huntEvade: true,
      huntEvadeClearance: 32,
      huntEvadeMinTicks: 8,
      huntEvadeMuzzle: false,
      huntEvadeMuzzleReady: 6,
      huntEvadeMuzzleCd: 45,
      huntEvadeMuzzleMode: 'any' as const,
      huntEvadeMuzzleMinDist: 0,
      huntEvadeMuzzleCells: 8,
      huntEvadeMuzzleHold: 4,
      huntIceCommit: false,
      dodge: false,
      baseFlatFace: 0,
    }
    const ctx: SurvivalContext = {
      firing: false,
      opfireFired: false,
      turnFireDir: null,
      carveCell: null,
      goalCell: { col: 16, row: 23 },
      stanceCell: { col: 16, row: 23 },
      goalType: GOAL_HUNT,
      goalTargetKind: 2,
      standingAtGoal: true,
      baseFallbackActive: false,
      fenceActive: false,
      defendPeriod: true,
      config: config as SurvivalContext['config'],
      state: emptySurvivalState(),
    }
    const out: MoveProposal = {
      source: 'evade',
      triggered: false,
      dir: null,
      priority: 20,
      gate: 'force',
      holdTicks: 0,
      replan: false,
      cancelFire: false,
    }
    return { w, p, e, out, ctx }
  }

  it('t4780 几何：单非 power 对齐 + live 命中解 + 来袭弹会进环墙 ⇒ 站定不躲', () => {
    const { w, p, e, out, ctx } = duelSetup()
    expect(alignedDuelShotEnemy(w, p)).toBe(e)
    expect(bulletAheadRingOrBase(w, w.bullets[0]!)).toBe(true)
    evadeProposal(out, w, p, { dir: null, moveSrc: '' }, ctx)
    expect(out.triggered).toBe(false)
    expect(out.dir).toBeNull()
  })

  it('对照：来袭弹中途被非环墙砖挡住（不威胁环墙/基地）⇒ 仍照常横向躲闪', () => {
    const { w, p, out, ctx } = duelSetup()
    // 在弹道前方（环墙之前）放一块普通砖（非环墙格）：这发打不到环墙/基地。
    w.tileMap.grid[24]![15] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(bulletAheadRingOrBase(w, w.bullets[0]!)).toBe(false)
    evadeProposal(out, w, p, { dir: null, moveSrc: '' }, ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('up')
  })
})

describe('s34-t87 t2298 / t2480 无用转向：snap 后无 frozen 线的兜底转向不起转', () => {
  it('t2298：y=307.1 转向右会 snap 到 y=304、炮口带跨 row19 砖被挡 ⇒ tryDirectFire 不转右', () => {
    const w = makeWorld()
    const p = w.player!
    // 实际 T2298：玩家沿 row20 下行在 y≈307；向右转时引擎把 y snap 到 304，
    // 6px 弹带从 row20 跨界到 row19，被 row19 的砖挡住。
    w.tileMap.grid[19]![20] = 'brick'
    w.tileMap.rebuildBaseCache()
    p.x = 256
    p.y = 307.1
    p.dir = 'down'
    const e = placeEnemy(w, 24, 19, 'fast', 'down')
    e.x = 384
    e.y = 312.7
    e.speed = 1.2
    e.vx = 0
    e.vy = 1.2
    e.moving = true
    e.hp = 150
    // 转向前的像素位置右向有 frozen 解（row20 弹带畅通）；snap 后（y=304）被砖挡。
    expect(
      predictHitTickAt(w, p.x, p.y, p.w, p.h, p.bulletSpeed, e, 'right', true),
    ).toBeGreaterThan(0)
    expect(predictHitTickAt(w, p.x, 304, p.w, p.h, p.bulletSpeed, e, 'right', true)).toBe(-1)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    ctl.path = ['down', 'right', 'right']
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.moveDir).toBeNull()
    expect(ctl.fireAimDir).toBeNull()
  })

  it('对照：snap 后仍有 frozen 火线（开阔地）⇒ 保留预瞄转向（不过度收紧）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 256
    p.y = 307.1
    p.dir = 'down'
    const e = placeEnemy(w, 24, 19, 'fast', 'down')
    e.x = 384
    e.y = 312.7
    e.speed = 1.2
    e.vx = 0
    e.vy = 1.2
    e.moving = true
    e.hp = 150
    expect(
      predictHitTickAt(w, p.x, 304, p.w, p.h, p.bulletSpeed, e, 'right', true),
    ).toBeGreaterThan(0)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    ctl.path = ['down', 'right', 'right']
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.moveDir).toBe('right')
    expect(ctl.fireAimDir).toBe('right')
  })

  it('t2480：右移 3px 后上向炮口线打通、但上方敌车只有 frozen 兜底（匀速追不上）⇒ 不转上卡住右移', () => {
    const w = makeWorld()
    const p = w.player!
    // col21 是砖墙（x336..352），玩家 x=339.4 时向上炮口从 x352.4 起已进 col22 ⇒ 墙不挡。
    for (let r = 12; r <= 15; r++) w.tileMap.grid[r]![21] = 'brick'
    w.tileMap.rebuildBaseCache()
    p.x = 339.4
    p.y = 304
    p.dir = 'right'
    const tracked = placeEnemy(w, 24, 15, 'fast', 'up')
    tracked.x = 384
    tracked.y = 243.8
    tracked.speed = 1.2
    tracked.vx = 0
    tracked.vy = -1.2
    tracked.moving = true
    tracked.hp = 45
    const above = placeEnemy(w, 22, 2, 'fast', 'up')
    above.x = 352
    above.y = 39.9
    above.speed = 1.2
    above.vx = 0
    above.vy = -1.2
    above.moving = true
    above.hp = 45
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(tracked)])
    ctl.path = ['right', 'up', 'up']
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.moveDir).toBeNull()
    expect(ctl.fireAimDir).toBeNull()
  })
})

describe('s34-t87 t2440 北向火线被砖挡：向东半格后 col22 有完整背击火线', () => {
  it('x=336 向上被 col21 砖挡；x=344（东移半格）向上对 col22 敌车有完整命中解', () => {
    const w = makeWorld()
    const p = w.player!
    // 复刻 T2440 的 col21 砖墙（rows12..15）。
    for (let r = 12; r <= 15; r++) w.tileMap.grid[r]![21] = 'brick'
    w.tileMap.rebuildBaseCache()
    p.x = 336
    p.y = 340
    p.dir = 'up'
    // 上方 col22 的 fast（HP45，朝北）：x352..384。
    const e = placeEnemy(w, 22, 5, 'fast', 'up')
    e.x = 352
    e.y = 84.2
    e.speed = 1.2
    e.vx = 0
    e.vy = -1.2
    e.moving = true
    e.hp = 45
    expect(predictHitTickAt(w, 336, 340, p.w, p.h, p.bulletSpeed, e, 'up', true)).toBe(-1)
    expect(predictHitTickAt(w, 344, 340, p.w, p.h, p.bulletSpeed, e, 'up', true)).toBeGreaterThan(0)
  })
})
