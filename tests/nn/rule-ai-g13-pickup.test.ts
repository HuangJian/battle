/**
 * g13-t2000-rule-takeoff 拾取修复（2026-12-19 用户口径）：
 *   DEFEND 期 ≤4 格内的高防守价值道具（freeze/bomb/fence/EMP）安全可达时先拾取；
 *   唯一例外：基地残血一发即死 + 敌车直击基地 + 玩家在该敌车与基地之间挡枪/对枪。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import { isCriticalBaseDuel, safeDefendPickup } from '../../src/ai/rule/goal-pickup'
import { sealsLane } from '../../src/ai/rule/core/seal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9943, name: 'g13 pickup arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 34, baseMaxHp = 120): World {
  const world = seedWorld(13)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = baseMaxHp
  world.baseHp = baseHp
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

const PICKUP_OPTS = {
  pickupRadius: 8,
  pickupWide: 16,
  pickupDetour: 6,
  pickupValueBonus: 4,
  ringDanger: -1,
  shoot: false,
}

describe('g13 DEFEND 高价值防守道具优先', () => {
  it('首选站位格被敌火线擦边时，改用同道具的安全可达站位（g13 两个 EMP）', () => {
    const w = makeWorld()
    positionPlayer(w, 9, 11, 'up') // 中心 (10,12)
    // 敌车 down 火线只会擦到 (11,9) 足迹右缘（x=208 压 205..211），不会覆盖 (10,9)。
    placeEnemy(w, 12, 0, 'armor', 'down')
    // makePowerUp(10,8) 中心格 (11,9)，距玩家 4 格。
    w.powerUps.push(makePowerUp(10, 8, 'emp'))
    const got = safeDefendPickup(w, w.player!, 12, 12)
    expect(got?.type).toBe('emp')
    expect(got?.cell).toBe(10 + 25 * 9)
    expect(got?.d).toBe(4)
  })

  it('DEFEND 期 ≤4 格安全 EMP（即使 DEFEND 由远处压家敌车触发）⇒ PICKUP priority=1', () => {
    const w = makeWorld(34, 120)
    positionPlayer(w, 9, 11, 'up')
    // 直击基地的 DEFEND 威胁（远处：拆家 70+ 拍 > 4 格拾取，满足 2026-12-22 竞速口径）。
    placeEnemy(w, 12, 4, 'fast', 'down')
    placeEnemy(w, 12, 0, 'armor', 'down') // 令首选站位 (11,9) 不安全
    w.powerUps.push(makePowerUp(10, 8, 'emp'))
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(pk!.cell).toBe(10 + 25 * 9)
  })

  it('DEFEND 期（基地满血）≤4 格安全 freeze/bomb/fence/EMP ⇒ PICKUP priority=1', () => {
    const w = makeWorld(120, 120)
    positionPlayer(w, 10, 16, 'up')
    placeEnemy(w, 12, 18, 'fast', 'down')
    w.powerUps.push(makePowerUp(12, 15, 'emp')) // 中心 (13,16)，距玩家 3 格
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
  })

  it('例外：基地残血一发即死 + 敌车直击基地 + 玩家挡在敌车与基地之间 ⇒ 不先拾取', () => {
    const w = makeWorld(34, 120)
    positionPlayer(w, 11, 16, 'up') // 足迹 x=176..208 压住敌弹带 x=205..211
    const enemy = placeEnemy(w, 12, 10, 'basic', 'down')
    expect(sealsLane(w, w.player!, enemy)).toBe(true)
    expect(isCriticalBaseDuel(w, w.player!)).toBe(true)
    w.powerUps.push(makePowerUp(8, 16, 'emp')) // 中心 (9,17)，距玩家中心 (12,17) = 3
    expect(safeDefendPickup(w, w.player!, 12, 12)?.type).toBe('emp')
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND || g.type === GOAL_HUNT)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
  })

  it('例外只限“玩家在中间”：同一残血基地直击，玩家不在弹道上仍先拾取', () => {
    const w = makeWorld(34, 120)
    positionPlayer(w, 7, 16, 'up')
    const enemy = placeEnemy(w, 12, 10, 'basic', 'down')
    expect(sealsLane(w, w.player!, enemy)).toBe(false)
    expect(isCriticalBaseDuel(w, w.player!)).toBe(false)
    w.powerUps.push(makePowerUp(5, 16, 'emp')) // 中心 (6,17)，距玩家中心 (8,17) = 2
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
  })

  it('基地不是一发即死时，即使在中间对枪也仍先拾取', () => {
    const w = makeWorld(120, 120)
    positionPlayer(w, 11, 16, 'up') // 足迹 x=176..208 压住敌弹带 x=205..211
    const enemy = placeEnemy(w, 12, 10, 'basic', 'down')
    expect(sealsLane(w, w.player!, enemy)).toBe(true)
    expect(isCriticalBaseDuel(w, w.player!)).toBe(false)
    w.powerUps.push(makePowerUp(8, 16, 'emp'))
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
  })
})
