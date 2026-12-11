/**
 * goal-stance-hold.test.ts — HUNT 站位滞后（`stanceHold`）的契约（2026-12-11）。
 *
 * 背景：旧行为「敌车换格就重选站位」在敌车移动时等于**每拍重选**，目标格跟着敌人滑、
 * 路径每拍重启；配合「同方向至少握 TURN_HOLD_TICKS 拍」的转向闸，坦克会在 2×2 区域绕圈
 * （`tmp/zero-hit-trace.ts` g17-991：68 拍 0 开枪、基地被拆）。`stanceHold` 让站位在
 * 「敌车漂移 ≤N 格」时沿用。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import { GoalController } from '../../src/nn/goal-controller'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9124, name: 'Stance Hold Arena', tiles, enemies: [] }
}

function makeWorld(): World {
  const world = seedWorld(11)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.spawnTimer = 0
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 6 * CELL
  p.y = 10 * CELL
  p.dir = 'up'
  return world
}

describe('stanceHold：敌车小漂移时沿用旧站位', () => {
  it('漂移 2 格仍返回同一站位；关掉（0）时逐格重算', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 6, 4, 'basic', 'down')
    const player = world.player!

    const hold = new GoalController(world, { stanceHold: 2, stanceHoldRange: 8 })
    const first = hold.chooseStance(player, enemy)
    expect(first).not.toBeNull()
    // 敌车沿自身朝向漂 2 格
    enemy.y += 2 * CELL
    const second = hold.chooseStance(player, enemy)
    expect(second).toEqual(first)

    // 漂移超过阈值 ⇒ 重算（新站位相对新敌位，必然不同）
    enemy.y += 3 * CELL
    const third = hold.chooseStance(player, enemy)
    expect(third).not.toEqual(first)
  })

  it('关掉 stanceHold 时，敌车一换格就重算', () => {
    const world = makeWorld()
    const enemy = placeEnemy(world, 6, 4, 'basic', 'down')
    const player = world.player!
    const off = new GoalController(world, { stanceHold: 0 })
    const first = off.chooseStance(player, enemy)
    enemy.y += CELL
    const second = off.chooseStance(player, enemy)
    expect(second).not.toEqual(first)
  })
})
