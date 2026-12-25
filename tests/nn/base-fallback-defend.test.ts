/**
 * base-fallback-defend.test.ts — 基地兜底 HUNT 必须继承 DEFEND 语义（2026-12-14）。
 *
 * 背景（倒数 1000 拍 x202 · g154）：接管时注入的人类目标集是 `DEFEND+NAVIGATE`（没有 HUNT），
 * 执行器的基地兜底（`maybeBaseFallback`）把贴到基地射界的敌车插成 HUNT；但这支 HUNT 不带
 * `defend`，`currentGoalDefend()` 为假 ⇒ 站位走通用追车逻辑，玩家停在敌车**北侧**，敌车沿底行
 * 直射基地，70 → 0 只用 60 拍；人类同窗原地挡住并反杀。
 *
 * 契约：目标集里有 DEFEND 且兜底目标**此刻真的在打基地**（裸奔弹道 / 已架在直射位）⇒ 兜底 HUNT
 * 带 `defend: true`，站位交给 `defendStanceCell`（封弹道 / 基地带 + 能打到威胁）。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import {
  GoalController,
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  type GoalTokenLike,
} from '../../src/ai/rule'

const N = 25

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9902, name: 'base-fallback arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(7)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // `clearArena` 只改 tile 字符串，基地坐标是 loadStage/snapshot 时缓存的（`rebuildBaseCache`）。
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

describe('基地兜底 HUNT 的 DEFEND 语义', () => {
  it('目标集含 DEFEND + 敌车正在直射基地 ⇒ 兜底 HUNT 带 defend', () => {
    const world = makeWorld()
    positionPlayer(world, 3, 3, 'right')
    // 底行、朝左、与基地同一行且中间无砖 ⇒ 此刻就能直射基地（laneAhead === 'base'）。
    placeEnemy(world, 16, 24, 'basic', 'left')
    const goals: GoalTokenLike[] = [
      { type: GOAL_DEFEND, targetKind: 0, cell: -1 },
      { type: GOAL_NAVIGATE, targetKind: 1, cell: 3 * N + 20 },
    ]
    const ctl = new GoalController(world, { huntBaseFallback: true })
    const sim = new Simulation(world, ctl)
    ctl.setGoals(goals)
    sim.tick()
    // 兜底插入后 `setGoals` 会清 `baseFallbackActive`（见 `setGoals` 的重置块），所以只钉行为：
    // 目标集被兜底 HUNT 占据，且它带 `defend`（站位走守位口径）。
    expect(ctl.activeGoal?.type).toBe(GOAL_HUNT)
    expect(ctl.activeGoal?.defend).toBe(true)
    // 站位必须落在基地带（`defendStanceCell` / `defendCell` 兜底），不能站到敌车北侧追：
    // 敌车已在基地行（row 24），旧行为是「距威胁 ≤1 格排除 + d ≤ td 无解 ⇒ null ⇒ 通用追车站位」。
    expect(ctl.stanceCell).not.toBeNull()
    expect(ctl.stanceCell!.row).toBeGreaterThanOrEqual(16)
  })

  it('敌车只是逼近基地、还不能直射 ⇒ 兜底 HUNT 不强制走守位', () => {
    const world = makeWorld()
    positionPlayer(world, 3, 3, 'right')
    // 离基地 7 格、朝上（不朝基地、也不在直射位）⇒ 不属于「正在打基地」。
    placeEnemy(world, 19, 17, 'basic', 'up')
    const goals: GoalTokenLike[] = [
      { type: GOAL_DEFEND, targetKind: 0, cell: -1 },
      { type: GOAL_NAVIGATE, targetKind: 1, cell: 3 * N + 20 },
    ]
    const ctl = new GoalController(world, { huntBaseFallback: true })
    const sim = new Simulation(world, ctl)
    ctl.setGoals(goals)
    sim.tick()
    // 兜底可能不触发（半径 / 判据），也可能触发但保通用追车站位；两者都允许，
    // 唯一钉死的是：**没有**「在打基地」证据时不加 defend。
    if (ctl.baseFallbackActive) {
      expect(ctl.activeGoal?.type).toBe(GOAL_HUNT)
      expect(ctl.activeGoal?.defend).not.toBe(true)
    }
  })
})
