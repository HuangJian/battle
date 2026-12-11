/**
 * goal-cover-stop.test.ts — R13「停在敌人看不见的位置」契约。
 *
 * 钉三件事：
 *   ① 可见性判定按 **2×2 足迹**：任一格中心无砖/钢/基地遮挡 ⇒「看得见」；
 *   ② `coverStop` 开着时，该站定但站在敌人视线里 ⇒ 先走一步到掩体（`coverSteps` +1）；
 *   ③ 没有掩体（空旷场地）⇒ 照原样站定，不白绕路。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import { GoalController, GOAL_NAVIGATE } from '../../src/nn/goal-controller'
import { anyEnemySeesCell, buildCoverBonus, enemySeesCell } from '../../src/nn/goal/threat'

const N = 25

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9905, name: 'Cover Arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(11)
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
  p.x = 3 * CELL
  p.y = 20 * CELL
  p.dir = 'right'
  return world
}

function cellIndex(col: number, row: number): number {
  return row * N + col
}

describe('R13 掩体/可见性模型', () => {
  it('① 整列砖墙挡住 2×2 足迹 ⇒ 看不见；拆墙 ⇒ 看得见', () => {
    const world = makeWorld()
    const e = placeEnemy(world, 7, 20, 'basic', 'left')
    const cover = { col: 3, row: 19 }
    // 空地：中心到足迹任一格无遮挡 ⇒ 看得见。
    expect(enemySeesCell(world, e, cover)).toBe(true)
    expect(anyEnemySeesCell(world, cover)).toBe(true)
    // 墙挡住 col 5 的 19/20 两行 ⇒ 足迹的四条视线全被挡。
    world.tileMap.set(5, 19, 'brick')
    world.tileMap.set(5, 20, 'brick')
    expect(enemySeesCell(world, e, cover)).toBe(false)
    expect(anyEnemySeesCell(world, cover)).toBe(false)
    // 只挡住一半（拆掉 row 20）⇒ 从另外两格仍然看得见 —— 足迹口径必须「任一格可见」。
    world.tileMap.set(5, 20, 'empty')
    expect(enemySeesCell(world, e, cover)).toBe(true)
  })

  it('② 该站定但足迹压在敌方火线上 ⇒ 先走一步脱离火线（coverSteps=1）', () => {
    const mk = (coverStop: boolean): { dir: string | null; coverSteps: number } => {
      const world = makeWorld()
      const p = world.player!
      p.nextFireInterval = 250
      p.lastFire = 0
      // 正前方 4 格（同一行，横向偏差 0）；敌车朝左，炮口射线在 row 21，玩家 2×2 足迹
      // （rows 20–21）压在线上 ⇒ 向上一步（rows 19–20）脱离火线。
      const e = placeEnemy(world, 7, 20, 'basic', 'left')
      e.nextFireInterval = 800
      e.lastFire = world.frame * TICK_MS - (800 - 3 * TICK_MS)
      const controller = new GoalController(world, { replanEvery: 30, coverStop })
      const sim = new Simulation(world, controller)
      controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(22, 20) }])
      sim.tick()
      return { dir: controller.getMoveDirection(), coverSteps: controller.stats.coverSteps }
    }
    expect(mk(false).dir).toBe(null) // 缺省：停在开阔地（旧行为）
    const on = mk(true)
    expect(on.dir).toBe('up') // 脱离火线（不倒退、不增加距离）
    expect(on.coverSteps).toBe(1)
  })

  it('④ 路线层掩体收益表：墙后 0.45（冷却中）/ 0.2（枪已就绪）、被看见的格 0', () => {
    const world = makeWorld()
    placeEnemy(world, 7, 20, 'basic', 'left')
    const p = world.player!
    p.nextFireInterval = 800
    p.lastFire = world.frame * TICK_MS - 100 // 冷却中
    world.tileMap.set(5, 19, 'brick')
    world.tileMap.set(5, 20, 'brick')
    const cooling = buildCoverBonus(world)
    expect(cooling[19 * GRID + 3]).toBe(0.45) // 墙后
    expect(cooling[23 * GRID + 3]).toBe(0) // 空地（看得见）
    p.lastFire = world.frame * TICK_MS - 5000 // 枪已就绪
    const ready = buildCoverBonus(world)
    expect(ready[19 * GRID + 3]).toBe(0.2)
  })

  it('③ 没有掩体（三面被钢墙堵死）⇒ 照原样站定（不白绕路）', () => {
    const world = makeWorld()
    const p = world.player!
    p.nextFireInterval = 250
    p.lastFire = 0
    const e = placeEnemy(world, 7, 20, 'basic', 'left')
    e.nextFireInterval = 800
    e.lastFire = world.frame * TICK_MS - (800 - 3 * TICK_MS)
    // 上/下/左 三个方向都迈不出去（右侧就是敌方枪口射线）。
    for (const [c, r] of [
      [3, 19],
      [4, 19],
      [3, 22],
      [4, 22],
      [2, 20],
      [2, 21],
    ] as const)
      world.tileMap.set(c, r, 'steel')
    const controller = new GoalController(world, { replanEvery: 30, coverStop: true })
    const sim = new Simulation(world, controller)
    controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(22, 20) }])
    sim.tick()
    expect(controller.getMoveDirection()).toBe(null)
    expect(controller.stats.coverSteps).toBe(0)
  })
})
