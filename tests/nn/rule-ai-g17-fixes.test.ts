/**
 * g17-t2000-rule-takeoff 两个问题的确定性回归用例（2026-12-19）：
 *   ① 0:30 西侧敌车「南下转直击」距底行 ≤4 格 ⇒ 立即去底行敌人列与基地之间的封路位，
 *      不选背/侧击；玩家尚在赶往底行、列在敌底行列与基地列之间 ⇒ 择机对消或持续压制；
 *   ② 0:19 SHOOT 期间当前拍非必中 ⇒ 优先捡 ≤4 格安全可达道具（含低价值），
 *      捡完仍符合 SHOOT 判决时回到原 SHOOT 位或就近位。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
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
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import {
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../../src/ai/rule/types'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9917, name: 'g17 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 120): World {
  const world = seedWorld(17)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // g17 接管时环墙：北墙 col12..14 与东墙 col14 仍在，西墙 col11 已空（可站 2×2 足迹）。
  for (const c of [12, 13, 14]) world.tileMap.grid[23]![c] = 'brick'
  world.tileMap.grid[24]![14] = 'brick'
  world.tileMap.grid[25]![14] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = baseHp
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

function cellIndex(col: number, row: number): number {
  return col + 25 * row
}

describe('g17 replay fixes', () => {
  it('问题1a：南下转直击距底行≤4格（满血基地）⇒ 站位去敌人列与基地之间的底行封路位', () => {
    const w = makeWorld(120)
    positionPlayer(w, 14, 15, 'down')
    const enemy = placeEnemy(w, 4, 20, 'fast', 'down')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === enemy.id)).toBe(true)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const stance = ctl.chooseStance(w.player!, enemy)
    expect(stance).not.toBeNull()
    expect(stance!.row).toBeGreaterThanOrEqual(GRID - 2)
    expect(stance!.col).toBeGreaterThanOrEqual(6)
    expect(stance!.col).toBeLessThanOrEqual(BASE_POS.col - 2)
  })

  it('问题1a：底行敌车推进后仍守基地西侧封路格，不退化回基地上方格', () => {
    const w = makeWorld(120)
    positionPlayer(w, 10, 17, 'down')
    // 敌车已在底行并横向推进到基地西侧；西侧环墙格为空（可站 2×2 足迹）。
    const enemy = placeEnemy(w, 8, 24, 'basic', 'right')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const stance = ctl.chooseStance(w.player!, enemy)
    expect(stance).not.toBeNull()
    expect(stance!.row).toBe(GRID - 2)
    expect(stance!.col).toBe(BASE_POS.col - 2)
  })

  it('问题1b：玩家列在敌底行列与基地列之间但场上无来袭弹 ⇒ 不盲射压制（2026-12-26 口径覆盖旧压制）', () => {
    const w = makeWorld(120)
    positionPlayer(w, 10, 20, 'down')
    const p = w.player!
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.bulletSpeed = 4.4666667
    p.nextFireInterval = 400
    p.lastFire = -1_000_000
    placeEnemy(w, 4, 24, 'basic', 'right') // 底行西侧、朝东推进（基地在 col12），场上无敌弹
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(10, 24) }])
    expect(ctl.getMoveDirection()).toBe('down')
    // 2026-12-26 用户方案1（s28-t16）：无真实来袭弹时不盲射封锁，留着 cooldown 击伤敌人或真正拦截。
    expect(ctl.isFiring()).toBe(false)
  })

  it('问题1b：能计算出对消拍 ⇒ 不在当前拍乱开，等到对消拍再开火', () => {
    const w = makeWorld(120)
    positionPlayer(w, 10, 20, 'down')
    const p = w.player!
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.bulletSpeed = 4.4666667
    p.nextFireInterval = 400
    p.lastFire = -1_000_000
    placeEnemy(w, 4, 24, 'basic', 'right')
    // 敌车从西侧射向基地的底行炮弹：在玩家列（x≈173）左侧，即将横穿玩家列。
    const shot = makeBullet({ x: 120, y: 397, dir: 'right', speed: 3.7, ownerKind: 'basic' })
    w.bullets.push(shot)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(10, 24) }])
    let firedAt = -1
    for (let k = 0; k < 20; k++) {
      w.frame = k
      ctl.endFrame()
      expect(ctl.getMoveDirection()).toBe('down')
      if (ctl.isFiring()) {
        firedAt = k
        break
      }
      shot.x += shot.speed
    }
    expect(firedAt).toBeGreaterThan(0)
    expect(firedAt).toBeLessThan(10)
  })

  it('问题2：SHOOT 期间当前拍非必中 ⇒ 优先捡 ≤4 格安全 mine（低价值），并保留原 SHOOT 位', () => {
    const w = makeWorld(120)
    const p = w.player!
    // g17 k=1140：玩家 top-left (331.15,192)，中心 (347.2,208)，朝左；mine top-left (384,176)，中心 (400,192)。
    p.x = 331.15
    p.y = 192
    p.dir = 'left'
    p.prevMoveDir = 'left'
    // 无当前火线的远敌（g17 k=1140 同拍布局/像素位置）。
    placeEnemy(w, 10, 0, 'basic', 'right')
    placeEnemy(w, 16, 2, 'basic', 'left')
    placeEnemy(w, 0, 4, 'basic', 'down')
    placeEnemy(w, 3, 0, 'basic', 'left')
    w.powerUps.push(makePowerUp(24, 11, 'mine'))
    const prev: GoalTokenLike[] = [
      { type: GOAL_SHOOT, targetKind: 1, cell: cellIndex(20, 12), untilFrame: 9999 },
    ]
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupValueBonus: 4,
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      prev,
    })
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(pk!.cell).toBeDefined()
    const shoot = goals.find((g) => g.type === GOAL_SHOOT)
    expect(shoot).toBeDefined()
    expect(shoot!.cell).toBe(cellIndex(20, 12))
  })

  it('问题2：当前拍开火必中（有火线）时不被低价值道具打断', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 331.15
    p.y = 192
    p.dir = 'left'
    p.prevMoveDir = 'left'
    // 玩家同排左侧有敌车 ⇒ 当前拍左向子弹必中。
    placeEnemy(w, 1, 13, 'basic', 'up')
    w.powerUps.push(makePowerUp(24, 11, 'mine'))
    const prev: GoalTokenLike[] = [
      { type: GOAL_SHOOT, targetKind: 1, cell: cellIndex(20, 12), untilFrame: 9999 },
    ]
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupValueBonus: 4,
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      prev,
    })
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(true)
  })
})
