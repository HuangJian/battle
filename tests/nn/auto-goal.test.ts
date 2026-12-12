/**
 * auto-goal.test.ts — 纯规则目标识别（`src/nn/goal/auto-goal.ts`）的契约测试。
 *
 * 钉三件事：
 *   ① 无敌人 ⇒ 空目标集（清场/等刷新，HOLD 由执行器负责）；
 *   ② 基地裸奔弹道上的车 ⇒ `[DEFEND, HUNT]`，HUNT 的 trackId 就是这辆车；
 *   ③ 多车时选**离基地最近**的那辆（人类口径），而不是离玩家最近的。
 * 另断言纯函数不改世界（AGENTS §2.1：执行器/目标层只读 World）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { inferGoals, mergeBaseThreat } from '../../src/nn/goal/auto-goal'
import { GOAL_DEFEND, GOAL_HUNT } from '../../src/nn/goal/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9902, name: 'auto-goal arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(11)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  world.player!.x = 3 * CELL
  world.player!.y = 20 * CELL
  return world
}

describe('auto-goal 纯规则目标识别', () => {
  it('无敌人 ⇒ 空目标集', () => {
    const w = makeWorld()
    expect(inferGoals(w)).toEqual([])
  })

  it('基地裸奔弹道上的车 ⇒ [DEFEND, HUNT]，HUNT 指向这辆车', () => {
    const w = makeWorld()
    // 基地 (12,24)；车在 (12,18) 朝下，整列无砖 ⇒ 下一枪就拆家。
    const enemy = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    const goals = inferGoals(w)
    expect(goals.length).toBe(2)
    expect(goals[0]!.type).toBe(GOAL_DEFEND)
    expect(goals[1]!.type).toBe(GOAL_HUNT)
    expect(goals[1]!.trackId).toBe(enemy.id)
  })

  it('多车时选离基地最近的那辆（人类口径）', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 1, 1, 'basic', 'down')
    const near = placeEnemy(w, BASE_POS.col, BASE_POS.row - 5, 'basic', 'down')
    const goals = inferGoals(w)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)!
    expect(hunt.trackId).toBe(near.id)
    expect(hunt.trackId).not.toBe(far.id)
  })

  it('mergeBaseThreat：没有基地威胁 ⇒ 外部顺序原样返回', () => {
    const w = makeWorld()
    const a = placeEnemy(w, 1, 1, 'basic', 'down')
    const b = placeEnemy(w, 3, 2, 'basic', 'down')
    const ext = [
      { type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: a.id },
      { type: GOAL_HUNT, targetKind: 2, slot: 2, trackId: b.id },
    ]
    expect(mergeBaseThreat(w, ext)).toEqual(ext)
  })

  it('mergeBaseThreat：把裸奔弹道上的车提到队首（只重排，不新增）', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 1, 1, 'basic', 'down')
    const lane = placeEnemy(w, BASE_POS.col, 12, 'basic', 'down')
    const ext = [far, lane].map((t, i) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      trackId: t.id,
    }))
    const merged = mergeBaseThreat(w, ext)
    expect(merged.length).toBe(2)
    expect(merged[0]!.trackId).toBe(lane.id)
    expect(merged[1]!.trackId).toBe(far.id)
  })

  it('mergeBaseThreat：能直射基地的车不分远近（没有半径门）', () => {
    const w = makeWorld()
    const near = placeEnemy(w, 2, 2, 'basic', 'down')
    const farLane = placeEnemy(w, BASE_POS.col, 1, 'basic', 'down')
    const ext = [near, farLane].map((t, i) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      trackId: t.id,
    }))
    expect(mergeBaseThreat(w, ext)[0]!.trackId).toBe(farLane.id)
  })

  it('mergeBaseThreat：外部集合没覆盖威胁车 ⇒ 插一个 HUNT 队首', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 1, 1, 'basic', 'down')
    const lane = placeEnemy(w, BASE_POS.col, 12, 'basic', 'down')
    const merged = mergeBaseThreat(w, [
      { type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: far.id },
    ])
    expect(merged.length).toBe(2)
    expect(merged[0]!.trackId).toBe(lane.id)
    expect(merged[0]!.type).toBe(GOAL_HUNT)
    expect(merged[1]!.trackId).toBe(far.id)
  })

  it('纯函数：不改世界（地形 / 坦克位置 / 玩家位置）', () => {
    const w = makeWorld()
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    const before = {
      grid: w.tileMap.grid.map((r) => r.join('')).join('\n'),
      tanks: w.allTanks.map((t) => `${t.id}:${t.x},${t.y}`).join('|'),
    }
    inferGoals(w)
    const after = {
      grid: w.tileMap.grid.map((r) => r.join('')).join('\n'),
      tanks: w.allTanks.map((t) => `${t.id}:${t.x},${t.y}`).join('|'),
    }
    expect(after).toEqual(before)
  })
})
