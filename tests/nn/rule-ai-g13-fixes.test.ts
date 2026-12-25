/**
 * g13-t2000-rule-takeoff 两个问题的确定性回归用例（2026-12-17）：
 *   ① 底行敌车与基地之间隔着多块砖（>1）时不是 DEFEND 威胁；南行潜底直射敌车成为主 HUNT。
 *   ② 无 DEFEND 时，距离不远（≤10 格）且安全可达的高/中价值道具（star）必须可拾取（priority=1）；
 *      被敌车火线覆盖的同一道具不得拾取。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { RING_CELLS } from '../../src/utils/base-ring'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import {
  bottomRowLaneThreat,
  downLaneFiringThreat,
  isDefendThreat,
  southLanePriorityThreat,
} from '../../src/ai/rule/defend-threat'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule'
import { safeValuePickup } from '../../src/ai/rule/goal-pickup'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9921, name: 'g13 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(21)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  for (const c of RING_CELLS) world.tileMap.grid[c.row]![c.col] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  return world
}

describe('g13 fixes', () => {
  it('底行敌车与基地之间隔两块砖 ⇒ 不是 DEFEND；南行潜底直射敌车成为主 HUNT', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 18, 'up')
    // 底行右侧车：row24 上 col17/16 两块砖在它与环墙之间（g13 1753 的 20/21 双砖）
    const bottom = placeEnemy(w, 20, 24, 'armor', 'left')
    w.tileMap.grid[24]![17] = 'brick'
    w.tileMap.grid[24]![16] = 'brick'
    // 封住上下方的直射位（g13 对应位置被钢/砖挡住），避免 onFiringPosition 兜底触发
    w.tileMap.grid[23]![18] = 'brick'
    w.tileMap.grid[25]![17] = 'brick'
    w.tileMap.grid[25]![16] = 'brick'
    expect(bottomRowLaneThreat(w.tileMap, bottom, w.frame)).toBe(false)
    expect(isDefendThreat(w, bottom)).toBe(false)
    const south = placeEnemy(w, 8, 13, 'armor', 'down')
    expect(downLaneFiringThreat(w, south)).toBe(true)
    expect(southLanePriorityThreat(w, south)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1 })
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(false)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(south.id)
  })

  it('无 DEFEND：10 格内安全可达的 star 必须进入 PICKUP（且优先于 HUNT/SHOOT）', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 18, 'up') // 中心 (11,19)
    placeEnemy(w, 20, 4, 'basic', 'up') // 远处、无基地威胁
    w.powerUps.push(makePowerUp(3, 21, 'star')) // 距玩家 10 格（g13 0:04）
    const got = safeValuePickup(w, w.player!, 10, 12)
    expect(got?.type).toBe('star')
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupValueBonus: 4,
      ringDanger: -1,
    })
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(false)
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority).toBe(1)
  })

  it('安全可达：道具/路径被敌车火线覆盖时不捡', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 18, 'up')
    placeEnemy(w, 0, 21, 'basic', 'right') // 沿 row21 火线覆盖 star@3,21
    w.powerUps.push(makePowerUp(3, 21, 'star'))
    expect(safeValuePickup(w, w.player!, 10, 12)).toBeNull()
  })
})
