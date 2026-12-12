/**
 * goal-shot-geometry.test.ts — 弹道判定必须按**弹丸矩形**（2026-12-11 回归）。
 *
 * 引擎的子弹是 4px 宽、从炮口出生（`SimulationCombat.tryFire`：`x + w/2 - BULLET/2`），
 * 因此常跨在两格边界上。`aim.interceptTickAt` 旧版只查 `floor(x/CELL)` 那一格 ⇒ 会把
 * 「相邻那格是钢/砖」判成通路，于是执行器对着钢墙连打（实测 g68-t3852：19 发 0 中、原地 900 拍）。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import { interceptTickAt } from '../../src/ai/rule/aim'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9125, name: 'Shot Geometry Arena', tiles, enemies: [] }
}

function makeWorld(): World {
  const world = seedWorld(5)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.spawnTimer = 0
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 15 * CELL
  p.y = 3 * CELL + 0.95
  p.dir = 'up'
  return world
}

describe('interceptTickAt 的弹丸矩形口径', () => {
  it('相邻格是钢 ⇒ 无解（弹丸跨格会撞钢）', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 16, 1, 'basic', 'right')
    const p = world.player!
    // 无钢时应当有解
    const openShot = interceptTickAt(
      world,
      p.x + p.w / 2,
      p.y + p.h / 2,
      p.bulletSpeed,
      enemy,
      'up',
      true,
    )
    expect(openShot).toBeGreaterThan(0)
    // 在弹丸矩形覆盖的相邻格放钢 ⇒ 必须判无解
    world.tileMap.grid[2]![16] = 'steel'
    const blocked = interceptTickAt(
      world,
      p.x + p.w / 2,
      p.y + p.h / 2,
      p.bulletSpeed,
      enemy,
      'up',
      true,
    )
    expect(blocked).toBe(-1)
  })

  it('相邻格是砖且没有在飞子弹去拆 ⇒ 同样无解', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 16, 1, 'basic', 'right')
    const p = world.player!
    world.tileMap.grid[2]![16] = 'brick'
    const blocked = interceptTickAt(
      world,
      p.x + p.w / 2,
      p.y + p.h / 2,
      p.bulletSpeed,
      enemy,
      'up',
      true,
    )
    expect(blocked).toBe(-1)
  })
})
