/**
 * Boat expiry must never strand a player inside water.
 *
 * Before this fix, `boatTimer` simply hit zero while the tank's footprint
 * still overlapped water; every subsequent movement was rejected by
 * `rectHitsTerrain` and the player was stuck until respawn.
 */
import { describe, it, expect } from 'bun:test'
import { seedWorld } from './helpers'
import { Simulation } from '../src/game/Simulation'
import { Input } from '../src/game/Input'
import { CELL, TANK, TICK_MS } from '../src/constants'
import type { World } from '../src/game/World'

function build(): { world: World; sim: Simulation } {
  const world = seedWorld(7)
  const sim = new Simulation(world, new Input())
  world.startGame('hard', 'modern', 0)
  return { world, sim }
}

function overlapsWater(world: World, x: number, y: number): boolean {
  const c0 = Math.floor(x / CELL)
  const r0 = Math.floor(y / CELL)
  const c1 = Math.floor((x + TANK - 1) / CELL)
  const r1 = Math.floor((y + TANK - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (world.tileMap.get(c, r) === 'water') return true
    }
  }
  return false
}

describe('boat expiry water rescue', () => {
  it('ejects the player from water when the boat timer reaches zero', () => {
    const { world, sim } = build()
    const p = world.player!
    const col = 8
    const row = 8
    for (let r = row; r < row + 2; r++) {
      for (let c = col; c < col + 2; c++) world.tileMap.set(c, r, 'water')
    }
    p.x = col * CELL
    p.y = row * CELL
    p.vx = 0
    p.vy = 0
    p.spawnTimer = 0
    p.boatTimer = TICK_MS
    expect(overlapsWater(world, p.x, p.y)).toBe(true)

    sim.tick()

    expect(p.boatTimer).toBe(0)
    expect(overlapsWater(world, p.x, p.y)).toBe(false)
    expect(world.rectHitsTerrain(p.x, p.y, TANK, TANK)).toBe(false)
  })

  it('counts down boatTimer once per tick and rescues on the real expiry tick in water', () => {
    const { world, sim } = build()
    const p = world.player!
    const col = 8
    const row = 8
    for (let r = row; r < row + 2; r++) {
      for (let c = col; c < col + 2; c++) world.tileMap.set(c, r, 'water')
    }
    p.x = col * CELL
    p.y = row * CELL
    p.vx = 0
    p.vy = 0
    p.spawnTimer = 0
    p.boatTimer = 2 * TICK_MS
    expect(overlapsWater(world, p.x, p.y)).toBe(true)
    sim.tick()
    // 一拍只扣一次；首拍后仍剩一拍船期，不应提前清零/弹走。
    expect(p.boatTimer).toBeCloseTo(TICK_MS, 6)
    expect(overlapsWater(world, p.x, p.y)).toBe(true)
    sim.tick()
    expect(p.boatTimer).toBe(0)
    expect(overlapsWater(world, p.x, p.y)).toBe(false)
    expect(world.rectHitsTerrain(p.x, p.y, TANK, TANK)).toBe(false)
  })

  it('does not move a player who expires on dry land', () => {
    const { world, sim } = build()
    const p = world.player!
    const col = 2
    const row = 2
    for (let r = row; r < row + 2; r++) {
      for (let c = col; c < col + 2; c++) world.tileMap.set(c, r, 'empty')
    }
    p.x = col * CELL
    p.y = row * CELL
    p.vx = 0
    p.vy = 0
    p.spawnTimer = 0
    p.boatTimer = TICK_MS

    sim.tick()

    expect(p.boatTimer).toBe(0)
    expect(p.x).toBe(col * CELL)
    expect(p.y).toBe(row * CELL)
  })
})
