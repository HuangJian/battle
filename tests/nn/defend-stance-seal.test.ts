/**
 * defend-stance-seal.test.ts — DEFEND 封路格的两条口径（2026-12-14）。
 *
 * ① **top-left 口径**：返回的格是驾驶目标（top-left），距离/可达必须用 `tankCell` 量。用车心格
 *    会差半格：坦克「自认为已到位」而停在目标格**上一行**，车身盖不住弹道（g154 k=420：玩家顶到
 *    y=352（row 22），弹丸走 row 24 从肚皮下穿过），选到的列还可能被敌车车身堵住（`down:+tank`）。
 * ② **封路失效才换轴位**：`sealsLaneAt` 按弹丸出生点判「这个封路位还封不封路」；最近格还封得住
 *    就不换（整局无条件换位 −3 胜，x185 g18/131/138/163/173）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import type { StageData } from '../../src/types'
import { defendStanceCell } from '../../src/ai/rule/goal-defend'
import { sealsLaneAt } from '../../src/ai/rule/seal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9903, name: 'defend-seal arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(11)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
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

describe('sealsLaneAt：判「这个封路位还封不封路」', () => {
  it('以弹丸出生点为准：车身边缘那一格算封，出生点背后的不算', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 16, 24, 'basic', 'left') // 弹丸从 x=254 出生
    expect(sealsLaneAt(w, 17, 23, e)).toBe(false) // 在出生点背后
    expect(sealsLaneAt(w, 16, 23, e)).toBe(false)
    expect(sealsLaneAt(w, 15, 23, e)).toBe(true) // 足迹伸到出生点
  })
})

describe('DEFEND 封路格', () => {
  it('最近格还封得住 ⇒ 不换轴位（g163：多走一格去站敌车行 = 整局 −3 胜的来源）', () => {
    const w = makeWorld()
    // 敌车在基地西侧沿底行右行，玩家中心 (9,23)：最近格 (9,23) 封得住。
    positionPlayer(w, 8, 22, 'down')
    const e = placeEnemy(w, 4, 24, 'basic', 'right')
    expect(sealsLaneAt(w, 9, 23, e)).toBe(true)
    expect(defendStanceCell(w, w.player!, e, 4)).toEqual({ col: 9, row: 23 })
  })

  it('非重叠且更靠近基地的右侧邻接封路格可入选（旧 centerCell 口径会误排除）', () => {
    const w = makeWorld()
    // 敌车 tankCell=(8,24)（centerCell=(9,25)）；候选 (10,24) 在旧 3×3 排除里，但 2×2 不重叠且
    // 比威胁更靠近基地（dBase 2 < 4）⇒ 收敛口径放行；按 pd + 0.5d 它优于 (11,24)。
    positionPlayer(w, 9, 21, 'down')
    const e = placeEnemy(w, 8, 24, 'basic', 'right')
    // 统一弹道模型（真实炮口 + 6px AABB）下 (10,23) 也能打到敌车顶缘；封住它，
    // 继续验证右侧邻接封路格 (10,24) 不被旧 centerCell 口径误排除。
    w.tileMap.grid[23]![11] = 'steel'
    expect(defendStanceCell(w, w.player!, e, 4)).toEqual({ col: 10, row: 24 })
  })
})
