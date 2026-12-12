/**
 * goal-human-map.test.ts — G3 三处断层的转换契约（plan/executor-first-curriculum §2-G3）。
 *
 * 钉四件事：
 *   ① 26×26 → 25×25：`row=25` / `col=25` 不得静默错行或越界，且映射顶点必须 2×2 覆盖目标格；
 *   ② 无解（钢/水/基地围死）⇒ -1，由调用方记 `unmappable`，不注入；
 *   ③ SHOOT/HUNT 用人类局该拍的 `(tier, bonus, 中心格 26)` 构 `matchKey`，不按 id 查执行器世界；
 *   ④ 空标签 / 只有 FREEZE ⇒ `carryPrevious`（沿用上一有效集合，不清空成 HOLD）。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { CELL, GRID } from '../../src/constants'
import { GOAL_PICKUP, GOAL_SHOOT } from '../../src/nn/goal-controller'
import { matchKeyOf, unpackMatchKey } from '../../src/nn/goal-set'
import {
  V2,
  buildGoalsFromLabels,
  enemySlot,
  goalSignature,
  mapCell26ToVertex,
  type GoalLabel,
} from '../../tools/sim/human-replay/goal-human-map'

function arena(): World {
  const world = seedWorld(19)
  world.state = 'playing'
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  world.loadStageData({ id: 9902, name: 'G3 arena', tiles, enemies: ['basic'] }, 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 9
  world.enemiesRemaining = 9
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 3 * CELL
  p.y = 20 * CELL
  return world
}

describe('G3 26×26 → 25×25 顶点映射', () => {
  it('row=25（标签实测首行）→ row 24 的合法顶点，且覆盖目标格', () => {
    const world = arena()
    const v = mapCell26ToVertex(world.tileMap, 10, 25)
    expect(v).toBeGreaterThanOrEqual(0)
    expect(v).toBeLessThan(625)
    const c = v % 25
    const r = (v / 25) | 0
    expect(c === 10 || c === 9).toBe(true)
    expect(r).toBe(24)
  })

  it('col=25 → col 24；绝不出现 row*25+col 的静默错位', () => {
    const world = arena()
    const v = mapCell26ToVertex(world.tileMap, 25, 7)
    expect(v).toBeGreaterThanOrEqual(0)
    expect(v % 25).toBe(24)
    expect((v / 25) | 0).toBe(7)
  })

  it('钢/水/基地围死 ⇒ -1（调用方记 unmappable，不注入）', () => {
    const world = arena()
    for (let r = 4; r <= 6; r++) for (let c = 4; c <= 6; c++) world.tileMap.grid[r]![c] = 'steel'
    expect(mapCell26ToVertex(world.tileMap, 5, 5)).toBe(-1)
  })
})

describe('G3 标签 → GoalToken', () => {
  const pickup: GoalLabel = { type: V2.PICKUP, targetCol: 10, targetRow: 25, meta: {} }
  const freeze: GoalLabel = { type: V2.FREEZE, targetCol: 1, targetRow: 25, meta: { timer: 1 } }

  it('PICKUP 映射为空间目标（cell 是 0..624 顶点）', () => {
    const world = arena()
    const r = buildGoalsFromLabels(world, [pickup, freeze])
    expect(r.unmappable).toBe(0)
    expect(r.carryPrevious).toBe(false)
    expect(r.goals.length).toBe(1)
    expect(r.goals[0]!.type).toBe(GOAL_PICKUP)
    expect(r.goals[0]!.targetKind).toBe(1)
    expect(r.goals[0]!.cell!).toBeGreaterThanOrEqual(0)
    expect(r.goals[0]!.cell!).toBeLessThan(625)
  })

  it('SHOOT：用该拍敌人的 tier/bonus/中心格构 matchKey（不是 targetEnemyId）', () => {
    const world = arena()
    const enemy = placeEnemy(world, 12, 10)
    const col = Math.floor((enemy.x + enemy.w / 2) / CELL)
    const row = Math.floor((enemy.y + enemy.h / 2) / CELL)
    const label: GoalLabel = {
      type: V2.SHOOT,
      targetCol: 12,
      targetRow: 10,
      meta: {
        targetEnemyId: enemy.id,
        matchKey: matchKeyOf(enemy.aiState?.level, !!enemy.bonus, col, row),
      },
    }
    const r = buildGoalsFromLabels(world, [label])
    expect(r.unmappable).toBe(0)
    expect(r.goals.length).toBe(1)
    const g = r.goals[0]!
    expect(g.type).toBe(GOAL_SHOOT)
    expect(g.targetKind).toBe(2)
    expect(g.slot).toBe(enemySlot(world, enemy))
    // 中心格 = 12+1, 10+1（2×2 车身中心）→ cell26 = 11*26+13
    expect(unpackMatchKey(g.matchKey!).cell26).toBe(11 * 26 + 13)
    expect(unpackMatchKey(g.matchKey!).tier).toBe(1) // placeEnemy 默认 rookie
    // 生命周期身份：人类参考世界里解析出的敌人 id（只用于「同一目标」判定）。
    expect(g.trackId).toBe(enemy.id)
  })

  it('SHOOT：标签自带 matchKey 时不依赖 targetEnemyId（跨进程 id 漂移也成立）', () => {
    const world = arena()
    const r = buildGoalsFromLabels(world, [
      {
        type: V2.SHOOT,
        targetCol: 1,
        targetRow: 1,
        meta: { targetEnemyId: 987654, matchKey: 4785 },
      },
    ])
    expect(r.unmappable).toBe(0)
    expect(r.goals.length).toBe(1)
    expect(r.goals[0]!.matchKey).toBe(4785)
    expect(r.goals[0]!.cell).toBe(unpackMatchKey(4785).cell26)
  })

  it('SHOOT 没有 matchKey ⇒ 一律 unmappable（即使 id 在本进程里碰巧存在）', () => {
    const world = arena()
    const enemy = placeEnemy(world, 12, 10)
    const r = buildGoalsFromLabels(world, [
      { type: V2.SHOOT, targetCol: 12, targetRow: 10, meta: { targetEnemyId: enemy.id } },
    ])
    expect(r.unmappable).toBe(1)
    expect(r.goals.length).toBe(0)
    expect(r.carryPrevious).toBe(false)
  })

  it('空标签 / 只有 FREEZE ⇒ carryPrevious（沿用上一有效集合）', () => {
    const world = arena()
    expect(buildGoalsFromLabels(world, []).carryPrevious).toBe(true)
    expect(buildGoalsFromLabels(world, [freeze]).carryPrevious).toBe(true)
    expect(buildGoalsFromLabels(world, [freeze]).goals.length).toBe(0)
  })

  it('确定性：同一世界同一标签两遍 → 同一集合/签名', () => {
    const world = arena()
    placeEnemy(world, 12, 10)
    const a = buildGoalsFromLabels(world, [pickup, freeze])
    const b = buildGoalsFromLabels(world, [pickup, freeze])
    expect(a.goals).toEqual(b.goals)
    expect(goalSignature(a.goals)).toBe(goalSignature(b.goals))
  })
})
