/**
 * s34-base-l3-t84 t4893：所有 Rule AI 坦克（含天降神兵守卫与玩家）对底行移动横车。
 *   · 选位不得挑「敌车还没开走」的列（旧选 col9 → 顶车身反复侧移，从未进底行）；
 *   · 敌车沿底行经过时提前对齐目标列，原地等/对枪，车过后直下进入底行同一弹丸行
 *     （挡枪/对枪），不再悬在底行上方或退到 row22。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { Input } from '../../src/game/Input'
import { bottomRowInterceptCell } from '../../src/ai/rule/goal-defend'
import { clearArena, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9838, name: 'guard bottom-lane scenario', tiles, enemies: ['basic'] }
}

/** 复刻 t4893：guard(128,312.7) 在底行上方，armor(74,384) 沿底行右行，环墙顶 intact/底两格破。 */
function makeScenario(): {
  world: World
  guard: ReturnType<World['createTank']>
  armor: ReturnType<World['createTank']>
} {
  const world = seedWorld(43895743)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesTotal = 20
  world.enemiesRemaining = 20
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.x = 16
  p.y = 16
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.moving = false

  // 西侧环墙：底两格已破，顶侧仍完整（t4893 破口几何）。
  for (const c of [11, 12, 13, 14]) world.tileMap.grid[23]![c] = 'brick'
  world.tileMap.rebuildBaseCache()

  const guard = world.createTank('basic', 128, 312.7, 'down')
  guard.allegiance = 'ally'
  guard.isPlayer = false
  guard.spawnTimer = 0
  guard.hp = 250
  guard.maxHp = 250
  guard.speed = 1.02
  world.allies.push(guard)

  const armor = world.createTank('armor', 74, 384, 'right')
  armor.spawnTimer = 0
  armor.hp = 350
  armor.moving = true
  armor.vx = 0.8
  armor.vy = 0
  armor.speed = 0.8
  world.tanks.push(armor)
  return { world, guard, armor }
}

describe('s34 guard bottom-row-lane：守卫潜入底行对齐弹道', () => {
  it('选位：守卫在底行上方时选敌车先腾空、留足落位时间的底行格（非 col8/col9）', () => {
    const { world, guard, armor } = makeScenario()
    const cell = bottomRowInterceptCell(world, guard, armor)
    expect(cell).not.toBeNull()
    expect(cell!.row).toBe(GRID - 2)
    // 旧逻辑选 col9（敌车正压向它/守卫到前已被占）；新逻辑须选到敌车身后的安全列。
    expect(cell!.col).toBeLessThanOrEqual(6)
  })

  it('选位对玩家同样生效（不限 ally）：玩家在底行上方也选敌车先腾空的安全列', () => {
    const { world, armor } = makeScenario()
    const p = world.player!
    p.x = 128
    p.y = 312.7
    p.dir = 'down'
    p.speed = 1.02
    const cell = bottomRowInterceptCell(world, p, armor)
    expect(cell).not.toBeNull()
    expect(cell!.row).toBe(GRID - 2)
    expect(cell!.col).toBeLessThanOrEqual(6)
  })

  it('闭环：armor 沿底行经过时守卫等/对枪，车过后直下进入底行同一弹丸行', () => {
    const { world, guard, armor } = makeScenario()
    const sim = new Simulation(world, new Input())
    let reachedBottomTick = -1
    let armorHpAtReach = -1
    for (let i = 0; i < 160; i++) {
      sim.tick()
      // 强制复刻 t4893 实测轨迹：armor 沿底行右行到 x≈161 后折返左行。
      const goRight = i <= 107
      const tx = goRight ? Math.min(161, 74 + 0.8 * (i + 1)) : Math.max(100, 161 - 0.8 * (i - 107))
      armor.x = tx
      armor.y = 384
      armor.dir = goRight ? 'right' : 'left'
      armor.vx = goRight ? 0.8 : -0.8
      armor.vy = 0
      armor.moving = true
      if (reachedBottomTick < 0 && guard.y >= (GRID - 2) * CELL - 0.01) {
        reachedBottomTick = 4900 + i
        armorHpAtReach = armor.hp
      }
      if (world.state !== 'playing') break
    }
    expect(reachedBottomTick).toBeGreaterThan(0)
    // 最终留在底行，与底行敌车同一弹丸行（对齐/挡枪/对枪位），不再悬在 row22/23。
    expect(Math.floor(guard.y / CELL)).toBe(GRID - 2)
    expect(Math.floor(armor.y / CELL)).toBe(GRID - 2)
    expect(guard.alive).toBe(true)
    // 进入底行后在同一弹丸行上对枪命中（敌车掉血）。
    expect(armor.hp).toBeLessThan(armorHpAtReach)
  })
})
