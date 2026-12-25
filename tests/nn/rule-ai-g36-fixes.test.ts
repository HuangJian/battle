/**
 * g36-t2000-rule-takeoff 三个问题的确定性回归（2026-12-17 用户口径）：
 *   ① 有南下转直击敌车（downLaneFiringThreat）时：不进入 SHOOT、主 HUNT 优先它、
 *      不捡非高防守价值道具（DEFEND 期只捡安全可达且 ≤12 格的 freeze/bomb/fence/emp）。
 *   ② DEFEND 期只捡安全可达且 ≤12 格的高防守价值道具（star 等中价值不捡）。
 *   ③ 玩家与目标敌车错开半行、能击中且不自毁环墙（敌弹被环墙挡住）⇒ 保持当前格，
 *      且路径/开火不得拆自家环墙砖。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import {
  clearArena,
  makeBullet,
  makePowerUp,
  placeEnemy,
  positionPlayer,
  seedWorld,
} from '../helpers'
import { Simulation } from '../../src/game/Simulation'
import { RING_CELLS } from '../../src/utils/base-ring'
import { vertexForCell } from '../../src/ai/rule/freeze'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule/types'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell, ownBaseBlocked, tankCell, tankLaneCoversCell } from '../../src/ai/rule/grid'
import { predictHitTick } from '../../src/ai/rule/shot-model'
import { downLaneFiringThreat, hasOtherDefendThreat } from '../../src/ai/rule/defend-threat'
import {
  closeAlignedDuelEnemy,
  deadEndReverseDir,
  landingEntrySafeDelay,
} from '../../src/ai/rule/predict/threat'
import { southLandingCell, southLandingDuelCell } from '../../src/ai/rule/goals/south-lane'
import { safeDefendPickup } from '../../src/ai/rule/goal-pickup'
import { chooseAim } from '../../src/ai/rule/pathing'
import type { Cell } from '../../src/utils/pathfind'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9936, name: 'g36 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(36)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  // 与 g36 接管点（hard 难度 baseHp=70/120）同口径：南下紧迫威胁门要求基地已受损且 ≤70。
  world.baseMaxHp = 120
  world.baseHp = 70
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 3 * CELL
  p.y = 20 * CELL
  p.dir = 'up'
  p.nextFireInterval = 400
  p.lastFire = -9999
  return world
}

function addRingBricks(world: World): void {
  for (const c of RING_CELLS) world.tileMap.grid[c.row]![c.col] = 'brick'
  world.tileMap.rebuildBaseCache()
}

const SHOOT_OPTS = {
  shoot: true,
  shootStand: true,
  shootAfterTick: 0,
  shootEndgameOff: 0,
  shootQuietBase: 12,
  shootStandMaxBase: 16,
  shootPressureMax: 0,
  shootPressureBand: 40,
}

describe('g36 ① 南下转直击敌车：不进 SHOOT、主 HUNT 优先、拾取收口', () => {
  it('有南下转直击敌车 ⇒ 不出 SHOOT，主 HUNT 指向它', () => {
    const w = makeWorld()
    // col 6 朝下：一路到底行无钢、底行向右可直达基地 ⇒ downLaneFiringThreat
    const south = placeEnemy(w, 6, 5, 'basic', 'down')
    expect(downLaneFiringThreat(w, south)).toBe(true)
    const goals = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    expect(goals.map((g) => g.type)).not.toContain(GOAL_SHOOT)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(south.id)
  })

  it('南下转直击敌车存在时：star 不捡、≤12 格安全 bomb 可捡（priority=1）', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 5, 'basic', 'down')
    w.powerUps.push(makePowerUp(4, 18, 'star')) // 距玩家 4 格（中价值）
    const noBomb = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    expect(noBomb.map((g) => g.type)).not.toContain(GOAL_PICKUP)
    w.powerUps.push(makePowerUp(1, 17, 'bomb'))
    const withBomb = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    const pk = withBomb.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
    expect(pk?.cell).toBe(vertexForCell(w, 2, 18))
  })
})

describe('g36 ② DEFEND 期只捡安全可达且 ≤12 格的高防守价值道具', () => {
  it('safeDefendPickup：只收 freeze/bomb/fence/emp；star 不收；>12 格不收；敌火线路径不收', () => {
    const w = makeWorld()
    const p = w.player!
    w.powerUps.push(makePowerUp(4, 18, 'star'))
    expect(safeDefendPickup(w, p, 12, 12)).toBeNull()
    w.powerUps.push(makePowerUp(4, 17, 'bomb'))
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('bomb')
    // 13 格外 freeze 不在半径内
    w.powerUps.push(makePowerUp(4, 7, 'freeze'))
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('bomb')
    // 安全路径被敌车炮口覆盖 ⇒ 拒绝：把 bomb 放进敌车向下的火线列
    const w2 = makeWorld()
    const p2 = w2.player!
    placeEnemy(w2, 4, 5, 'basic', 'down')
    w2.powerUps.push(makePowerUp(4, 19, 'bomb'))
    expect(safeDefendPickup(w2, p2, 12, 12)).toBeNull()
  })

  it('时间预测安全门：出生闪烁期敌车落地后火线覆盖路线 ⇒ 拒绝；离开/转向后允许', () => {
    const w = makeWorld()
    const p = w.player!
    w.powerUps.push(makePowerUp(1, 16, 'bomb')) // 中心 (2,17)，距玩家 6 格
    const e = placeEnemy(w, 6, 17, 'basic', 'left')
    e.spawnTimer = 500 // ~30 拍后落地；落地后朝左火线覆盖路线 row 17/18
    expect(safeDefendPickup(w, p, 12, 12)).toBeNull()
    e.dir = 'up'
    e.y = 2 * CELL
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('bomb')
  })

  it('DEFEND 期：star 不进 PICKUP；bomb 进 PICKUP 且 priority=1', () => {
    const w = makeWorld()
    // 基地裸奔弹道上的车（(12,0) 朝下）⇒ DEFEND（拆家 90+ 拍 > 5 格拾取，满足 2026-12-22 竞速口径）
    const enemy = placeEnemy(w, 12, 0, 'fast', 'down')
    w.powerUps.push(makePowerUp(4, 18, 'star'))
    const starOnly = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    expect(starOnly.map((g) => g.type)).toContain(GOAL_DEFEND)
    expect(starOnly.map((g) => g.type)).not.toContain(GOAL_PICKUP)
    expect(starOnly.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(enemy.id)
    w.powerUps.push(makePowerUp(1, 17, 'bomb'))
    const withBomb = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    const pk = withBomb.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
    expect(pk?.cell).toBe(vertexForCell(w, 2, 18))
  })
})

describe('g36 ③ 错开半行原地输出 + 不自毁环墙', () => {
  it('当前格能安全命中（敌弹被环墙挡住）⇒ chooseStance 保持当前格；下移一行会打环墙', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    p.x = 98
    p.y = 336
    p.dir = 'right'
    const enemy = placeEnemy(w, 21, 22, 'basic', 'left')
    enemy.x = 341
    enemy.y = 352
    enemy.vx = -1.04
    enemy.vy = 0
    enemy.spawnTimer = 0
    // 当前格能打中敌车；弹道不撞环墙
    expect(predictHitTick(w, p, p.bulletSpeed, enemy, 'right', false) >= 0).toBe(true)
    expect(ownBaseBlocked(w, p, 'right')).toBe(false)
    // 敌车朝左的炮火被环墙（row 23）挡住打不到玩家
    expect(predictHitTick(w, enemy, enemy.bulletSpeed, p, 'left', true) >= 0).toBe(false)

    const ctl = new GoalController(w, {})
    const ec = centerCell(enemy)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(enemy.aiState?.level, false, ec.col, ec.row),
        trackId: enemy.id,
        defend: true,
      },
    ])
    expect(ctl.chooseStance(p, enemy)).toEqual(tankCell(p))

    // 下移一行（y=352）后炮口进 row 23 ⇒ 会打环墙（不应原地输出）
    p.y = 352
    expect(ownBaseBlocked(w, p, 'right')).toBe(true)
    const hold = ctl.chooseStance(p, enemy)
    expect(hold === null || hold.col !== tankCell(p).col || hold.row !== tankCell(p).row).toBe(true)
  })

  it('tankLaneCoversCell：6px 弹丸带跨 row22/23，环墙砖挡住才算安全；无环墙则覆盖', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    p.x = 98
    p.y = 336
    // 敌车 (341,352) 朝左：弹丸带 y=365..371 跨 row22/23，被 row23 环墙砖挡住
    expect(tankLaneCoversCell(w, 341, 352, 32, 32, 'left', { col: 7, row: 22 })).toBe(false)
    for (const c of RING_CELLS) {
      if (c.row === 23) w.tileMap.grid[c.row]![c.col] = 'empty'
    }
    w.tileMap.rebuildBaseCache()
    expect(tankLaneCoversCell(w, 341, 352, 32, 32, 'left', { col: 7, row: 22 })).toBe(true)
  })

  it('原地守位不硬性保持：有其它更紧急基地威胁 / 敌弹没被挡住 ⇒ 不返回当前格', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    p.x = 98
    p.y = 336
    p.dir = 'right'
    const enemy = placeEnemy(w, 21, 22, 'basic', 'left')
    enemy.x = 341
    enemy.y = 352
    enemy.vx = -1.04
    enemy.vy = 0
    enemy.spawnTimer = 0
    const ctl = new GoalController(w, {})
    const ec = centerCell(enemy)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(enemy.aiState?.level, false, ec.col, ec.row),
        trackId: enemy.id,
        defend: true,
      },
    ])
    expect(ctl.chooseStance(p, enemy)).toEqual(tankCell(p))
    // 另一辆敌车已能直射基地/环墙 ⇒ 不原地守（交回常规站位/目标层）
    placeEnemy(w, 12, 18, 'fast', 'down')
    const other = ctl.chooseStance(p, enemy)
    expect(other).not.toEqual(tankCell(p))
    // 没有环墙遮挡（敌弹能打到玩家）⇒ 不原地守
    const w2 = makeWorld()
    const p2 = w2.player!
    p2.x = 98
    p2.y = 336
    const e2 = placeEnemy(w2, 21, 22, 'basic', 'left')
    e2.x = 341
    e2.y = 352
    e2.vx = -1.04
    e2.vy = 0
    e2.spawnTimer = 0
    const ctl2 = new GoalController(w2, {})
    ctl2.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(e2.aiState?.level, false, ec.col, ec.row),
        trackId: e2.id,
        defend: true,
      },
    ])
    expect(ctl2.chooseStance(p2, e2)).not.toEqual(tankCell(p2))
  })

  it('ownBaseBlocked：敌车挡在环墙前 ⇒ 不算自伤；A* 路径不穿活环墙砖', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    // 玩家 (12,19) 朝下：环墙在 row 23；敌车挡在 row 21 先挨弹 ⇒ 允许开火
    p.x = 12 * CELL
    p.y = 19 * CELL
    p.dir = 'down'
    expect(ownBaseBlocked(w, p, 'down')).toBe(true)
    const blocker = placeEnemy(w, 12, 21, 'basic', 'up')
    blocker.spawnTimer = 0
    expect(ownBaseBlocked(w, p, 'down')).toBe(false)

    // 路径：从 (12,20) 到 (18,23) 不得穿过环墙砖所在 2×2 足迹
    const from: Cell = { col: 12, row: 20 }
    const to: Cell = { col: 18, row: 23 }
    const path = chooseAim(w, from, to, false, true, null, null)
    expect(path).not.toBeNull()
    let c = from.col
    let r = from.row
    const ringSet = new Set(RING_CELLS.map((x) => x.col + ',' + x.row))
    for (const d of path!) {
      if (d === 'left') c -= 1
      else if (d === 'right') c += 1
      else if (d === 'up') r -= 1
      else r += 1
      for (let dr = 0; dr <= 1; dr++) {
        for (let dc = 0; dc <= 1; dc++) {
          expect(ringSet.has(c + dc + ',' + (r + dr))).toBe(false)
        }
      }
    }
  })
})

describe('g36 ④ 0:17 近距行列对齐对枪 + 开火/转弯顺序', () => {
  it('closeAlignedDuelEnemy：炮口压着玩家 + 行列对齐 + 间隙≤3格 ⇒ 命中；背向/错开半格/太远 ⇒ null', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 16, 'up')
    const e = placeEnemy(w, 13, 16, 'basic', 'left')
    expect(closeAlignedDuelEnemy(w, p)).toBe(e)
    e.dir = 'right'
    expect(closeAlignedDuelEnemy(w, p)).toBeNull()
    e.dir = 'left'
    p.y = 256 + 8
    expect(closeAlignedDuelEnemy(w, p)).toBeNull()
    p.y = 256
    e.x = 10 * CELL + 32 + 3 * CELL + 1
    expect(closeAlignedDuelEnemy(w, p)).toBeNull()
  })

  it('近距对齐且被敌车炮口对着：优先转向开火对枪（right），不被横向脱离覆盖，子弹沿 right 打出', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 16, 'up')
    p.nextFireInterval = 400
    p.lastFire = -9999
    const e = placeEnemy(w, 13, 16, 'basic', 'left')
    e.lastFire = -9999
    const ctl = new GoalController(w, { replanEvery: 30 })
    const ec = centerCell(e)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(e.aiState?.level, false, ec.col, ec.row),
        trackId: e.id,
      },
    ])
    const sim = new Simulation(w, ctl)
    sim.tick()
    ctl.endFrame()
    expect(ctl.getMoveDirection()).toBe('right')
    expect(ctl.isFiring()).toBe(true)
    const pb = w.bullets.find((b) => b.alive && b.isPlayer)
    expect(pb?.dir).toBe('right')
  })
})

describe('g36 ⑤ 0:13 敌车直行至死胡同 ⇒ 预测回头、北移对齐行后对枪', () => {
  function deadEndArena(w: World): void {
    const tm = w.tileMap
    for (const r of [21, 24]) {
      for (const c of [2, 3]) tm.grid[r]![c] = 'steel'
    }
    for (const r of [22, 23]) {
      tm.grid[r]![0] = 'steel'
      tm.grid[r]![1] = 'steel'
    }
  }

  it('deadEndReverseDir：直行撞墙且上下被封 ⇒ 预测回头方向；开阔地直行 ⇒ null', () => {
    const w = makeWorld()
    deadEndArena(w)
    const e = placeEnemy(w, 2, 22, 'armor', 'left')
    e.x = 34
    e.y = 352
    e.vx = -0.82
    e.vy = 0
    e.moving = true
    expect(deadEndReverseDir(w, e, 6)).toBe('right')
    const e2 = placeEnemy(w, 15, 22, 'armor', 'left')
    e2.x = 15 * CELL
    e2.y = 352
    e2.vx = -0.82
    e2.vy = 0
    e2.moving = true
    expect(deadEndReverseDir(w, e2, 6)).toBeNull()
  })

  it('敌车撞死胡同回头前：玩家先北移对齐其行（y=352），再对枪压制并击杀', () => {
    const w = makeWorld()
    deadEndArena(w)
    const p = w.player!
    p.x = 127
    p.y = 368
    p.dir = 'left'
    p.hp = 200
    p.nextFireInterval = 400
    p.lastFire = -9999
    const e = placeEnemy(w, 2, 22, 'armor', 'left')
    e.x = 34
    e.y = 352
    e.vx = -0.82
    e.vy = 0
    e.moving = true
    e.hp = 35
    e.speed = 0.82
    const ctl = new GoalController(w, { replanEvery: 30 })
    const ec = centerCell(e)
    ctl.setGoals([
      // 0:13 发生在回防（DEFEND）语境：死胡同回头对枪只在 DEFEND 期触发。
      { type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 },
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(e.aiState?.level, false, ec.col, ec.row),
        trackId: e.id,
        defend: true,
      },
    ])
    const sim = new Simulation(w, ctl)
    let aligned = false
    let firedLeft = false
    for (let t = 0; t < 180 && w.state === 'playing'; t++) {
      sim.tick()
      ctl.endFrame()
      w.consumeEvents()
      if (Math.abs(p.y - e.y) <= 2) aligned = true
      if (w.bullets.some((b) => b.alive && b.isPlayer && b.dir === 'left')) firedLeft = true
      if (!e.alive) break
    }
    expect(aligned).toBe(true)
    expect(firedLeft).toBe(true)
    expect(e.alive).toBe(false)
    expect(p.alive).toBe(true)
  })
})

describe('g36 ⑥ 0:08 底行对枪落点与 10 拍安全切入时机', () => {
  it('southLandingCell：南下转直击敌车到底行落点；非南下/非直击 ⇒ -1', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 10, 16, 'armor', 'down')
    e.vy = e.speed
    e.vx = 0
    expect(southLandingCell(w, e)).toBe(10 + 25 * (GRID - 2))
    e.dir = 'left'
    expect(southLandingCell(w, e)).toBe(-1)
  })

  it('southLandingDuelCell：玩家在底行且比敌车快进落点、无其它 defend target ⇒ 返回落点；否则 -1', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 128
    p.y = 368
    const e = placeEnemy(w, 10, 16, 'armor', 'down')
    e.vy = e.speed
    e.vx = 0
    expect(southLandingDuelCell(w, p, e)).toBe(10 + 25 * (GRID - 2))
    // 玩家不在底行 ⇒ -1
    p.y = 200
    expect(southLandingDuelCell(w, p, e)).toBe(-1)
    p.y = 368
    // 有其它 defend target（底行朝基地方向的敌车）⇒ -1
    const other = placeEnemy(w, 12, 22, 'fast', 'down')
    other.vy = other.speed
    expect(hasOtherDefendThreat(w, e.id)).toBe(true)
    expect(southLandingDuelCell(w, p, e)).toBe(-1)
    // 其它 defend target 移除 ⇒ 恢复
    w.tanks = w.tanks.filter((t) => t !== other)
    expect(southLandingDuelCell(w, p, e)).toBe(10 + 25 * (GRID - 2))
  })

  it('landingEntrySafeDelay：无威胁 ⇒ 0；在飞弹即将穿过落点 ⇒ 延迟到其离开后的安全拍', () => {
    const w = makeWorld()
    const p = w.player!
    expect(landingEntrySafeDelay(w, p, 10, GRID - 2, 10)).toBe(0)
    // 落点 (10,24) 足迹 x=160..192,y=384..416；在飞弹 y=390..396 向下，t=1..6 穿过落点
    w.bullets.push(makeBullet({ x: 173, y: 390, dir: 'down', speed: 4, alive: true }))
    const d = landingEntrySafeDelay(w, p, 10, GRID - 2, 10)
    expect(d).toBeGreaterThan(0)
    expect(d).toBeLessThanOrEqual(9)
  })

  it('底行对枪落点：仅在 south-intercept 持续抖动（≥24 拍且朝向翻转）后才接管', () => {
    const w = makeWorld()
    w.frame = 100
    const p = w.player!
    p.x = 128
    p.y = 368
    p.dir = 'right'
    const e = placeEnemy(w, 10, 16, 'armor', 'down')
    e.vy = e.speed
    e.vx = 0
    const ctl = new GoalController(w)
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    // 非 south-intercept：不接管（走常规站位链）
    ctl.chooseStance(p, e)
    expect(st.lastStrategy).not.toBe('south-landing-duel')
    // 抖动不足 24 拍：不接管
    st.lastStrategy = 'south-intercept'
    st.southInterceptSince = w.frame - 10
    st.southInterceptDir = 'right'
    st.southInterceptFlips = 1
    ctl.chooseStance(p, e)
    expect(st.lastStrategy).not.toBe('south-landing-duel')
    // 原地干站、朝向未翻转：不接管
    st.lastStrategy = 'south-intercept'
    st.southInterceptSince = w.frame - 40
    st.southInterceptDir = 'right'
    st.southInterceptFlips = 0
    ctl.chooseStance(p, e)
    expect(st.lastStrategy).not.toBe('south-landing-duel')
    // 持续抖动（≥24 拍 + 朝向翻转）：接管，落点 (10,24)
    st.lastStrategy = 'south-intercept'
    st.southInterceptSince = w.frame - 40
    st.southInterceptDir = 'left'
    st.southInterceptFlips = 0
    const cell = ctl.chooseStance(p, e)
    expect(st.lastStrategy).toBe('south-landing-duel')
    expect(cell).toEqual({ col: 10, row: GRID - 2 })
  })

  it('底行对枪落点：玩家进入 (10,24) 并转向北对枪开火', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 128
    p.y = 368
    p.dir = 'right'
    p.hp = 163
    p.nextFireInterval = 400
    p.lastFire = -9999
    const e = placeEnemy(w, 10, 16, 'armor', 'down')
    e.vy = e.speed
    e.vx = 0
    e.hp = 35
    // 敌车本段不还击：测试聚焦「进落点 → 转北对枪开火」，避免途中被火线弹反复压住。
    e.nextFireInterval = 100000
    const ctl = new GoalController(w, { replanEvery: 30 })
    const ec = centerCell(e)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(e.aiState?.level, false, ec.col, ec.row),
        trackId: e.id,
      },
    ])
    // 抖动前置（g36 0:08）：玩家已在 south-intercept 底行来回横移 ≥24 拍且朝向翻转过。
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    st.lastStrategy = 'south-intercept'
    st.southInterceptSince = w.frame - 30
    st.southInterceptDir = 'left'
    st.southInterceptFlips = 1
    const sim = new Simulation(w, ctl)
    let reached = false
    let firedUp = false
    for (let t = 0; t < 180 && w.state === 'playing'; t++) {
      sim.tick()
      ctl.endFrame()
      w.consumeEvents()
      const tc = tankCell(p)
      if (tc.col === 10 && tc.row === GRID - 2) reached = true
      if (w.bullets.some((b) => b.alive && b.isPlayer && b.dir === 'up')) firedUp = true
      if (!e.alive) break
    }
    expect(reached).toBe(true)
    expect(firedUp).toBe(true)
    expect(e.alive).toBe(false)
  })
})
