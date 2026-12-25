/**
 * goal-muzzle-gate.test.ts — 炮口车道门（`threat.imminentMuzzleLane`）契约（2026-12-11）。
 *
 * 与 `threatAt`（只看在飞弹）互补：这里判的是「弹还没出生、敌车马上要开火」时，
 * 候选落点是否落在它的炮口射线上。逐弹归因显示 aimed=1 受击 80% 的射手目标是 attackBase。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import { World } from '../../src/game/World'
import { imminentMuzzleLane } from '../../src/ai/rule/threat'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9126, name: 'Muzzle Gate Arena', tiles, enemies: [] }
}

function makeWorld(): World {
  const world = seedWorld(13)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.spawnTimer = 0
  return world
}

describe('imminentMuzzleLane：即将开火的炮口线', () => {
  it('就绪窗口内 ⇒ true；窗口外 ⇒ false', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 6, 4, 'basic', 'down')
    enemy.aiState = enemy.aiState ?? ({} as never)
    ;(enemy.aiState as { fireTimer?: number }).fireTimer = 3 * TICK_MS
    const cell = { col: 6, row: 8 }
    expect(imminentMuzzleLane(world, cell, 8)).toBe(true)
    ;(enemy.aiState as { fireTimer?: number }).fireTimer = 40 * TICK_MS
    expect(imminentMuzzleLane(world, cell, 8)).toBe(false)
  })

  it('中间有砖/钢挡住 ⇒ false', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 6, 4, 'basic', 'down')
    enemy.aiState = enemy.aiState ?? ({} as never)
    ;(enemy.aiState as { fireTimer?: number }).fireTimer = 0
    world.tileMap.grid[6]![6] = 'brick'
    expect(imminentMuzzleLane(world, { col: 6, row: 8 }, 8)).toBe(false)
  })

  it('车道已裸奔直通基地时，allowBaseLane 允许车身留在这条线上', () => {
    const world = makeWorld()
    // base 在 (12,24)-(13,25)；敌车在 (12,20) 朝下，中间无砖 ⇒ 弹道直通基地
    const enemy = placeEnemy(world, 12, 20, 'basic', 'down')
    enemy.aiState = enemy.aiState ?? ({} as never)
    ;(enemy.aiState as { fireTimer?: number }).fireTimer = 0
    const cell = { col: 12, row: 22 }
    expect(imminentMuzzleLane(world, cell, 8)).toBe(true)
    expect(imminentMuzzleLane(world, cell, 8, undefined, true)).toBe(false)
  })

  it('2×2 足迹的邻格也算（不能只查中心格）', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 6, 4, 'basic', 'down')
    enemy.aiState = enemy.aiState ?? ({} as never)
    ;(enemy.aiState as { fireTimer?: number }).fireTimer = 0
    // 炮口 x 跨 col 6/7 ⇒ 落在 (7,8) 的足迹也要判到
    expect(imminentMuzzleLane(world, { col: 7, row: 8 }, 8)).toBe(true)
    Boolean(CELL)
  })
})
