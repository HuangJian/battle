import { describe, expect, it } from 'bun:test'
import { seedWorld } from './helpers'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { Input } from '../src/game/Input'
import { STAGES } from '../src/config/stages'
import { DIFFICULTIES } from '../src/config/difficulty'
import { RULES } from '../src/config/rules'
import { CELL, GRID, type Direction } from '../src/constants'

/**
 * P′-4c P4（2026-12-01）：玩家在「转身被 turn cooldown 拒绝」的那一拍不再开火。
 *
 * 旧行为（A1）：子弹沿 committed facing 打出（旧朝向），白耗开火冷却。700 局配对
 * 实测该规则 +6.6pp（docs/nn/experiments.md §183）。敌人保持旧行为（不改难度）。
 */

class FireInput extends Input {
  dir: Direction | null = null
  fire = false
  set(d: Direction | null, fire: boolean): void {
    this.dir = d
    this.fire = fire
  }
  override getMoveDirection(): Direction | null {
    return this.dir
  }
  override isFiring(): boolean {
    return this.fire
  }
}

function setup(cd = 200): { world: World; sim: Simulation; input: FireInput } {
  const world = seedWorld(42)
  world.difficultyKey = 'classic'
  world.difficulty = DIFFICULTIES['classic']
  world.rules = { ...RULES['classic'], turnCooldownMs: cd }
  const input = new FireInput()
  const sim = new Simulation(world, input)
  world.loadStageData(STAGES[0], 0)
  world.state = 'playing'
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) world.tileMap.grid[r][c] = 'empty' as never
  }
  for (const r of [24, 25]) {
    for (const c of [12, 13]) world.tileMap.grid[r][c] = 'base' as never
  }
  const p = world.player!
  p.dir = 'up'
  p.prevMoveDir = 'up'
  p.lastTurnMs = -9999
  p.spawnTimer = 0
  p.x = 8 * CELL
  p.y = 10 * CELL
  p.moving = true
  p.alive = true
  p.lastFire = -99999
  p.nextFireInterval = 1
  return { world, sim, input }
}

function playerBullets(world: World): string[] {
  const p = world.player!
  return world
    .consumeEvents()
    .filter((e) => e.type === 'bullet_fired' && e.bullet.ownerId === p.id)
    .map((e) => (e as never as { bullet: { dir: string } }).bullet.dir)
}

describe('P′-4c: player shot on rejected turn', () => {
  it('转身被冷却拒绝 ⇒ 本拍不开火（不消耗开火冷却）', () => {
    const { world, sim, input } = setup(200)
    // tick0：up → right 被接受（lastTurnMs=0）。
    input.set('right', false)
    sim.tick()
    expect(world.player!.dir).toBe('right')
    expect(playerBullets(world)).toEqual([])

    // tick1：right → down 被冷却拒绝 + 开火 ⇒ 不产子弹。
    input.set('down', true)
    sim.tick()
    expect(world.player!.dir).toBe('right')
    expect(playerBullets(world)).toEqual([])
  })

  it('转身被接受 ⇒ 本拍开火沿新朝向', () => {
    const { world, sim, input } = setup(200)
    input.set('right', false)
    sim.tick()
    playerBullets(world)
    // 等到冷却结束（200ms = 12 tick）后请求 down + 开火。
    for (let t = 0; t < 11; t++) {
      input.set('right', false)
      sim.tick()
      playerBullets(world)
    }
    input.set('down', true)
    sim.tick()
    expect(world.player!.dir).toBe('down')
    expect(playerBullets(world)).toEqual(['down'])
  })

  it('不转身的开火不受影响', () => {
    const { world, sim, input } = setup(200)
    input.set('up', true)
    sim.tick()
    expect(world.player!.dir).toBe('up')
    expect(playerBullets(world)).toEqual(['up'])
  })
})
