/**
 * g24-t2500-rule-takeoff 0:15 / 0:34 拾取问题的确定性回归用例（2026-12-21）：
 *   用户口径：
 *     · 低价值道具也是有用的道具，当基地无威胁时，不算太远的道具应捡尽捡；
 *     · 特别地，敌人都在北半区、中路未被打穿 ⇒ 下半区出现的道具都应捡掉，
 *       此时 PICKUP 优先级高于 SHOOT 与 HUNT。
 *   录像两处：0:15 k≈900 玩家在底行、mine 两格外；0:34 k≈2040 玩家在 (6,16)、
 *   mine 在 (6,20) 两格外；两处敌人都在北半区（中心行 < 13）、环墙/基地列未被打穿。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT, type GoalTokenLike } from '../../src/ai/rule/types'
import {
  allEnemiesNorthHalf,
  midLaneIntact,
  nearestLowerHalfPickup,
} from '../../src/ai/rule/goals/goal-pickup'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9954, name: 'g24-t2500 pickup arena', tiles, enemies: ['basic'] }
}

/** 基地环墙完整（row23 c11..14 + row24/25 c11/c14）的空场地；模拟 Frozen Field 未打穿中路。 */
function makeWorld(): World {
  const world = seedWorld(24)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  for (const c of [11, 12, 13, 14]) world.tileMap.grid[23]![c] = 'brick'
  world.tileMap.grid[24]![11] = 'brick'
  world.tileMap.grid[24]![14] = 'brick'
  world.tileMap.grid[25]![11] = 'brick'
  world.tileMap.grid[25]![14] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 20
  world.enemiesRemaining = 20
  world.baseMaxHp = 120
  world.baseHp = 84
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

const PICKUP_OPTS = {
  pickupRadius: 8,
  pickupFirstRadius: 6,
  pickupWide: 16,
  pickupDetour: 6,
  pickupValueBonus: 4,
  ringDanger: -1,
  shoot: true,
  shootAfterTick: 0,
}

function firstIndex(goals: readonly GoalTokenLike[], type: number): number {
  return goals.findIndex((g) => g.type === type)
}

describe('g24-t2500 低价值道具与下半区全拾取', () => {
  it('0:15 场景：敌人全北半区 + 中路未打穿 + 底行两格外 mine ⇒ PICKUP priority=1 排最前', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 23, 'left') // 中心 (7,24)
    placeEnemy(w, 11, 8, 'fast', 'right') // 北半区
    placeEnemy(w, 15, 8, 'fast', 'left')
    w.powerUps.push(makePowerUp(2, 24, 'mine')) // 中心 (3,25)，两格空列 (4,5)
    expect(allEnemiesNorthHalf(w)).toBe(true)
    expect(midLaneIntact(w)).toBe(true)
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
  })

  it('0:34 场景：玩家 (6,16) 与 mine@(6,20) 两格外、非去目标顺路 ⇒ 全敌北半区 + 中路未打穿 ⇒ PICKUP priority=1 压过 SHOOT/HUNT', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 16, 'left') // 中心 (7,17)
    placeEnemy(w, 8, 8, 'armor', 'right') // 中心 (9,9) 北半区
    placeEnemy(w, 1, 8, 'armor', 'left')
    placeEnemy(w, 23, 8, 'armor', 'left')
    w.powerUps.push(makePowerUp(6, 20, 'mine')) // 中心 (7,21)，空行 (18,19)
    expect(allEnemiesNorthHalf(w)).toBe(true)
    expect(midLaneIntact(w)).toBe(true)
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
    if (firstIndex(goals, GOAL_HUNT) >= 0) {
      expect(firstIndex(goals, GOAL_PICKUP)).toBeLessThan(firstIndex(goals, GOAL_HUNT))
    }
    if (firstIndex(goals, GOAL_SHOOT) >= 0) {
      expect(firstIndex(goals, GOAL_PICKUP)).toBeLessThan(firstIndex(goals, GOAL_SHOOT))
    }
  })

  it('中路已打穿（基地两列 row23 砖被打掉、敌车朝下可直击基地）⇒ 不触发下半区全拾取', () => {
    const w = makeWorld()
    worldRemoveMidWalls(w)
    positionPlayer(w, 6, 16, 'left')
    placeEnemy(w, 12, 8, 'basic', 'down')
    w.powerUps.push(makePowerUp(6, 20, 'mine'))
    expect(allEnemiesNorthHalf(w)).toBe(true)
    expect(midLaneIntact(w)).toBe(false)
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority ?? 0).toBe(0)
  })

  it('敌车进入下半区（中心行 ≥ 13）⇒ 不触发下半区全拾取', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 16, 'left')
    placeEnemy(w, 4, 12, 'basic', 'right') // 中心 (5,13) 下半区
    // 2026-12-24 起基地安全时低价值半径 5→8：这里放 d=9（超出新半径），
    // 仍验证「不在下半区全拾取窗口 ⇒ 不因窗口升 priority」。
    w.powerUps.push(makePowerUp(6, 25, 'mine')) // 中心 (7,25)，d=9（超出 8 格近邻）
    expect(allEnemiesNorthHalf(w)).toBe(false)
    expect(midLaneIntact(w)).toBe(true)
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeUndefined()
  })

  it('基地无威胁时，北半区近邻低价值 mine（不在去 HUNT 目标的顺路上）也捡：低价值不是「顺路才捡」', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 14, 'right') // 中心 (7,15)
    placeEnemy(w, 0, 10, 'basic', 'left') // 中心 (1,11)，基地无威胁
    w.powerUps.push(makePowerUp(8, 11, 'mine')) // 中心 (9,12)，北半区、不在去敌车顺路上
    const goals = inferGoals(w, PICKUP_OPTS)
    // 可能同时存在 SHOOT 分支的 p1 同道具拾取位；断言低价值自由拾取确实选中该 mine。
    expect(goals.some((g) => g.type === GOAL_PICKUP && g.cell === 12 * 25 + 9)).toBe(true)
  })

  it('基地残血（<70%）或玩家在北半区 ⇒ 下半区道具不升 priority=1', () => {
    // 0:15 几何（defendPick 分支常规只认防守高价值道具，mine 不属于）
    const w = makeWorld()
    w.baseHp = 70 // 58% < 70%：基地基本完好门不成立
    positionPlayer(w, 6, 23, 'left')
    placeEnemy(w, 11, 8, 'fast', 'right')
    placeEnemy(w, 15, 8, 'fast', 'left')
    w.powerUps.push(makePowerUp(2, 24, 'mine'))
    const pk = inferGoals(w, PICKUP_OPTS).find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority ?? 0).toBe(0)

    const w2 = makeWorld() // baseHp=84/120（≥70%）
    positionPlayer(w2, 6, 10, 'left') // 中心 (7,11)，玩家在北半区
    placeEnemy(w2, 11, 8, 'fast', 'right')
    placeEnemy(w2, 15, 8, 'fast', 'left')
    w2.powerUps.push(makePowerUp(4, 14, 'mine')) // 中心 (5,15)，下半区、d=6
    const pk2 = inferGoals(w2, PICKUP_OPTS).find((g) => g.type === GOAL_PICKUP)
    expect(pk2?.priority ?? 0).toBe(0)
  })

  it('nearestLowerHalfPickup 只选中心行 ≥ 13 的道具；pickupRadius: 0 仍关闭全部战斗期拾取', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 16, 'left')
    placeEnemy(w, 8, 8, 'armor', 'right')
    w.powerUps.push(makePowerUp(6, 20, 'mine'))
    expect(nearestLowerHalfPickup(w, w.player!)?.type).toBe('mine')
    const off = inferGoals(w, { ...PICKUP_OPTS, pickupRadius: 0, shoot: false })
    expect(off.some((g) => g.type === GOAL_PICKUP)).toBe(false)
  })
})

function worldRemoveMidWalls(w: World): void {
  for (const c of [BASE_POS.col, BASE_POS.col + 1]) {
    for (let r = Math.ceil(GRID / 2); r < BASE_POS.row; r++) w.tileMap.grid[r]![c] = 'empty'
  }
  w.tileMap.rebuildBaseCache()
}
