/**
 * g106-t2000-rule-takeoff 底行威胁回归（2026-12-19）：
 *   ① 底行敌车背向基地（朝远离基地一侧移动）、与基地/环墙之间无钢 ⇒ 仍是 DEFEND 威胁，主 HUNT 指向它；
 *   ② 目标集注入后，进展看门狗必须重新计时：上一目标窗口采样的同一格不得让新目标在下一拍被误弹槽
 *      （g106 k=461 兜底插入 HUNT:16105，k=479 被 k=239 的旧采样格误判 unreachable，执行器掉到 16382）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { RING_CELLS } from '../../src/utils/base-ring'
import { GoalController, GOAL_DEFEND, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { bottomRowLaneThreat, defendThreats } from '../../src/ai/rule/defend-threat'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arenaWorld(): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = {
    id: 9936,
    name: 'g106 bottom-row defend arena',
    tiles,
    enemies: ['basic'],
  }
  const world = seedWorld(23)
  world.state = 'playing'
  world.loadStageData(stage, 0)
  clearArena(world)
  for (const c of RING_CELLS) world.tileMap.grid[c.row]![c.col] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 4
  world.enemiesTotal = 20
  world.enemiesRemaining = 4
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.nextFireInterval = 800
  p.lastFire = -9999
  p.lastTurnMs = -1_000_000
  world.baseMaxHp = 120
  world.baseHp = 70
  return world
}

describe('Rule AI g106 底行威胁与看门狗回归', () => {
  it('底行背向基地且与基地/环墙间无钢 ⇒ DEFEND 威胁，主 HUNT 优先指向它', () => {
    const w = arenaWorld()
    positionPlayer(w, 8, 12, 'down')
    // 基地左侧底行、朝左（背向基地）；与环墙之间无钢。
    const away = placeEnemy(w, 4, 24, 'basic', 'left')
    placeEnemy(w, 13, 8, 'basic', 'down') // 远处非基地威胁
    expect(bottomRowLaneThreat(w.tileMap, away, w.frame)).toBe(true)
    expect(defendThreats(w).some((t) => t.id === away.id)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    const hunt = goals.find((g) => g.type === GOAL_HUNT && g.defend === true)
    expect(hunt?.trackId).toBe(away.id)
  })

  it('底行背向基地但与基地/环墙间有钢 ⇒ 不算底行威胁', () => {
    const w = arenaWorld()
    const away = placeEnemy(w, 4, 24, 'basic', 'left')
    w.tileMap.grid[24]![7] = 'steel'
    expect(bottomRowLaneThreat(w.tileMap, away, w.frame)).toBe(false)
  })

  it('新目标注入后进展看门狗重新计时，旧采样格相同不得误弹槽', () => {
    const w = arenaWorld()
    positionPlayer(w, 7, 24, 'left')
    const near = placeEnemy(w, 5, 23, 'basic', 'down')
    const far = placeEnemy(w, 13, 8, 'basic', 'down')
    const nearGoal: GoalTokenLike = {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      cell: 5 + 25 * 23,
      trackId: near.id,
      priority: 1,
    }
    const farGoal: GoalTokenLike = {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 2,
      cell: 13 + 25 * 8,
      trackId: far.id,
    }
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([nearGoal])
    const priv = ctl as unknown as {
      watchCell: { col: number; row: number } | null
      watchTick: number
      watchCarves: number
    }
    // 上一目标窗口（g106 k=239）留下的采样：玩家左上角格 (7,24)，窗口还剩 1 拍。
    priv.watchCell = { col: 7, row: 24 }
    priv.watchTick = 239
    priv.watchCarves = ctl.stats.carves
    // 新目标集注入（对应 g106 k=461 兜底插入 HUNT:16105）。
    ctl.setGoals([nearGoal, farGoal])
    ctl.getMoveDirection() // 触发本拍 refresh
    expect(ctl.stats.unreachable).toBe(0)
    expect(ctl.activeGoal?.trackId).toBe(near.id)
  })
})
