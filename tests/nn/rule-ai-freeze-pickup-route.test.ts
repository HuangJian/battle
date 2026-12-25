/**
 * rule-ai-freeze-pickup-route.test.ts — 冰冻期拾取路线避开敌车车体（2026-12-24）。
 *
 * 现场（x222 g48/g85/g108/g145 等）：冰期 PICKUP 目标在敌车/出生点另一侧时，
 * A* 路线直接穿过静止的冻住敌车，执行器走到跟前被车体挡住，只能原地等出生或
 * 顶着 350HP 装甲慢慢对枪，道具在 1200 拍寿命内过期。
 * 口径：冰冻期 PICKUP 路线把存活敌车 2×2 车体（含出生闪烁期）按 TANK_BODY_PENALTY
 * 计入 A* 成本；能绕就绕，只有无路可绕时才穿。非冰期 PICKUP 保持旧口径。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { GoalController, GOAL_PICKUP, type GoalTokenLike } from '../../src/ai/rule'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9977, name: 'freeze pickup route arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(77)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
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

function pickupGoal(cell: number): GoalTokenLike {
  return { type: GOAL_PICKUP, targetKind: 1, slot: 0, cell }
}

function plannedPath(w: World, cell: number): readonly string[] {
  const ctl = new GoalController(w, {
    replanEvery: 30,
    dodge: false,
    safeEntry: false,
    threatStep: false,
  })
  // 玩家 (5,11) 上方 (5,4) 的目标格：空场直走 7 步，途中敌车 2×2 占 (5..6, 7..8)。
  ctl.setGoals([pickupGoal(cell)])
  ctl.getMoveDirection()
  return ctl.path
}

describe('冰冻期 PICKUP 路线绕开静止敌车车体', () => {
  it('冻住的敌车挡在正前方 ⇒ 路线绕行（长度 > 直线 7）', () => {
    const w = makeWorld()
    w.freezeTimer = 10_000
    placeEnemy(w, 5, 7, 'armor', 'down')
    positionPlayer(w, 5, 11, 'up')
    const path = plannedPath(w, 4 * 25 + 5)
    expect(path.length).toBeGreaterThan(7)
  })

  it('出生闪烁期敌车（冻结期）同样绕行', () => {
    const w = makeWorld()
    w.freezeTimer = 10_000
    const e = placeEnemy(w, 5, 7, 'armor', 'down')
    e.spawnTimer = 500
    positionPlayer(w, 5, 11, 'up')
    const path = plannedPath(w, 4 * 25 + 5)
    expect(path.length).toBeGreaterThan(7)
  })

  it('非冰冻期 PICKUP 保持旧口径：直穿敌车格（长度 7）', () => {
    const w = makeWorld()
    w.freezeTimer = 0
    placeEnemy(w, 5, 7, 'armor', 'down')
    positionPlayer(w, 5, 11, 'up')
    const path = plannedPath(w, 4 * 25 + 5)
    expect(path.length).toBe(7)
  })
})
