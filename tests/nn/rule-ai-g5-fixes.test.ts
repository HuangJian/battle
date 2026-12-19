/**
 * g5-t2000-rule-takeoff 两个问题的确定性回归用例（2026-12-19）：
 *   ① 0:15 西侧 armor「南下转直击」：立即回防（不为道具绕路/SHOOT），
 *      玩家距底行 ≥ 敌车距底行两倍 ⇒ 一路直行不转头打敌人；封路位/路线优先靠近基地；
 *   ② 0:20 底行左侧背向基地的 armor 在直击位：护盾期/远距离也必须继续赶往底行，
 *      守到该敌车与基地之间的封路格（挡住随时回头的横射弹）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule/types'
import {
  southDashCondition,
  southRowsToBottom,
  southRushBlockCell,
  southStrikeTarget,
  southStrikeThreat,
} from '../../src/ai/rule/goals/south-lane'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9955, name: 'g5 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 120): World {
  const world = seedWorld(5)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // g5 接管时西侧环墙（col11,row24/25）已被打空：底行封路格允许贴基地左侧（col10,row24）。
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
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

describe('g5 replay fixes', () => {
  it('0:15 南下转直击：立即回防（不捡道具/不 SHOOT），主 HUNT 指向该车', () => {
    const w = makeWorld(120)
    positionPlayer(w, 7, 6, 'left')
    const armor = placeEnemy(w, 2, 15, 'armor', 'down')
    placeEnemy(w, 0, 3, 'power', 'down')
    w.powerUps.push(makePowerUp(5, 8, 'shield'))
    expect(southStrikeThreat(w, armor)).toBe(true)
    expect(southRowsToBottom(armor)).toBe(9)
    expect(southRowsToBottom(w.player!)).toBe(18)
    expect(southDashCondition(w.player!, armor)).toBe(true)
    expect(southStrikeTarget(w, null)?.id).toBe(armor.id)
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupValueBonus: 4,
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
    })
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(armor.id)
  })

  it('0:15 封路位优先靠近基地（不在远离基地的西侧落格）', () => {
    const w = makeWorld(120)
    positionPlayer(w, 7, 6, 'down')
    const armor = placeEnemy(w, 2, 15, 'armor', 'down')
    const block = southRushBlockCell(w, w.player!, armor)
    expect(block).not.toBeNull()
    expect(block!.row).toBe(GRID - 2)
    // 敌车在 col2、基地在 col12：封路格取标准环墙外最靠近基地的一列 (BASE_POS.col - 3 = 9)。
    expect(block!.col).toBe(BASE_POS.col - 3)
  })

  it('0:15 玩家距底行 ≥ 2× 敌车距底行 ⇒ 使用南下封路站位且不转头开火', () => {
    const w = makeWorld(120)
    const p = w.player!
    positionPlayer(w, 7, 6, 'left')
    p.dir = 'left'
    p.prevMoveDir = 'left'
    const armor = placeEnemy(w, 2, 15, 'armor', 'down')
    // 同排近处还有一辆非基地威胁敌车（旧版会转头 forceMove 去打它）。
    placeEnemy(w, 1, 6, 'basic', 'right')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(armor.id)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    expect(ctl.chooseStance(p, armor)?.row).toBe(GRID - 2)
    // 首拍：必须沿路径赶路，不能为同排敌车停步/转头开火。
    expect(ctl.isFiring()).toBe(false)
    const stale = { col: 2, row: 15 }
    expect(ctl.chooseStance(p, armor)).not.toEqual(stale)
  })

  it('0:15 距离比边界：17 < 2×9 不满足直行条件；敌车到底行而玩家未到底行满足', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 7 * 16
    p.y = 7 * 16 // 距底行 17
    const armor = placeEnemy(w, 2, 15, 'armor', 'down') // 距底行 9
    expect(southDashCondition(p, armor)).toBe(false)
    p.y = 6 * 16 // 18 ≥ 18
    expect(southDashCondition(p, armor)).toBe(true)
    armor.y = 24 * 16 // 已在底行
    p.y = 23 * 16
    expect(southDashCondition(p, armor)).toBe(true)
  })

  it('0:20 底行左侧背向基地直击位：护盾期/远距离仍去敌车与基地之间的底行封路格', () => {
    const w = makeWorld(34)
    const p = w.player!
    positionPlayer(w, 2, 17, 'down')
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.shieldTimer = 5000 // 拾取护盾后长期带盾（旧版 tryBottomRowLane 因 shielded 跳过）
    const armor = placeEnemy(w, 8, 24, 'armor', 'left') // 基地左侧底行、背向基地
    expect(southStrikeThreat(w, armor)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    const hunt = goals.find((g) => g.type === GOAL_HUNT && g.defend === true)
    expect(hunt?.trackId).toBe(armor.id)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const stance = ctl.chooseStance(p, armor)
    expect(stance).not.toBeNull()
    expect(stance!.row).toBe(GRID - 2)
    expect(stance!.col).toBe(BASE_POS.col - 2)
    // 玩家还没到底行 ⇒ 仍按直行回防，不回头开火。
    expect(ctl.isFiring()).toBe(false)
  })
})
